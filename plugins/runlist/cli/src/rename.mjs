import { existsSync } from 'node:fs';
import path from 'node:path';
import { toRepoPath, die, warn } from './util.mjs';
import { resolveDocArg } from './index.mjs';
import { claimConflict, claimGuards, moveRepointingReferences, planMovedReferences, regenIndex } from './lifecycle.mjs';
import { captureGitIndexGeneration, isTracked } from './git.mjs';
import { green, dim } from './color.mjs';
import { isInteractive, promptText } from './prompt.mjs';
import { authorizeManagedDestination, authorizeManagedSource } from './managed-path.mjs';
import { availableSessionId, prepareOwnershipMigration } from './pickup.mjs';
import { reportMovedCodeRefs } from './code-refs.mjs';
import { isHandoffsMode, readsAsPrompt } from './handoffs-scope.mjs';
import { promptDirectory } from './new.mjs';
import { PROMPT_DIR } from './naming.mjs';
import { reportLeftoverLinks } from './leftover-links.mjs';

export async function runRename(argv, config, opts = {}) {
  const { dryRun } = opts;
  const fixCodeRefs = argv.includes('--fix-refs') || opts.fixRefs;
  const codeRefStrings = argv.includes('--strings');
  const positional = argv.filter(arg => !arg.startsWith('-'));
  const oldInput = positional[0];
  let newInput = positional[1];
  if (!oldInput) die('Usage: runlist rename <old> <new>');
  if (!newInput) {
    if (!isInteractive()) die('Usage: runlist rename <old> <new>');
    newInput = await promptText('New name: ');
    if (!newInput) die('No name provided.');
  }

  let oldPath = resolveDocArg(oldInput, config);
  const sourceAuthorization = authorizeManagedSource(oldPath, config, { kind: 'Rename source' });
  oldPath = sourceAuthorization.path;
  let newPath;
  if (newInput.includes('/') || newInput.includes(path.sep)) {
    newPath = path.resolve(config.repoRoot, newInput.endsWith('.md') ? newInput : `${newInput}.md`);
  } else {
    newPath = path.join(path.dirname(oldPath), newInput.endsWith('.md') ? newInput : `${newInput}.md`);
  }
  // One prompt location (src/naming.mjs): before any config and where
  // planning is off, a prompt moves within the prompt folder at the project's
  // top and nowhere else, so a rename never starts a second docs/prompts/.
  if ((!config.configFound || isHandoffsMode(config)) && readsAsPrompt(oldPath)) {
    const folder = config.configFound ? promptDirectory(config) : path.join(config.repoRoot, ...PROMPT_DIR.split('/'));
    const relative = path.relative(folder, newPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      die(`Nothing renamed: prompts live in ${toRepoPath(folder, config.repoRoot)}/, and ${toRepoPath(newPath, config.repoRoot)} is outside it. Choose a name inside ${toRepoPath(folder, config.repoRoot)}/.`);
    }
  }
  if (existsSync(newPath)) die(`Target already exists: ${toRepoPath(newPath, config.repoRoot)}`);
  newPath = authorizeManagedDestination(newPath, config, { root: sourceAuthorization.root, kind: 'Rename destination' }).path;

  const oldRepoPath = toRepoPath(oldPath, config.repoRoot);
  const newRepoPath = toRepoPath(newPath, config.repoRoot);
  const kind = 'Rename reference rewrite source';
  const ownership = prepareOwnershipMigration(oldRepoPath, newPath, config, { sessionId: availableSessionId() });

  if (dryRun) {
    const prefix = dim('[dry-run]');
    process.stdout.write(`${prefix} Would rename: ${oldRepoPath} → ${newRepoPath}\n`);
    const references = planMovedReferences(oldPath, newPath, config, { kind });
    const records = new Set(references.records);
    const documents = references.files.filter(file => !records.has(file));
    if (documents.length) {
      process.stdout.write(`${prefix} Would update references in ${documents.length} file(s):\n`);
      for (const file of documents) process.stdout.write(`${prefix}   ${toRepoPath(file, config.repoRoot)}\n`);
    }
    for (const record of records) process.stdout.write(`${prefix} Would repoint links in record ${toRepoPath(record, config.repoRoot)}\n`);
    if (ownership) process.stdout.write(`${prefix} Would migrate this session's ownership record.\n`);
    reportLeftoverLinks(config, oldRepoPath, newRepoPath, { fix: fixCodeRefs, dryRun: true, prefix: `${prefix} `, sources: references.sources });
    reportMovedCodeRefs(config, oldRepoPath, newRepoPath, { dryRun: true, prefix: `${prefix} ` });
    return;
  }

  const tracked = isTracked(oldPath, config.repoRoot);
  const deletions = ownership ? [{ path: ownership.oldRecordPath, expectedContent: ownership.oldContent, label: 'ownership', conflict: claimConflict(oldRepoPath) }] : [];
  const result = moveRepointingReferences(oldPath, newPath, config, {
    render: (content, rebase) => rebase(content),
    kind,
    creations: ownership ? [{ path: ownership.newRecordPath, content: ownership.newContent, label: 'ownership' }] : [],
    deletions,
    guards: claimGuards(oldPath, config, { deletions }),
    gitMove: tracked,
    gitIndex: tracked ? captureGitIndexGeneration(config.repoRoot) : null,
    operation: 'rename',
    sessionId: availableSessionId(),
    testHooks: opts.testHooks,
  });
  regenIndex(config);
  process.stdout.write(`${green('Renamed')}: ${oldRepoPath} → ${newRepoPath}\n`);
  if (result.updatedPaths.length) process.stdout.write(`Updated references in ${result.updatedPaths.length} file(s).\n`);
  // The doc-root repair above is committed. Links in other Markdown and the
  // code roots are separate sweeps outside the move transaction, so they are
  // reported and the write waits for --fix-refs.
  reportLeftoverLinks(config, oldRepoPath, newRepoPath, { fix: fixCodeRefs, sources: result.sources });
  reportMovedCodeRefs(config, oldRepoPath, newRepoPath, { fix: fixCodeRefs, strings: codeRefStrings });
  try { config.hooks.onRename?.({ oldPath: oldRepoPath, newPath: newRepoPath, referencesUpdated: result.updatedPaths.length }); }
  catch (err) { warn(`Hook 'onRename' threw: ${err.message}`); }
  return { oldRepoPath, newRepoPath, referencePaths: result.updatedPaths.map(item => toRepoPath(item, config.repoRoot)) };
}
