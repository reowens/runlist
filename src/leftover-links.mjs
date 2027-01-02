// Markdown links a move leaves pointing at the old path.
//
// The move transaction repoints the documents runlist manages. It never edits
// these on its own: Markdown outside the doc roots (a README, a
// `.claude/commands/` file), Markdown inside them without frontmatter, and the
// text below a record's header, which may be a verbatim copy
// (src/record-dirs.mjs). Like code references, those are listed after the
// move has committed and written only on request (`--fix-refs`,
// `runlist refs <old> <new> --fix`).

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { mutateFile } from './atomic-mutation.mjs';
import { yellow, dim } from './color.mjs';
import { extractFrontmatter } from './frontmatter.mjs';
import { spawnGit } from './git-process.mjs';
import { collectDocFiles } from './index.mjs';
import { authorizeRepoGeneratedPath } from './managed-path.mjs';
import { excludedRecordsNaming, rewriteRecordHeader } from './record-dirs.mjs';
import { configuredReferenceFields, createReferenceIdentitySet, rewriteDocumentReferences } from './reference-planner.mjs';
import { toRepoPath } from './util.mjs';

const SHOWN = 10;
const GREP_BUFFER = 64 * 1024 * 1024;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Git answers fast in a large repository and leaves ignored folders out.
// Without Git only the records are read.
function markdownNaming(basename, repoRoot) {
  const spellings = [...new Set([basename, encodeURI(basename), basename.replace(/([\s()[\]<>])/g, '\\$1')])];
  const result = spawnGit(['grep', '--untracked', '-l', '-z', '-I', '-i', '-F', ...spellings.flatMap(s => ['-e', s]), '--', '*.md'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: GREP_BUFFER });
  if (result.error || result.status !== 0) return [];
  return result.stdout.split('\0').filter(Boolean).map(file => path.join(repoRoot, file));
}

/** Every link to `oldRepoPath` that the move itself does not repoint, as
 * `{ path, absPath, lines, render }`. Reads only. `sources` is what the move
 * listed, so that one command goes through the folders once. */
export function findLeftoverLinks(config, oldRepoPath, newRepoPath, { sources = null } = {}) {
  const { repoRoot } = config;
  const oldPath = path.join(repoRoot, oldRepoPath);
  const newPath = path.join(repoRoot, newRepoPath);
  const managed = new Set(sources?.docs ?? collectDocFiles(config));
  const skip = new Set([oldPath, newPath, config.indexPath].filter(Boolean).map(file => path.resolve(file)));
  const records = new Set(excludedRecordsNaming(oldPath, config, sources?.records));
  const identities = createReferenceIdentitySet([oldPath]);
  const referenceFields = configuredReferenceFields(config);
  const found = [];
  for (const absPath of new Set([...markdownNaming(path.basename(oldPath), repoRoot), ...records])) {
    if (skip.has(path.resolve(absPath))) continue;
    let raw;
    try {
      if (!lstatSync(absPath).isFile()) continue;
      raw = readFileSync(absPath, 'utf8');
    } catch { continue; }
    if (managed.has(absPath) && extractFrontmatter(raw).frontmatter) continue;
    const render = text => rewriteDocumentReferences(text, {
      sourcePath: absPath, repoRoot, identities, oldPath, newPath, referenceFields,
      dependencyField: config.dependencyField, withoutFrontmatter: true,
    });
    // Before the move commits (a dry run) a record's header still holds the
    // old path, and the move repoints that part itself.
    const before = (records.has(absPath) ? rewriteRecordHeader(raw, render) : raw).split('\n');
    const after = render(raw).split('\n');
    const lines = after.flatMap((line, i) => (line === before[i] ? [] : [i + 1]));
    if (lines.length) found.push({ path: toRepoPath(absPath, repoRoot), absPath, lines, render });
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

// A file whose checksum is written down somewhere is evidence: editing it
// would make that checksum wrong. Beside it is read whether Git tracks the
// folder or not.
function checksumHolder(absPath, config) {
  const sum = createHash('sha256').update(readFileSync(absPath)).digest('hex');
  for (const args of [
    ['grep', '--untracked', '-l', '-i', '-F', '-e', sum],
    ['grep', '--no-index', '-l', '-i', '-F', '-e', sum, '--', path.dirname(absPath)],
  ]) {
    const result = spawnGit(args, { cwd: config.repoRoot, encoding: 'utf8', maxBuffer: GREP_BUFFER });
    if (!result.error && result.status === 0) return result.stdout.split('\n')[0];
    if (result.error || result.status !== 1) return 'a file that could not be read';
  }
  return null;
}

function refusal(entry, config) {
  if ((config.codeRefs?.untouched ?? []).includes(entry.path)) return 'is listed in codeRefsUntouched';
  try { authorizeRepoGeneratedPath(entry.absPath, config, { kind: 'Link repair' }); }
  catch (err) { return `cannot be written (${err.message.split('\n')[0]})`; }
  const holder = checksumHolder(entry.absPath, config);
  return holder ? `is kept as it is: its checksum is recorded in ${holder}` : null;
}

/**
 * List the links a move leaves behind, or repoint them with `fix`. Returns
 * the repo paths it wrote.
 */
export function reportLeftoverLinks(config, oldRepoPath, newRepoPath, { fix = false, dryRun = false, out = process.stdout, prefix = '', sources = null } = {}) {
  const found = findLeftoverLinks(config, oldRepoPath, newRepoPath, { sources });
  if (!found.length) return { found, written: [] };
  const written = [];
  let left = found;
  if (fix) {
    left = [];
    for (const entry of found) {
      const reason = refusal(entry, config);
      if (reason) { left.push({ ...entry, reason }); continue; }
      if (!dryRun) {
        try { mutateFile(entry.absPath, { repoRoot: config.repoRoot, config }, entry.render); }
        catch (err) { left.push({ ...entry, reason: `was not written (${err.message.split('\n')[0]})` }); continue; }
      }
      written.push(entry);
    }
    if (written.length) {
      out.write(`${prefix}${dryRun ? 'Would repoint' : 'Repointed'} links in ${plural(written.length, 'other file')}:\n`);
      for (const entry of written) out.write(`${prefix}  ${entry.path}\n`);
    }
    for (const entry of left) out.write(`${prefix}${yellow('Not repointed')}: ${entry.path} ${entry.reason}.\n`);
    return { found, written: written.map(entry => entry.path) };
  }
  const places = left.flatMap(entry => entry.lines.map(line => `${entry.path}:${line}`));
  out.write(`${prefix}${yellow(`${plural(places.length, 'link')} in ${plural(left.length, 'other file')} ${dryRun ? 'would still point' : places.length === 1 ? 'still points' : 'still point'} at the old path`)}, in files a move does not edit:\n`);
  for (const place of places.slice(0, SHOWN)) out.write(`${prefix}  ${place}\n`);
  if (places.length > SHOWN) out.write(`${prefix}${dim(`  and ${places.length - SHOWN} more`)}\n`);
  out.write(dryRun ? `${prefix}Add --fix-refs to repoint them too.\n` : `${prefix}Repoint them: \`runlist refs ${oldRepoPath} ${newRepoPath} --fix\`\n`);
  return { found, written: [] };
}
