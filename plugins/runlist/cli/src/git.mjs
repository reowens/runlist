import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gitAnswer, spawnGit } from './git-process.mjs';
import { commitRename } from './durable-rename.mjs';
import { ARTIFACT_PREFIX, isOwnedArtifact } from './naming.mjs';

// Best-effort `git check-ignore` for a path. Returns true only when git
// definitively reports the path is ignored; any failure (not a repo, git
// missing, path outside the tree) returns false so callers never block on a
// false positive. Used by the guard hook and `runlist new` to warn that a
// freshly-created doc lives under a gitignored path (the "agent tries to
// commit a session-local prompt" confusion).
export function isGitIgnored(absPath, repoRoot) {
  try {
    const result = spawnGit(['check-ignore', '-q', '--', absPath], {
      cwd: repoRoot || process.cwd(),
      encoding: 'utf8',
    });
    // exit 0 → ignored, 1 → not ignored, 128 → not a git repo / other error.
    return result.status === 0;
  } catch {
    return false;
  }
}

let gitChecked = false;
function assertSafeGitPaths(paths) {
  for (const filePath of paths) {
    if (!filePath || /[\0\r\n]/.test(filePath) || path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) {
      throw new Error(`Unsafe repository-relative Git path: ${filePath}`);
    }
  }
}
function ensureGit() {
  if (gitChecked) return;
  const result = spawnGit(['--version'], { encoding: 'utf8' });
  if (result.error) {
    throw new Error('git is not installed or not found in PATH. runlist requires git for this operation.');
  }
  gitChecked = true;
}

// Git takes the text after `top` as it stands, without the separator handling a
// plain path gets on Windows, so `docs\plans\a.md` would match nothing there.
// A backslash is an ordinary filename character everywhere else.
export function literalGitPathspec(filePath, sep = path.sep) {
  const file = sep === '\\' ? filePath.replaceAll('\\', '/') : filePath;
  return file === '.' ? ':(top,literal)' : `:(top,literal)${file}`;
}

export function getGitLastModified(relPath, repoRoot) {
  const result = spawnGit(['log', '-1', '--format=%aI', '--', relPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return null;
  return result.stdout.trim();
}

// Where one file stands in Git: whether `repoRoot` is in a work tree, whether
// the file is tracked, its last commit as a short hash, and whether it has
// changes since. Any failure reads as "not in a repository".
export function getGitFileCommit(relPath, repoRoot) {
  const git = args => spawnGit(args, { cwd: repoRoot, encoding: 'utf8' });
  const inside = git(['rev-parse', '--is-inside-work-tree']);
  if (inside.error || inside.status !== 0 || inside.stdout.trim() !== 'true') return { repository: false, tracked: false, commit: null, dirty: false };
  const spec = literalGitPathspec(relPath);
  if (git(['ls-files', '--error-unmatch', '--', spec]).status !== 0) return { repository: true, tracked: false, commit: null, dirty: false };
  const log = git(['log', '-1', '--format=%h', '--', spec]);
  const status = git(['status', '--porcelain', '--', spec]);
  return {
    repository: true,
    tracked: true,
    commit: log.status === 0 ? log.stdout.trim() || null : null,
    dirty: status.status === 0 && status.stdout.trim() !== '',
  };
}

export function getGitFirstAdded(relPath, repoRoot) {
  const result = spawnGit(['log', '--diff-filter=A', '--follow', '--format=%aI', '--', relPath], {
    cwd: repoRoot, encoding: 'utf8',
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return null;
  // `git log` returns newest-first; the file's add commit is the LAST entry.
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

const DEFAULT_GIT_METADATA_MAX_COMMITS = 10_000;
const DEFAULT_GIT_METADATA_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_GIT_METADATA_PATH_BATCH = 256;
const GIT_METADATA_HISTORY_PER_PATH = 16;

function boundedPositiveInteger(value, fallback, name) {
  if (value == null) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function unavailableGitHistory(result) {
  if (result.error?.code === 'ENOENT') return true;
  const detail = `${result.stderr ?? ''}\n${result.error?.message ?? ''}`;
  return /not a git repository|does not have any commits yet|bad revision|unknown revision|ambiguous argument/i.test(detail);
}

function parseGitMetadataOutput(stdout, dates, commits, history, expectedPaths) {
  const fields = String(stdout ?? '').split('\0');
  let currentDate = null;
  let currentCommit = null;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === 'runlist:git-metadata:commit'
      && /^[0-9a-f]{40,64}$/i.test(fields[i + 1] ?? '')
      && /^\d{4}-\d{2}-\d{2}T/.test(fields[i + 2] ?? '')) {
      currentCommit = fields[++i];
      currentDate = fields[++i];
      continue;
    }
    const filePath = field.startsWith('\n') ? field.slice(1) : field;
    if (filePath && currentDate && expectedPaths.has(filePath)) {
      if (!history.has(filePath)) history.set(filePath, []);
      const entries = history.get(filePath);
      if (entries.length < GIT_METADATA_HISTORY_PER_PATH && entries.at(-1)?.commit !== currentCommit) {
        entries.push({ date: currentDate, commit: currentCommit });
      }
      if (!dates.has(filePath)) {
        dates.set(filePath, currentDate);
        commits.set(filePath, currentCommit);
      }
    }
  }
}

// Read latest Git dates only for the current managed paths. Every subprocess
// has explicit history, output, and path-count bounds. Callers must inspect
// `complete` before using missing dates as evidence that no history exists.
export function getGitLastModifiedBatch(repoRoot, relPaths, options = {}) {
  const maxCommits = boundedPositiveInteger(options.maxCommits, DEFAULT_GIT_METADATA_MAX_COMMITS, 'maxCommits');
  const maxBuffer = boundedPositiveInteger(options.maxBuffer, DEFAULT_GIT_METADATA_MAX_BUFFER, 'maxBuffer');
  const maxPathsPerBatch = boundedPositiveInteger(options.maxPathsPerBatch, DEFAULT_GIT_METADATA_PATH_BATCH, 'maxPathsPerBatch');
  const paths = [...new Set(relPaths ?? [])];
  assertSafeGitPaths(paths);
  if (paths.length === 0) return { dates: new Map(), commits: new Map(), history: new Map(), complete: true, reason: null };
  // Full-tree callers can supply a small set of configured root pathspecs for
  // diff extraction.
  const scanPaths = options.pathspecs?.length ? [...new Set(options.pathspecs)] : paths;
  assertSafeGitPaths(scanPaths);
  const expectedPaths = new Set(paths);
  const revision = options.revision ?? 'HEAD';

  const dates = new Map();
  const commitsByPath = new Map();
  const history = new Map();
  let reason = null;
  // Revision selection uses the root pathspecs when the caller supplied them,
  // not the full requested list: Git matches every pathspec against every
  // commit's diff, so selecting by roots avoids repeatedly matching every
  // document path. The window can only widen, never narrow, per requested path —
  // every requested path lives under a root, so a commit touching one matches
  // the root too, and the window stays a newest-first prefix of history. What
  // it costs is depth: commits touching only non-requested docs now consume the
  // bound, so a path whose latest commit falls outside the window resolves to
  // no date at all rather than to a stale one. That case is already accounted
  // for below — an unresolved TRACKED path keeps `commit-limit`, which callers
  // surface as "Git metadata is incomplete".
  const revisionPathspecs = scanPaths.length < paths.length ? scanPaths : paths;
  const revisions = spawnGit(['rev-list', '--stdin', `--max-count=${maxCommits + 1}`, revision], {
    cwd: repoRoot,
    encoding: 'utf8',
    input: `--\n${revisionPathspecs.map(literalGitPathspec).join('\n')}\n`,
    maxBuffer,
  });
  if (revisions.error?.code === 'ENOBUFS') {
    reason = 'output-limit';
  } else if (revisions.error || revisions.status !== 0) {
    if (unavailableGitHistory(revisions)) return { dates, commits: commitsByPath, history, complete: true, reason: null };
    return { dates, commits: commitsByPath, history, complete: false, reason: 'git-error' };
  }
  const revisionList = String(revisions.stdout ?? '')
    .split('\n')
    .filter(line => /^[0-9a-f]{40,64}$/i.test(line))
    .slice(0, maxCommits);
  if (revisionList.length === 0) return { dates, commits: commitsByPath, history, complete: reason === null, reason };
  if (!reason && String(revisions.stdout ?? '').trim().split('\n').length > maxCommits) {
    reason = 'commit-limit';
  }

  for (let offset = 0; offset < scanPaths.length; offset += maxPathsPerBatch) {
    const batch = scanPaths.slice(offset, offset + maxPathsPerBatch);
    const result = spawnGit([
      'diff-tree', '--stdin', '--root', '-r', '-z', '--format=%x00runlist:git-metadata:commit%x00%H%x00%aI%x00', '--name-only', '--diff-filter=ACDMR', '--', ...batch.map(literalGitPathspec),
    ], { cwd: repoRoot, encoding: 'utf8', input: revisionList.join('\n') + '\n', maxBuffer });
    parseGitMetadataOutput(result.stdout, dates, commitsByPath, history, expectedPaths);

    if (result.error?.code === 'ENOBUFS') {
      reason = 'output-limit';
    } else if (result.error || result.status !== 0) {
      reason = reason ?? 'git-error';
    }
  }

  // Reaching the history window is harmless when every requested tracked path
  // already received a latest date. Only unresolved tracked paths require
  // older history; untracked files legitimately have no Git date.
  if (reason === 'commit-limit') {
    const missing = paths.filter(filePath => !dates.has(filePath));
    let unresolvedTracked = false;
    let trackingCheckFailed = false;
    for (let offset = 0; offset < missing.length; offset += maxPathsPerBatch) {
      const batch = missing.slice(offset, offset + maxPathsPerBatch);
      const result = spawnGit(['ls-files', '-z', '--', ...batch.map(literalGitPathspec)], {
        cwd: repoRoot, encoding: 'utf8', maxBuffer,
      });
      if (result.error || result.status !== 0) {
        trackingCheckFailed = true;
        break;
      }
      if (String(result.stdout ?? '').split('\0').some(Boolean)) {
        unresolvedTracked = true;
        break;
      }
    }
    if (!trackingCheckFailed && !unresolvedTracked) reason = null;
  }

  return { dates, commits: commitsByPath, history, complete: reason === null, reason };
}

function parseBatchObjects(stdout, count) {
  const output = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
  const objects = [];
  let offset = 0;
  while (objects.length < count && offset < output.length) {
    const newline = output.indexOf(0x0a, offset);
    if (newline < 0) return null;
    const header = output.subarray(offset, newline).toString('utf8');
    offset = newline + 1;
    if (header.endsWith(' missing')) {
      objects.push(null);
      continue;
    }
    const size = Number(header.match(/\s(\d+)$/)?.[1]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) return null;
    objects.push(output.subarray(offset, offset + size).toString('utf8'));
    offset += size;
    if (output[offset] === 0x0a) offset++;
  }
  return objects.length === count ? objects : null;
}

function withoutUpdatedLine(raw) {
  if (raw == null) return null;
  const eol = raw.startsWith('---\r\n') ? '\r\n' : raw.startsWith('---\n') ? '\n' : null;
  if (!eol) return null;
  const marker = `${eol}---${eol}`;
  const end = raw.indexOf(marker, 3 + eol.length);
  if (end < 0) return null;
  const frontmatter = raw.slice(3 + eol.length, end).split(eol);
  const index = frontmatter.findIndex(line => line.startsWith('updated:'));
  if (index < 0) return { line: null, content: raw };
  const [line] = frontmatter.splice(index, 1);
  return { line, content: `---${eol}${frontmatter.join(eol)}${marker}${raw.slice(end + marker.length)}` };
}

function updatedOnlyPathsByCommit(repoRoot, byCommit, maxBuffer, maxPathsPerBatch) {
  const entries = [...byCommit].flatMap(([commit, commitPaths]) => commitPaths.map(filePath => ({ commit, filePath })));
  const paths = new Set();
  // Blob contents are much larger than path metadata, so keep each bounded
  // cat-file response comfortably below the shared output cap.
  const batchSize = Math.min(maxPathsPerBatch, 32);
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    const batch = entries.slice(offset, offset + batchSize);
    if (batch.some(item => item.filePath.includes('\n'))) return { paths: new Set(), complete: false };
    const specs = batch.flatMap(item => [`${item.commit}:${item.filePath}`, `${item.commit}^:${item.filePath}`]);
    const result = spawnGit(['cat-file', '--batch'], {
      cwd: repoRoot, input: specs.join('\n') + '\n', maxBuffer,
    });
    if (result.error || result.status !== 0) {
      return { paths: new Set(), complete: false };
    }
    const objects = parseBatchObjects(result.stdout, specs.length);
    if (!objects) return { paths: new Set(), complete: false };
    for (let i = 0; i < batch.length; i++) {
      const current = withoutUpdatedLine(objects[i * 2]);
      const parent = withoutUpdatedLine(objects[i * 2 + 1]);
      if (!current || !parent || current.line === parent.line) continue;
      if (current.content === parent.content) paths.add(`${batch[i].commit}\0${batch[i].filePath}`);
    }
  }
  return { paths, complete: true };
}

// Resolve the latest substantive date for paths whose latest commit may only
// have synchronized the top-level `updated:` line. Callers provide their first
// bounded history scan so normal paths pay no extra Git cost. Metadata-only
// paths are grouped by commit, then resolved from the retained history window
// (with a bounded parent fallback); consecutive sync-only commits are skipped.
export function getGitLastSubstantiveModifiedBatch(repoRoot, relPaths, initialMetadata, options = {}) {
  const maxBuffer = boundedPositiveInteger(options.maxBuffer, DEFAULT_GIT_METADATA_MAX_BUFFER, 'maxBuffer');
  const maxPathsPerBatch = boundedPositiveInteger(options.maxPathsPerBatch, DEFAULT_GIT_METADATA_PATH_BATCH, 'maxPathsPerBatch');
  const paths = [...new Set(relPaths ?? [])];
  assertSafeGitPaths(paths);
  if (paths.length === 0) return { dates: new Map(), commits: new Map(), history: new Map(), complete: true, reason: null };

  const initial = initialMetadata ?? getGitLastModifiedBatch(repoRoot, paths, options);
  const dates = new Map(initial.dates);
  const commits = new Map(initial.commits ?? []);
  const history = new Map(initial.history ?? []);
  let complete = initial.complete;
  let reason = initial.reason;
  const byCommit = new Map();
  for (const filePath of paths) {
    const commit = commits.get(filePath);
    if (!commit) continue;
    if (!byCommit.has(commit)) byCommit.set(commit, []);
    byCommit.get(commit).push(filePath);
  }

  const classification = updatedOnlyPathsByCommit(repoRoot, byCommit, maxBuffer, maxPathsPerBatch);
  if (!classification.complete) {
    complete = false;
    reason = reason ?? 'git-error';
  }

  for (const [commit, commitPaths] of byCommit) {
    const metadataOnly = commitPaths.filter(filePath => classification.paths.has(`${commit}\0${filePath}`));
    if (metadataOnly.length === 0) continue;

    const older = {
      dates: new Map(), commits: new Map(), history: new Map(),
      complete: initial.complete, reason: initial.reason,
    };
    const unresolved = [];
    for (const filePath of metadataOnly) {
      const entries = history.get(filePath) ?? [];
      const currentIndex = entries.findIndex(entry => entry.commit === commit);
      const remaining = currentIndex >= 0 ? entries.slice(currentIndex + 1) : [];
      if (remaining.length === 0) {
        unresolved.push(filePath);
        continue;
      }
      older.dates.set(filePath, remaining[0].date);
      older.commits.set(filePath, remaining[0].commit);
      older.history.set(filePath, remaining);
    }
    if (unresolved.length > 0) {
      older.complete = false;
      older.reason = older.reason ?? 'commit-limit';
    }
    const substantive = getGitLastSubstantiveModifiedBatch(repoRoot, metadataOnly, older, options);
    complete = complete && substantive.complete;
    reason = reason ?? substantive.reason;
    for (const filePath of metadataOnly) {
      if (substantive.dates.has(filePath)) {
        dates.set(filePath, substantive.dates.get(filePath));
        commits.set(filePath, substantive.commits.get(filePath));
        if (substantive.history.has(filePath)) history.set(filePath, substantive.history.get(filePath));
      } else {
        dates.delete(filePath);
        commits.delete(filePath);
        history.delete(filePath);
      }
    }
  }

  return { dates, commits, history, complete, reason };
}

function parseNullPaths(result) {
  if (result.error || result.status !== 0) return [];
  return result.stdout.split('\0').filter(Boolean);
}

function parsePorcelainRecords(result) {
  if (result.error || result.status !== 0) return [];
  const fields = result.stdout.split('\0').filter(Boolean);
  const records = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== ' ') continue;
    const status = field.slice(0, 2);
    records.push({ status, path: field.slice(3) });
    // In porcelain v1 -z, rename/copy records put the destination first and
    // the old source path in the following NUL field. The command includes the
    // destination state, not the now-missing live source.
    if (/[RC]/.test(status)) i += 1;
  }
  return records;
}

function parseShortOptions(arg, valueOptions = new Set()) {
  const parsed = { options: new Set(), consumesNext: false };
  if (!/^-[^-]/.test(arg)) return parsed;
  const chars = arg.slice(1);
  for (let i = 0; i < chars.length; i++) {
    const option = chars[i];
    parsed.options.add(option);
    if (valueOptions.has(option)) {
      parsed.consumesNext = i === chars.length - 1;
      break; // remaining characters are this option's attached value
    }
  }
  return parsed;
}

export function hasShortOption(args, option, valueOptions = new Set()) {
  return args.some(arg => parseShortOptions(arg, valueOptions).options.has(option));
}

export function gitPathspecs(args, subcommand) {
  const separator = args.indexOf('--');
  if (separator >= 0) return args.slice(separator + 1);
  const valueFlags = subcommand === 'commit'
    ? new Set(['-m', '--message', '-F', '--file', '-C', '-c', '--reuse-message', '--reedit-message', '-t', '--template', '--author', '--date', '--cleanup', '--fixup', '--squash', '--trailer'])
    : new Set(['--chmod', '--pathspec-from-file']);
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (valueFlags.has(arg)) { i += 1; continue; }
    if (subcommand === 'commit' && /^-[^-]/.test(arg)) {
      const short = parseShortOptions(arg, new Set(['m', 'F', 'C', 'c', 't', 'S']));
      if (short.consumesNext) i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    paths.push(arg);
  }
  return paths;
}

// Paths a broad `git add`/`git commit` would actually include. Read-only and
// fail-open: any Git error returns an empty list so the PreToolUse guard never
// blocks on an uncertain repository state.
export function inspectGitCommandPaths(subcommand, args, repoRoot) {
  try {
    if ((subcommand === 'add' || subcommand === 'stage')
      && (hasShortOption(args, 'n') || args.includes('--dry-run'))) return [];
    if (subcommand === 'commit' && args.includes('--dry-run')) return [];
    const pathspecs = gitPathspecs(args, subcommand);
    if (subcommand === 'add' || subcommand === 'stage') {
      // Git lists these from the top of the repository, whatever folder it runs in.
      const shown = spawnGit(['rev-parse', '--show-toplevel'], { cwd: repoRoot, encoding: 'utf8' });
      const top = shown.status === 0 ? shown.stdout.replace(/\r?\n$/, '') : repoRoot;
      const cmd = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
      if (pathspecs.length > 0) cmd.push('--', ...pathspecs);
      const updateOnly = hasShortOption(args, 'u') || args.includes('--update');
      const records = parsePorcelainRecords(spawnGit(cmd, { cwd: repoRoot, encoding: 'utf8' }));
      const paths = records
        .filter(record => !updateOnly || record.status !== '??')
        .map(record => record.path)
        .filter(candidate => existsSync(path.resolve(top, candidate)));
      const forceAll = hasShortOption(args, 'A') || args.includes('--all');
      if ((hasShortOption(args, 'f') || args.includes('--force')) && (pathspecs.length > 0 || forceAll)) {
        const ignoredCmd = ['ls-files', '--full-name', '--others', '--ignored', '--exclude-standard', '-z'];
        if (pathspecs.length > 0) ignoredCmd.push('--', ...pathspecs);
        paths.push(...parseNullPaths(spawnGit(ignoredCmd, { cwd: repoRoot, encoding: 'utf8' })));
      }
      return [...new Set(paths)];
    }
    if (subcommand !== 'commit') return [];

    const commands = [];
    const commitValueOptions = new Set(['m', 'F', 'C', 'c', 't', 'S']);
    const commitAll = args.includes('--all') || hasShortOption(args, 'a', commitValueOptions);
    if (pathspecs.length > 0) {
      const hasHead = spawnGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).status === 0;
      if (hasHead) commands.push(['diff', 'HEAD', '--name-only', '--diff-filter=ACMR', '-z', '--', ...pathspecs]);
      else commands.push(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--', ...pathspecs]);
      if (args.includes('-i') || args.includes('--include')) {
        commands.push(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']);
      }
    } else if (commitAll) {
      // commit -a replaces tracked index entries with worktree state. Comparing
      // HEAD directly to the worktree models that final commit and avoids a
      // false deny when a staged prompt change was subsequently reverted.
      commands.push(['diff', 'HEAD', '--name-only', '--diff-filter=ACMR', '-z']);
    } else {
      commands.push(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']);
    }
    return [...new Set(commands.flatMap(cmd => parseNullPaths(spawnGit(cmd, { cwd: repoRoot, encoding: 'utf8' }))))];
  } catch {
    return [];
  }
}

export function listStagedPaths(repoRoot) {
  const result = spawnGit(['diff', '--cached', '--name-only', '--no-renames', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Cannot inspect staged files: ${result.error?.message || result.stderr.trim() || 'git diff failed'}`);
  }
  return result.stdout.split('\0').filter(Boolean);
}

export function assertGitIndex(repoRoot, expectedPaths = []) {
  const actual = [...new Set(listStagedPaths(repoRoot))].sort();
  const expected = [...new Set(expectedPaths)].sort();
  if (actual.length === expected.length && actual.every((item, index) => item === expected[index])) {
    return actual;
  }

  const expectedLabel = expected.length > 0 ? expected.join(', ') : 'empty';
  const actualLabel = actual.length > 0 ? actual.join(', ') : 'empty';
  throw new Error(`Git index mismatch (expected: ${expectedLabel}; staged: ${actualLabel}). Commit or unstage existing work before releasing.`);
}

export function gitMv(source, target, repoRoot) {
  ensureGit();
  // Source is untracked (scaffolded this session, never committed; or repoRoot
  // is not a git repo at all): a plain rename is the only correct move. `git mv`
  // would error with `fatal: not under version control` and the user can't act
  // on that — the file is genuinely a doc, just not yet staged.
  if (!isTracked(source, repoRoot)) {
    const absSource = path.isAbsolute(source) ? source : path.join(repoRoot, source);
    const absTarget = path.isAbsolute(target) ? target : path.join(repoRoot, target);
    try {
      renameSync(absSource, absTarget);
      return { status: 0, stderr: '' };
    } catch (err) {
      return { status: 1, stderr: err.message };
    }
  }
  const result = spawnGit(['mv', source, target], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return { status: result.status, stderr: result.stderr };
}

export function isTracked(source, repoRoot) {
  const relSource = path.isAbsolute(source) ? path.relative(repoRoot, source) : source;
  const result = spawnGit(['ls-files', '--error-unmatch', '--', literalGitPathspec(relSource)], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return result.status === 0;
}

// A path-limited commit needs both sides of a staged move: the old path is
// absent from the index but still in HEAD. Never offer to add that missing
// path, or commit a missing path that Git has never known about.
export function gitCommitPaths(paths, repoRoot, options = {}) {
  const unique = [...new Set(paths)];
  if (!unique.length) return { paths: [], add: [] };
  const maxPathsPerBatch = boundedPositiveInteger(options.maxPathsPerBatch, DEFAULT_GIT_METADATA_PATH_BATCH, 'maxPathsPerBatch');
  const runGit = (...call) => gitAnswer((options.runGit ?? spawnSync)(...call));
  const spawnOptions = { cwd: repoRoot, encoding: 'utf8' };
  // On incomplete classification, preserve the original plain commit hint.
  // Partial results must never drop a tracked move source or propose staging.
  const fallback = () => ({ paths: unique, add: [] });
  try {
    assertSafeGitPaths(unique);
    const indexed = new Set();
    for (let offset = 0; offset < unique.length; offset += maxPathsPerBatch) {
      const batch = unique.slice(offset, offset + maxPathsPerBatch);
      const listed = runGit('git', ['ls-files', '-z', '--', ...batch.map(literalGitPathspec)], spawnOptions);
      if (listed.error || listed.status !== 0) return fallback();
      for (const file of listed.stdout.split('\0').filter(Boolean)) indexed.add(file);
    }
    const missing = new Set(unique.filter(file => !indexed.has(file) && !existsSync(path.resolve(repoRoot, file))));
    const inHead = new Set();
    if (missing.size) {
      const missingPaths = [...missing];
      for (let offset = 0; offset < missingPaths.length; offset += maxPathsPerBatch) {
        const batch = missingPaths.slice(offset, offset + maxPathsPerBatch);
        const head = runGit('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...batch.map(literalGitPathspec)], spawnOptions);
        if (head.error || head.status !== 0) {
          // An unborn HEAD is normal; other failures cannot prove paths absent.
          const revision = runGit('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], spawnOptions);
          if (!head.error && !revision.error && revision.status === 1) break;
          return fallback();
        }
        for (const file of head.stdout.split('\0').filter(Boolean)) inHead.add(file);
      }
    }
    const candidates = unique.filter(file => !indexed.has(file) && !missing.has(file));
    const ignored = new Set();
    if (candidates.length) {
      // NUL input preserves filename boundaries and treats brackets literally;
      // check-ignore still parses leading ':' pathspec magic.
      const result = runGit('git', ['check-ignore', '--stdin', '-z'], {
        ...spawnOptions, input: candidates.join('\0') + '\0',
      });
      if (result.error || ![0, 1].includes(result.status)) return fallback();
      if (result.status === 0) for (const file of result.stdout.split('\0').filter(Boolean)) ignored.add(file);
    }
    const add = candidates.filter(file => !ignored.has(file));
    const committable = new Set([...indexed, ...inHead, ...add]);
    return { paths: unique.filter(file => committable.has(file)), add };
  } catch {
    return fallback();
  }
}

export function gitIndexLocations(repoRoot) {
  const result = spawnGit(['rev-parse', '--git-dir'], { cwd: repoRoot, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`Could not locate Git directory: ${result.error?.message || result.stderr.trim()}`);
  const gitDir = path.resolve(repoRoot, result.stdout.trim());
  const indexPath = process.env.GIT_INDEX_FILE ? path.resolve(repoRoot, process.env.GIT_INDEX_FILE) : path.join(gitDir, 'index');
  return { gitDir, indexPath, indexDir: path.dirname(indexPath), lockPath: `${indexPath}.lock` };
}

function generationFromBytes(bytes, indexPath, mode) {
  return { exists: true, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, content: bytes, mode, indexPath };
}

// A generation without its bytes: everything a comparison needs, and all that
// may go into a transaction record, which is rewritten at every step of a move.
export function gitIndexDescriptor({ exists, hash, size, mode, indexPath }) {
  return { exists, hash, size, mode, indexPath };
}

const fileIdentity = stat => [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join();

// `known` is an earlier capture. It is still right while the file is the one it
// read: Git replaces the index, and any write shows in these times too. Taken
// before the read, so a change in between is never missed.
function captureIndexPath(indexPath, known = null) {
  const stat = lstatSync(indexPath, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { exists: false, hash: null, size: 0, content: null, mode: null, indexPath };
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Selected Git index is not a regular file: ${indexPath}`);
  const identity = fileIdentity(stat);
  if (known?.exists && known.indexPath === indexPath && known.identity === identity) return known;
  return { ...generationFromBytes(readFileSync(indexPath), indexPath, Number(stat.mode) & 0o7777), identity };
}

export function captureGitIndexGeneration(repoRoot, known = null) {
  return captureIndexPath(gitIndexLocations(repoRoot).indexPath, known);
}

export function sameGitIndexGeneration(left, right) {
  return Boolean(left && right && left.indexPath === right.indexPath && left.exists === right.exists
    && left.hash === right.hash && left.size === right.size && left.mode === right.mode);
}

// Whether the selected index holds a move: it lists the target and not the
// source. Hashes cannot say, because other staging may have landed on top.
export function gitIndexHoldsMove(source, target, repoRoot) {
  assertSafeGitPaths([source, target]);
  const listed = spawnGit(['ls-files', '-z', '--', `:(literal)${source}`, `:(literal)${target}`], { cwd: repoRoot, encoding: 'utf8' });
  if (listed.error || listed.status !== 0) throw new Error(`Could not read the Git index: ${listed.error?.message || listed.stderr.trim()}`);
  const names = new Set(listed.stdout.split('\0').filter(Boolean));
  return names.has(target) && !names.has(source);
}

function fsyncIndexDirectory(directory, testHooks, reason) {
  testHooks?.beforeGitIndexDirectoryFsync?.({ directory, reason });
  const dirFd = openSync(directory, 'r');
  try { fsyncSync(dirFd); } catch (err) { if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EISDIR', 'EPERM'].includes(err?.code)) throw err; } finally { closeSync(dirFd); }
}

// A captured generation holds a Buffer; a record written before schema 3 holds
// the same bytes as base64.
function generationBytes(generation) {
  if (!generation.exists) return Buffer.alloc(0);
  const bytes = typeof generation.content === 'string' ? Buffer.from(generation.content, 'base64') : generation.content;
  if (!Buffer.isBuffer(bytes) || bytes.length !== generation.size
    || createHash('sha256').update(bytes).digest('hex') !== generation.hash) throw new Error('Invalid captured Git index generation.');
  return bytes;
}

export function writeGeneration(filePath, generation, mode = generation.mode ?? (0o666 & ~process.umask())) {
  const bytes = generationBytes(generation);
  const fd = openSync(filePath, 'wx', mode);
  // The umask may be stricter than the mode the index has.
  try { writeFileSync(fd, bytes); fchmodSync(fd, mode); fsyncSync(fd); } finally { closeSync(fd); }
}

// `known` is the file's own generation where it was just read or written: an
// index can be tens of megabytes, and each look at the bytes costs as much as
// the Git command that made them.
function describePrepared(preparedPath, generation, known = null) {
  const stat = lstatSync(preparedPath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Prepared Git index is unsafe: ${preparedPath}`);
  const { size, hash } = known?.exists ? known : generationFromBytes(readFileSync(preparedPath), preparedPath, null);
  return {
    path: preparedPath,
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode & 0o7777,
    size,
    hash,
    generation: gitIndexDescriptor(generation),
  };
}

// `verified` is one that was just found to match: a second name for the same
// file needs no second look at its bytes.
function preparedMatches(prepared, verified = null) {
  try {
    const stat = lstatSync(prepared.path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== prepared.dev || stat.ino !== prepared.ino || (stat.mode & 0o7777) !== prepared.mode || stat.size !== prepared.size) return false;
    if (verified && verified.dev === prepared.dev && verified.ino === prepared.ino && verified.hash === prepared.hash) return true;
    return createHash('sha256').update(readFileSync(prepared.path)).digest('hex') === prepared.hash;
  } catch { return false; }
}

function unlinkPrepared(prepared, testHooks = null, reason = 'prepared-delete', verified = null) {
  if (prepared && preparedMatches(prepared, verified)) {
    unlinkSync(prepared.path);
    fsyncIndexDirectory(path.dirname(prepared.path), testHooks, reason);
  }
}

// A second name for a file, or a copy of it where the folders are on different
// disks. Git replaces an index, it never writes into one, so names may share.
function linkOrWrite(from, to, generation) {
  try { linkSync(from, to); return true; }
  catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    writeGeneration(to, generation);
    return false;
  }
}

/**
 * Both sides of the move in one Git command, on the index `env` selects.
 *
 * A tracked source relocating into an ignored destination is exactly what
 * `git mv` permits: ignore patterns govern NEW untracked paths, not the
 * relocation of content git already tracks. Bare `git add` doesn't make that
 * distinction and refuses ("paths are ignored by one of your .gitignore
 * files"), which failed the whole transaction and rolled the move back — so
 * `runlist archive` was unusable in any repo that gitignores its docs root
 * while force-tracking the docs inside it. Force only when the source is in
 * the index; an untracked source stays subject to the ignore. Git refuses a
 * path it does not know, which answers that without asking first.
 *
 * `plain` is for a move `git add` has accepted once already: the plumbing
 * command stores the same two entries in about half the time.
 */
function stageBothSides(source, target, repoRoot, env, plain) {
  const options = { cwd: repoRoot, encoding: 'utf8', env };
  if (plain) return spawnGit(['update-index', '--add', '--replace', '--remove', '--', target, source], options);
  const literal = [target, source].map(literalGitPathspec);
  const both = spawnGit(['add', '-f', '-A', '--', ...literal], options);
  if (both.error || both.status === 0) return both;
  const known = spawnGit(['ls-files', '--error-unmatch', '--', literal[1]], options);
  return known.error || known.status === 0 ? both : spawnGit(['add', '-A', '--', literal[0]], options);
}

function prepareMoveIndex(source, target, repoRoot, before, options = {}) {
  const testHooks = options.testHooks ?? {};
  const paths = [source, target].map(candidate => path.isAbsolute(candidate) ? path.relative(repoRoot, candidate) : candidate);
  assertSafeGitPaths(paths);
  const { indexDir } = gitIndexLocations(repoRoot);
  const preparedPath = path.join(indexDir, `${ARTIFACT_PREFIX}index-${process.pid}-${randomUUID()}`);
  const artifactPath = options.artifactPath ?? preparedPath;
  // The transaction already keeps these bytes, so the first index only needs
  // its names.
  if (before.exists && options.beforeCopy) linkOrWrite(options.beforeCopy, artifactPath, before);
  else writeGeneration(artifactPath, before);
  let seed = { ...describePrepared(artifactPath, before, before), state: 'preparing', tempPath: preparedPath, work: null };
  testHooks.afterGitIndexArtifact?.({ before, prepared: seed });
  if (artifactPath !== preparedPath && before.exists) {
    if (!linkOrWrite(artifactPath, preparedPath, before)) {
      seed = { ...seed, work: describePrepared(preparedPath, before, before) };
      testHooks.afterGitIndexWorkSeed?.({ before, prepared: seed });
    }
    fsyncIndexDirectory(indexDir, testHooks, 'working-index-link');
  }
  testHooks.beforeGitIndexPrepare?.({ preparedPath, before, prepared: seed });
  const result = stageBothSides(paths[0], paths[1], repoRoot, { ...process.env, GIT_INDEX_FILE: preparedPath }, options.held?.plain);
  let preCheckpointError = null;
  try { testHooks.afterGitIndexSubprocessBeforeCheckpoint?.({ preparedPath, before, prepared: seed, step: 'move-staged', result }); }
  catch (err) { preCheckpointError = err; }
  fsyncIndexDirectory(indexDir, testHooks, 'working-index-step');
  const staged = !result.error && result.status === 0;
  if (staged && !preCheckpointError) {
    if (before.exists && (lstatSync(preparedPath).mode & 0o7777) !== before.mode) chmodSync(preparedPath, before.mode);
    const fd = openSync(preparedPath, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  const generation = captureIndexPath(preparedPath);
  generation.indexPath = before.indexPath;
  const work = generation.exists ? describePrepared(preparedPath, generation, generation) : null;
  const prepareStep = work ? { ...seed, work } : seed;
  testHooks.afterGitIndexPrepareStep?.({ preparedPath, before, prepared: prepareStep, step: 'move-staged' });
  if (preCheckpointError) throw preCheckpointError;
  if (!staged) throw new Error(`Could not stage moved document: ${result.error?.message || result.stderr.trim() || 'git add failed'}`);
  testHooks.duringGitIndexPrepare?.({ preparedPath, before, prepared: prepareStep, step: 'move-staged' });
  if (artifactPath !== preparedPath) {
    unlinkSync(artifactPath);
    linkOrWrite(preparedPath, artifactPath, generation);
  }
  const prepared = { ...describePrepared(artifactPath, generation, generation), state: 'prepared', tempPath: preparedPath, work };
  testHooks.afterGitIndexPrepared?.({ preparedPath, before, generation, prepared });
  return prepared;
}

// A failure that provably happened before `.git/index` was replaced. Rollback
// has to tell this apart from "we may already have published": in the latter
// case it must restore the index and, failing that, retain the transaction for
// manual repair; in this one there is nothing of ours in the index to undo, so
// insisting on a restore turns someone else's concurrent `git add` into a
// wedged repo. `race` additionally means the failure was contention, not a
// verdict — the same call can succeed on a fresh generation.
export function markUnpublishedIndexError(err, { race = false } = {}) {
  if (err && typeof err === 'object') {
    err.gitIndexPublished = false;
    if (race) err.gitIndexRace = true;
  }
  return err;
}

export function gitIndexProvablyUnpublished(err) {
  return err?.gitIndexPublished === false;
}

export function gitIndexPublicationRaced(err) {
  return err?.gitIndexPublished === false && err?.gitIndexRace === true;
}

export const GIT_INDEX_HOLD_PREFIX = `${ARTIFACT_PREFIX}index-lock-`;
// How long to wait for another process to let go of `.git/index.lock`. Git
// holds it for as long as one command takes to write the index.
const GIT_INDEX_LOCK_WAIT_MS = 250;
export const GIT_INDEX_HOLD_WAIT_MS = 500;
const GIT_INDEX_LOCK_RETRY_MS = 2;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

// `.git/index.lock` as a hard link to a file of ours, so that its inode says
// whose it is. Busy is retried; the pause is short because a process that runs
// one Git command after another leaves it free for a moment only.
function linkGitIndexLock(from, lockPath, waitMs) {
  const deadline = Date.now() + waitMs;
  while (true) {
    try { linkSync(from, lockPath); return; }
    catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        const busy = markUnpublishedIndexError(new Error('Git index is locked by another process; transaction index publication was not attempted.'), { race: true });
        busy.gitIndexLocked = true;
        throw busy;
      }
      Atomics.wait(sleepBuffer, 0, 0, GIT_INDEX_LOCK_RETRY_MS);
    }
  }
}

/** Whether Git fits a new path to the letter case of the ones it has, which only `git add` does. */
export function gitIgnoresCase(repoRoot) {
  const result = spawnGit(['config', '--type=bool', '--get', 'core.ignorecase'], { cwd: repoRoot, encoding: 'utf8' });
  return Boolean(result.error) || result.status > 1 || result.stdout.trim() === 'true';
}

// Takes `.git/index.lock` before the index is read, as Git itself does, so
// nothing can change the index while the next one is prepared. `holdPath` must
// already be in the transaction record: after a crash it is what proves the
// lock is ours.
export function holdGitIndex(repoRoot, holdPath, waitMs = GIT_INDEX_HOLD_WAIT_MS) {
  const { lockPath, indexDir } = gitIndexLocations(repoRoot);
  try {
    writeFileSync(holdPath, `runlist ${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    linkGitIndexLock(holdPath, lockPath, waitMs);
    fsyncIndexDirectory(indexDir, null, 'index-hold');
  } catch (err) {
    releaseGitIndexHold(repoRoot, holdPath);
    throw markUnpublishedIndexError(err, { race: Boolean(err?.gitIndexRace) });
  }
}

export function releaseGitIndexHold(repoRoot, holdPath) {
  const { lockPath } = gitIndexLocations(repoRoot);
  const held = lstatSync(holdPath, { throwIfNoEntry: false });
  if (!held?.isFile()) return;
  const lock = lstatSync(lockPath, { throwIfNoEntry: false });
  // The lock goes first: the file that proves it is ours has to outlive it.
  if (lock && lock.dev === held.dev && lock.ino === held.ino) unlinkSync(lockPath);
  unlinkSync(holdPath);
}

function publishIndexGeneration(repoRoot, expected, desired, prepared, options = {}) {
  let published = false;
  try {
    return publishIndexGenerationLocked(repoRoot, expected, desired, prepared, options, state => { published = state; });
  } catch (err) {
    if (!published) markUnpublishedIndexError(err, { race: Boolean(err?.gitIndexRace) });
    throw err;
  }
}

// `held` means the caller has `.git/index.lock` already (`holdGitIndex`).
function publishIndexGenerationLocked(repoRoot, expected, desired, prepared, { testHooks = {}, held = null, lockWaitMs = GIT_INDEX_LOCK_WAIT_MS }, notePublished) {
  const { indexPath, indexDir, lockPath } = gitIndexLocations(repoRoot);
  if (expected.indexPath !== indexPath || desired.indexPath !== indexPath) throw new Error('Selected Git index changed since the transaction snapshot; recovery refused to target a different index.');
  // One made under this same lock a moment ago is known by its inode and size.
  const fresh = held ? prepared : null;
  if (!prepared || prepared.state !== 'prepared' || path.dirname(prepared.tempPath) !== indexDir || !isOwnedArtifact(path.basename(prepared.tempPath), 'index') || !preparedMatches(prepared, fresh)) throw new Error('Prepared Git index ownership could not be verified.');
  if ((desired.exists && (prepared.hash !== desired.hash || prepared.size !== desired.size || prepared.mode !== desired.mode)) || (!desired.exists && prepared.size !== 0)) throw new Error('Prepared Git index artifact does not match the desired generation.');
  const publication = prepared.work ?? prepared;
  if (!preparedMatches(publication, prepared) || (desired.exists && (publication.hash !== desired.hash || publication.size !== desired.size || publication.mode !== desired.mode)) || (!desired.exists && publication.size !== 0)) throw new Error('Selected-directory Git working index does not match the desired generation.');
  let lockOwned = false;
  if (!held) try {
    linkGitIndexLock(publication.path, lockPath, lockWaitMs);
    lockOwned = true;
    fsyncIndexDirectory(indexDir, testHooks, 'lock-acquisition');
  } catch (err) {
    if (lockOwned) {
      try {
        const lock = lstatSync(lockPath);
        if (lock.dev === publication.dev && lock.ino === publication.ino) {
          unlinkSync(lockPath);
          fsyncIndexDirectory(indexDir, null, 'lock-acquisition-rollback');
        }
      } catch { /* retain original durability error */ }
    }
    throw err;
  }
  let published = false;
  try {
    testHooks.afterGitIndexLock?.({ lockPath, expected, desired });
    // Under a lock taken before the index was read, this only confirms it.
    const current = captureIndexPath(indexPath, held ? expected : null);
    if (!sameGitIndexGeneration(current, expected)) throw markUnpublishedIndexError(new Error('Git index changed before transaction publication; current staging was preserved.'), { race: true });
    testHooks.afterGitIndexCompare?.({ lockPath, current, desired });
    if (desired.exists) {
      // .git/index is routinely held open by concurrent git processes and IDE git
      // extensions, so on Windows this publish needs the retry.
      commitRename(held ? publication.path : lockPath, indexPath, testHooks);
      lockOwned = false;
    } else {
      if (existsSync(indexPath)) unlinkSync(indexPath);
      const lock = lstatSync(lockPath);
      if (!lock.isFile() || lock.isSymbolicLink() || lock.dev !== publication.dev || lock.ino !== publication.ino) throw new Error('Transaction-owned Git index lock was replaced before deletion.');
      unlinkSync(lockPath);
      lockOwned = false;
    }
    published = true;
    notePublished(true);
    fsyncIndexDirectory(indexDir, testHooks, 'publication');
    testHooks.afterGitIndexPublication?.({ indexPath, desired });
    return desired;
  } finally {
    if (!published && lockOwned) {
      try {
        const lock = lstatSync(lockPath);
        if (lock.dev === publication.dev && lock.ino === publication.ino) {
          unlinkSync(lockPath);
          fsyncIndexDirectory(indexDir, testHooks, 'failed-lock-delete');
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
  }
}

export function stageMovePathsCas(source, target, repoRoot, before, options = {}) {
  let prepared;
  // Preparation writes only to transaction-owned scratch indexes, so anything
  // that fails here — a refused `git add`, a failing clean filter — leaves the
  // real index untouched by definition.
  try { prepared = prepareMoveIndex(source, target, repoRoot, before, options); }
  catch (err) { throw markUnpublishedIndexError(err); }
  let published = null;
  try {
    published = publishIndexGeneration(repoRoot, before, prepared.generation, prepared, options);
    // Every other Git command waits for this lock, so nothing is tidied under it.
    options.held?.release();
    return published;
  } finally {
    const verified = published && prepared;
    if (prepared.work && prepared.work.path !== prepared.path) unlinkPrepared(prepared.work, options.testHooks, 'working-index-delete', verified);
    unlinkPrepared(prepared, options.testHooks, undefined, verified);
  }
}

export function restoreGitIndexCas(before, ownedAfter, repoRoot, options = {}) {
  const { indexDir } = gitIndexLocations(repoRoot);
  const preparedPath = options.artifactPath ?? path.join(indexDir, `${ARTIFACT_PREFIX}index-restore-${process.pid}-${randomUUID()}`);
  let artifact = null;
  try {
    writeGeneration(preparedPath, before);
    const prepared = gitIndexDescriptor(before);
    const tempPath = path.join(indexDir, `${ARTIFACT_PREFIX}index-restore-${process.pid}-${randomUUID()}`);
    artifact = { ...describePrepared(preparedPath, prepared), state: 'preparing', tempPath, work: null };
    options.testHooks?.afterGitRestoreArtifact?.({ before, ownedAfter, prepared: artifact });
    writeGeneration(tempPath, before);
    const work = describePrepared(tempPath, prepared);
    artifact = { ...artifact, state: 'prepared', work };
    options.testHooks?.afterGitRestorePrepared?.({ before, ownedAfter, preparedPath, prepared: artifact });
    return publishIndexGeneration(repoRoot, ownedAfter, prepared, artifact, { ...options, lockWaitMs: GIT_INDEX_HOLD_WAIT_MS });
  } finally {
    if (artifact?.work) unlinkPrepared(artifact.work, options.testHooks, 'restore-working-index-delete');
    unlinkPrepared(artifact, options.testHooks, 'restore-prepared-delete');
  }
}

// `.git/index.lock` is only ever ours as a hard link to the prepared index, so
// the recorded publication inode identifies it even after the artifact itself
// is unlinked.
//
// The inode alone is not enough. Once our file is gone its number is free, and
// the next file made in the folder, usually the `index.lock` of the command
// that won the race, gets it. The bytes settle it.
function lockIsOurs(lockPath, prepared) {
  return preparedMatches({ ...(prepared.work ?? prepared), path: lockPath });
}

// `abandoned` means the owner is proven dead. While the record says
// `preparing`, its two files are unfinished scratch whose names it gave out
// before they existed, so a kill between a write and the next record leaves
// bytes the record cannot describe, and they go. A live owner keeps what it
// cannot verify.
export function reclaimPreparedGitIndex(manifestGitIndex, repoRoot, options = {}) {
  const prepared = manifestGitIndex?.prepared;
  if (!prepared) return { cleaned: false, retainedPaths: [] };
  const retainedPaths = [];
  const scratch = Boolean(options.abandoned) && prepared.state === 'preparing';
  const discard = filePath => {
    if (!lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return false;
    unlinkSync(filePath);
    fsyncIndexDirectory(path.dirname(filePath), options.testHooks, 'recovery-scratch-delete');
    return true;
  };
  const { indexPath, indexDir, lockPath } = gitIndexLocations(repoRoot);
  if (manifestGitIndex.before?.indexPath !== indexPath || prepared.generation?.indexPath !== indexPath) throw new Error('Recovery environment selects a different Git index than the abandoned transaction.');
  if (path.dirname(prepared.tempPath) !== indexDir || !isOwnedArtifact(path.basename(prepared.tempPath), 'index')) throw new Error('Abandoned prepared Git index path is unsafe.');
  // Git's own lock on the working index, left by a `git add` that died with us.
  if (options.abandoned) discard(`${prepared.tempPath}.lock`);
  if (!existsSync(prepared.path)) {
    // The lock is only ever ours as a hard link to the publication inode, so a
    // lock that does not carry that inode cannot be ours — it belongs to a live
    // `git` (a plain `git status` takes index.lock to rewrite its stat cache).
    // Leaving it is right; treating it as damage was not. That throw travelled
    // up as a failed rollback and retained the transaction, so a few hundred
    // milliseconds of ordinary Git activity bricked every later mutation in the
    // repo until `doctor --transactions --apply` ran.
    if (existsSync(lockPath) && lockIsOurs(lockPath, prepared)) throw new Error('A transaction-owned Git index lock outlived its prepared artifact; it was preserved.');
    if (existsSync(prepared.tempPath) && !(scratch && discard(prepared.tempPath))) retainedPaths.push(prepared.tempPath);
    return { cleaned: false, retainedPaths };
  }
  if (!preparedMatches(prepared) && !scratch) throw new Error('Abandoned prepared Git index ownership could not be verified.');
  if (existsSync(prepared.tempPath)) {
    const expectedWork = prepared.work ?? { ...prepared, path: prepared.tempPath };
    if (!preparedMatches(expectedWork)) {
      if (prepared.state !== 'preparing') throw new Error('Abandoned Git working index is foreign or unverified; it was preserved.');
      if (!scratch || !discard(prepared.tempPath)) retainedPaths.push(prepared.tempPath);
    } else {
      unlinkPrepared(expectedWork, options.testHooks, 'recovery-working-index-delete');
    }
  }
  // Unfinished work never got as far as taking the lock.
  if (existsSync(lockPath) && !scratch) {
    if (!lockIsOurs(lockPath, prepared)) throw new Error('Git index lock is foreign; it was preserved.');
    unlinkSync(lockPath);
    fsyncIndexDirectory(indexDir, options.testHooks, 'recovery-lock-delete');
  }
  if (!scratch || !discard(prepared.path)) unlinkPrepared(prepared, options.testHooks, 'recovery-prepared-delete');
  return { cleaned: true, retainedPaths };
}

export function stageMovePaths(source, target, repoRoot) {
  const before = captureGitIndexGeneration(repoRoot);
  return stageMovePathsCas(source, target, repoRoot, before);
}

// Legacy selected-path helpers remain read-only compatibility surfaces.
export function captureGitIndexPaths(paths, repoRoot) {
  const relative = paths.map(candidate => path.isAbsolute(candidate) ? path.relative(repoRoot, candidate) : candidate);
  assertSafeGitPaths(relative);
  const result = spawnGit(['ls-files', '--stage', '-z', '--', ...relative], { cwd: repoRoot, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`Could not snapshot Git index: ${result.error?.message || result.stderr.trim()}`);
  const records = result.stdout.split('\0').filter(Boolean);
  return { paths: relative, records, identity: createHash('sha256').update(result.stdout).digest('hex') };
}

export function restoreGitIndexPathsCas(before, ownedAfter, repoRoot) {
  const current = captureGitIndexPaths(before.paths, repoRoot);
  if (!before || !ownedAfter || current.identity !== ownedAfter.identity) {
    throw new Error(`Git index changed after transaction staging for: ${before.paths.join(', ')}; current staging was preserved.`);
  }
  restoreGitIndexPaths(before, repoRoot);
}

export function restoreGitIndexPaths(snapshot, repoRoot) {
  assertSafeGitPaths(snapshot.paths);
  const firstHash = snapshot.records[0]?.match(/^\d+ ([0-9a-f]+) /)?.[1];
  const removals = snapshot.paths.map(filePath => `0 ${'0'.repeat(firstHash?.length ?? 40)}\t${filePath}\n`);
  const records = snapshot.records.map(record => {
    const match = /^(\d+) ([0-9a-f]+) (\d+)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error(`Unexpected Git index record: ${record}`);
    return `${match[1]} ${match[2]} ${match[3]}\t${match[4]}\n`;
  });
  const restored = spawnGit(['update-index', '--index-info'], {
    cwd: repoRoot,
    encoding: 'utf8',
    input: [...removals, ...records].join(''),
  });
  if (restored.error || restored.status !== 0) {
    throw new Error(`Could not restore Git index: ${restored.error?.message || restored.stderr.trim() || 'git update-index failed'}`);
  }
}

export function gitDiffSince(relPath, sinceDate, repoRoot, opts = {}) {
  ensureGit();
  // Find the last commit at or before sinceDate
  const baseline = spawnGit([
    'log', '-1', '--before=' + sinceDate + 'T23:59:59', '--format=%H', '--', relPath
  ], { cwd: repoRoot, encoding: 'utf8' });

  const baseRef = baseline.stdout.trim();
  if (!baseRef) return null;

  const diffArgs = ['diff', baseRef, 'HEAD'];
  if (opts.stat) diffArgs.push('--stat');
  diffArgs.push('--', relPath);

  const result = spawnGit(diffArgs, { cwd: repoRoot, encoding: 'utf8' });
  return result.stdout || null;
}

/** Whether `repoRoot` is inside a Git working tree. */
export function insideGitRepo(repoRoot) {
  ensureGit();
  const result = spawnGit(['rev-parse', '--is-inside-work-tree'], { cwd: repoRoot, encoding: 'utf8' });
  return !result.error && result.status === 0 && result.stdout.trim() === 'true';
}

/** The last commit this branch had before `time` (a Date), or null. A merged branch counts from its merge. */
export function lastCommitBefore(time, repoRoot) {
  const age = Math.floor(time.getTime() / 1000) - 1;
  const result = spawnGit(['rev-list', '-1', '--first-parent', `--min-age=${age}`, 'HEAD', '--'], { cwd: repoRoot, encoding: 'utf8' });
  return (!result.error && result.status === 0 && result.stdout.trim()) || null;
}

/**
 * The Markdown files under `repoRoot` that `commit` holds and that have a line
 * matching one of `patterns`, as [{ path, raw }] with paths from `repoRoot`.
 * Git's own search picks them, so a large repository is not read whole.
 */
export function markdownAtCommit(commit, patterns, repoRoot, { fixed = false } = {}) {
  const options = { cwd: repoRoot, maxBuffer: Infinity };
  const found = spawnGit([
    '-c', 'grep.fullName=false', 'grep', '--no-color', '--no-recurse-submodules', '-l', '-z', '-i', fixed ? '-F' : '-E',
    ...patterns.flatMap(pattern => ['-e', pattern]), commit, '--', '*.md',
  ], { ...options, encoding: 'utf8' });
  // Exit 1 is Git's answer that no file matches.
  if (found.error || (found.status !== 0 && found.status !== 1)) {
    throw new Error(`git grep failed: ${found.error?.message ?? found.stderr.trim()}`);
  }
  const paths = found.stdout.split('\0').filter(Boolean).map(name => name.slice(commit.length + 1)).filter(name => !name.includes('\n'));
  if (!paths.length) return [];
  const read = spawnGit(['cat-file', '--batch'], { ...options, input: paths.map(name => `${commit}:./${name}\n`).join('') });
  const texts = !read.error && read.status === 0 ? parseBatchObjects(read.stdout, paths.length) : null;
  if (!texts) throw new Error(`git cat-file failed: ${read.error?.message ?? String(read.stderr).trim()}`);
  return paths.map((name, i) => ({ path: name, raw: texts[i] })).filter(file => file.raw !== null);
}
