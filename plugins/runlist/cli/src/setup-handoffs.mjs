import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from './config.mjs';
import { inspectTransactions, snapshotFile, replaceSnapshot } from './atomic-mutation.mjs';
import { carryLegacyPrompts, handoffsAnchor, handoffsConfigSource, notOneProject, planHandoffsConfig, publishHandoffsConfig } from './handoffs-mode.mjs';
import { buildIndex } from './index.mjs';
import { PROMPT_DIR } from './naming.mjs';
import { promptDirectory } from './new.mjs';
import { surveyOwnershipClaims } from './pickup.mjs';
import { pendingSingleHandoffs, severalFromOneCheckout, severalHandoffsMessage } from './single-handoff.mjs';
import { findGitRoot, isArchivedPath } from './util.mjs';

// `runlist setup --handoffs`: "save my place between sessions", without plans.
// In a project with no config it writes the config the first saved handoff
// would, through the same planner and publisher, so there is one writer. It is
// also the one way in for a folder without Git, where nothing marks the
// project's edge and a person has to name the folder. In a project that uses
// plans it turns planning off and leaves every plan on disk.

const quiet = { write() {} };

// A config applies to every folder below it, so one in a folder of projects
// would answer for each project there that has none of its own.
const SKIPPED = new Set(['node_modules', '.git', '.runlist']);
const SEARCH_LIMIT = 20000;
function repositoryBelow(folder) {
  const queue = [folder];
  for (let seen = 0; queue.length && seen < SEARCH_LIMIT; seen++) {
    const directory = queue.shift();
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    if (directory !== folder && entries.some(entry => entry.name === '.git')) return directory;
    for (const entry of entries) if (entry.isDirectory() && !SKIPPED.has(entry.name)) queue.push(path.join(directory, entry.name));
  }
  return null;
}

function physical(folder) {
  try { return realpathSync.native(folder); } catch { return path.resolve(folder); }
}

/** The folder a project without Git keeps its handoffs in: the one named, or why not. */
export function plainFolderAnchor(cwd, { home = os.homedir() } = {}) {
  const refusal = notOneProject(cwd, home);
  if (refusal) return { refusal };
  const folder = physical(cwd);
  const below = repositoryBelow(folder);
  if (below) return { refusal: `${cwd} holds another project (${path.relative(folder, below).split(path.sep).join('/')} is a Git repository), and its settings would apply there too. Run this in the project's own folder.` };
  return { top: path.resolve(cwd) };
}

// What runlist itself writes in a planning config, comments included. Anything
// else in there was written by a person, and is not dropped by rewriting the
// file.
const GENERATED_COMMENTS = new Set([
  '// runlist.config.mjs — document management configuration',
  '// All exports are optional. See runlist.config.example.mjs for full reference.',
  "// Frontmatter fields graph / deps / unblocks / pickup's Related: resolver",
  '// traverse. Defaults match what the built-in plan/doc/prompt templates scaffold.',
  '// Add field names here (and to your templates) to track more relationships.',
  '// Prompts are saved in the prompts/ folder inside the docs root.',
  '// runlist.config.mjs — document management configuration (planning turned on by `runlist setup`).',
]);
const GENERATED = [
  /export const mode = 'plans';/,
  /export const root = (?:'docs'|"docs");/,
  /export const promptTracking = '(?:untracked|tracked|local)';/,
  /export const index = \{\s*path: (?:'docs\/docs\.md'|"docs\/docs\.md"),\s*startMarker: '<!-- GENERATED:(?:runlist|dotmd):start -->',\s*endMarker: '<!-- GENERATED:(?:runlist|dotmd):end -->',\s*archivedLimit: 8,\s*\};/,
  /export const referenceFields = \{\s*bidirectional: \['related_plans', 'related_docs'\],\s*unidirectional: \['parent_plan', 'hub', 'runlist'\],\s*\};/,
  /export const templates = \{\s*prompt: \{ dir: 'prompts', targetRoot: null \},\s*\};/,
];

function isGeneratedPlanningConfig(source) {
  let rest = source.split('\n').filter(line => !GENERATED_COMMENTS.has(line)).join('\n');
  for (const statement of GENERATED) rest = rest.replace(statement, '');
  return rest.trim() === '';
}

function planPlanningOff(config) {
  const source = readFileSync(config.configPath, 'utf8');
  const lines = handoffsConfigSource(config.promptTracking).split('\n').filter(line => line.startsWith('export')).join('\n');
  if (!isGeneratedPlanningConfig(source.replace(/\r\n/g, '\n')) || path.resolve(promptDirectory(config)) !== path.resolve(config.repoRoot, ...PROMPT_DIR.split('/'))) {
    throw new Error(`${config.configPath} has settings of its own, so setup will not rewrite it. To turn planning off, keep the handoffs in ${PROMPT_DIR}/, remove the index and templates exports, and set these yourself:\n${lines}`);
  }
  // The new root is the prompt folder alone; a move recorded under docs/ could
  // not be finished from there.
  const moves = inspectTransactions(config.repoRoot, { config });
  if (moves.length) throw new Error(`Planning stays on: ${moves.length === 1 ? 'a move' : `${moves.length} moves`} an earlier runlist command left unfinished would be stranded. \`runlist doctor --transactions\` shows ${moves.length === 1 ? 'it' : 'them'}; rerun once resolved.`);
  const plans = buildIndex(config, { fast: true, invokeHooks: false }).docs.filter(doc => doc.type === 'plan' && !isArchivedPath(doc.path, config));
  const busy = [...new Set([...plans.filter(doc => doc.status === 'in-session').map(doc => doc.path), ...surveyOwnershipClaims(config).map(claim => claim.plan ?? claim.recordPath)])];
  if (busy.length) throw new Error(`Planning stays on: ${busy.length === 1 ? 'a plan is' : `${busy.length} plans are`} being worked on:\n${busy.map(file => `  ${file}`).join('\n')}\nHand ${busy.length === 1 ? 'it' : 'them'} off with \`runlist baton\`, or release with \`runlist set active <plan>\`, then rerun.`);
  const pending = severalFromOneCheckout(pendingSingleHandoffs(config));
  if (pending) throw new Error(severalHandoffsMessage(pending, 'Planning stays on', 'saving handoffs only keeps one'));
  return { source, content: handoffsConfigSource(config.promptTracking), plans: plans.length };
}

/** `prepare` returns what `apply` will do, writing nothing. */
export async function setupHandoffs({ operation, cwd, configPath, choices, expectedSource, home }) {
  const config = await resolveConfig(cwd, configPath || undefined);
  const apply = operation === 'handoffs-apply';
  if (config.configFound && config.mode === 'handoffs') return { kind: 'already', configPath: config.configPath, handoffs: config.handoffs };
  if (config.configFound) {
    const change = planPlanningOff(config);
    if (apply) {
      const snapshot = snapshotFile(config.configPath);
      if (snapshot.content !== expectedSource) throw new Error('Config changed since preview; rerun setup.');
      replaceSnapshot(snapshot, change.content, { repoRoot: config.repoRoot });
    }
    return { kind: 'planning-off', configPath: config.configPath, ...change };
  }
  let folder = null;
  if (!findGitRoot(cwd)) {
    const anchor = plainFolderAnchor(cwd, { home });
    if (anchor.refusal) throw new Error(anchor.refusal);
    folder = anchor.top;
  } else {
    const anchor = handoffsAnchor(cwd, { home });
    if (anchor.refusal) throw new Error(anchor.refusal);
  }
  // Setup writes the config of the checkout it runs in, a worktree's included.
  const plan = await planHandoffsConfig(cwd, config, { home, folder, ownCheckout: true, promptTracking: choices.promptTracking, dryRun: !apply, out: quiet });
  if (plan.previewStopped) return { kind: 'unfinished-move' };
  const result = { kind: 'create', folder: plan.top, git: !folder, configPath: plan.configPath, content: plan.source, moves: plan.created.moved };
  if (!apply) return result;
  if (plan.source !== expectedSource) throw new Error('What setup would write changed since the preview; rerun setup.');
  await carryLegacyPrompts(plan, { out: quiet });
  const published = await publishHandoffsConfig(plan);
  if (!published.created || !existsSync(plan.configPath)) throw new Error(`Another runlist config (${published.config.configPath}) took effect first; rerun setup.`);
  return result;
}
