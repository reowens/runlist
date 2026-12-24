import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dim } from './color.mjs';

// The one list of environment variables that can name the session runlist is
// running inside. It lives here, in a leaf module, because both consumers must
// read the same list: `currentSessionId` below (journal attribution, which falls
// back to the shell) and `authoritativeSessionId` in pickup.mjs (plan ownership,
// which fails closed). Two hand-maintained copies is how the OpenCode entries
// drifted into naming variables OpenCode does not set.
//
// Order is most-specific-first. `OPENCODE_PID` is a real fallback, not a guess:
// OpenCode's CLI middleware sets it on the process every tool shell inherits,
// and it is per-OpenCode-process rather than per-session, so it sits below the
// session-scoped names above it and above `TERM_SESSION_ID` — a terminal id is
// shared by every agent run in that window and outlives all of them.
// `scope: 'session'` means the variable names one agent session; `'process'`
// and `'terminal'` are coarser — several sessions can share one, so they cannot
// tell two of them apart. `runlist doctor --session` reports that distinction, and
// it is the whole reason `runlist install opencode` exists.
const SESSION_ID_SOURCES = [
  { variable: 'RUNLIST_SESSION_ID', prefix: null, scope: 'session', host: 'explicit override' },
  { variable: 'DOTMD_SESSION_ID', prefix: null, scope: 'session', host: 'explicit override' },
  { variable: 'CLAUDE_CODE_SESSION_ID', prefix: null, scope: 'session', host: 'Claude Code' },
  { variable: 'CLAUDE_SESSION_ID', prefix: null, scope: 'session', host: 'Claude Code' },
  // Verified against codex-cli 0.153.4 (2026-09-07): `codex exec` ran
  // `env | grep ^CODEX` in a tool shell and printed both variables, each equal
  // to the "session id:" line Codex prints in its own header, so they name one
  // Codex thread (session), not the Codex process. THREAD_ID is what the exec
  // path (core/src/exec.rs) sets first; SESSION_ID is its older twin. No
  // CODEX_PID exists, so a Codex claim records no owning process and reads as
  // 'unverifiable' — a takeover stays an explicit --force.
  { variable: 'CODEX_THREAD_ID', prefix: null, scope: 'session', host: 'Codex' },
  { variable: 'CODEX_SESSION_ID', prefix: null, scope: 'session', host: 'Codex' },
  { variable: 'OPENCODE_SESSION_ID', prefix: null, scope: 'session', host: 'OpenCode' },
  { variable: 'OPENCODE_SESSION', prefix: null, scope: 'session', host: 'OpenCode' },
  { variable: 'OPENCODE_PID', prefix: 'opencode', scope: 'process', host: 'OpenCode' },
  { variable: 'TERM_SESSION_ID', prefix: 'term', scope: 'terminal', host: 'terminal' },
];

// Which source named the session, with the id it produced — or null when the
// environment names none.
export function hostSessionSource(env = process.env) {
  for (const source of SESSION_ID_SOURCES) {
    const value = env[source.variable]?.trim();
    if (!value) continue;
    return { ...source, id: source.prefix ? `${source.prefix}:${value}` : value };
  }
  return null;
}

// The agent session runlist runs inside, or null in a plain terminal. A
// terminal id names a window, not an agent, so it does not count: consuming a
// prompt there would archive it with no session to read it.
export function agentSessionSource(env = process.env) {
  const source = hostSessionSource(env);
  return source && source.scope !== 'terminal' ? source : null;
}

// Every variable that can name a session, for a caller that must clear them all.
export const SESSION_ID_VARIABLES = SESSION_ID_SOURCES.map(source => source.variable);

// The session id the environment names, or null when it names none.
export function hostSessionId(env = process.env) {
  return hostSessionSource(env)?.id ?? null;
}

// Stable identifier for the current shell/agent session. Used for journal
// attribution and hint de-duplication — not for any plan locking.
export function currentSessionId() {
  return hostSessionId() ?? `shell:${os.userInfo().username}@${os.hostname()}`;
}

// The running CLI's version, read once and memoized — several surfaces compare
// it against what a host integration was generated from.
let cachedVersion;
export function runlistVersion() {
  if (cachedVersion === undefined) {
    try {
      const pkgPath = path.resolve(fileURLToPath(import.meta.url), '..', '..', 'package.json');
      cachedVersion = JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? null;
    } catch {
      cachedVersion = null;
    }
  }
  return cachedVersion;
}

// Public compatibility alias for callers of older builds.
export const dotmdVersion = runlistVersion;

const physical = dir => { try { return realpathSync(dir); } catch { return path.resolve(dir); } };

// Folders a repository search never steps up into, read from
// GIT_CEILING_DIRECTORIES as git reads it, so runlist and git agree on the root.
export function gitCeilings(env = process.env) {
  return new Set((env.GIT_CEILING_DIRECTORIES ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(physical));
}

// The nearest folder at or above `start` with a `.git` entry, or null.
export function findGitRoot(start, env = process.env) {
  const ceilings = gitCeilings(env);
  for (let dir = path.resolve(start); ;) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir || (ceilings.size && ceilings.has(physical(parent)))) return null;
    dir = parent;
  }
}

// Is `bin` runnable from PATH? Used to decide whether runlist can drive a host's
// own CLI or must print the in-session commands for the user to run instead.
export function which(bin) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    return spawnSync(cmd, [bin], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
}

// Windows resolves `foo` to `foo.cmd` only through a shell; spawn needs the
// real name.
export function executableName(bin) {
  return process.platform === 'win32' && !bin.endsWith('.cmd') ? `${bin}.cmd` : bin;
}

export function escapeTable(value) {
  return String(value).replace(/\|/g, '\\|');
}

export function asString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function toSlug(plan) {
  return path.basename(plan.path, '.md');
}

export function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 3) + '...';
}

export function normalizeStringList(value) {
  if (Array.isArray(value)) {
    return value.map(item => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()];
  }
  return [];
}

export function normalizeBlockers(blockers) {
  if (Array.isArray(blockers)) {
    return blockers.map(item => String(item));
  }
  if (typeof blockers === 'string' && blockers.trim()) {
    return [blockers.trim()];
  }
  return [];
}

export function mergeUniqueStrings(...lists) {
  return [...new Set(lists.flat().filter(Boolean))];
}

export function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function toRepoPath(absolutePath, repoRoot) {
  return path.relative(repoRoot, absolutePath).split(path.sep).join('/');
}

// True when any path segment equals `config.archiveDir`. Covers both
// `docs/plans/archived/foo.md` and `docs/prompts/archived/foo.md` regardless
// of whether the layout is single-root or flat-array. Read-side commands use
// this to skip files whose frontmatter `status:` has drifted out of sync with
// their archive location (issue #13).
export function isArchivedPath(repoPath, config) {
  if (!repoPath || !config?.archiveDir) return false;
  return repoPath.split('/').includes(config.archiveDir);
}

// Emit a `files: a b c` line to stderr listing every doc / index path
// the command touched (deduped, sorted, repo-relative). Lets agents do
// `git add` with the exact set instead of guessing. Opt-in via
// `--show-files` on lifecycle commands; default off to keep output stable.
export function emitFilesFooter(paths, config) {
  const rel = [...new Set(paths.filter(Boolean))]
    .map(p => path.isAbsolute(p) ? toRepoPath(p, config.repoRoot) : p)
    .sort();
  if (rel.length === 0) return;
  process.stderr.write(`files: ${rel.join(' ')}\n`);
}

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Coarse "how long ago", for messages where the exact interval matters less than
// which order of magnitude it is — a claim held 3d is a dead session, one held
// 4m is a colleague mid-edit. Lives here rather than in either caller because
// `hud` and `pickup` both need it and util is a leaf both already import.
export function relTime(ts, now = Date.now()) {
  const t = new Date(ts).getTime();
  if (!Number.isFinite(t)) return '?';
  const delta = Math.max(0, now - t);
  const sec = Math.floor(delta / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function warn(message) {
  process.stderr.write(`${dim(message)}\n`);
}

export class DotmdError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DotmdError';
  }
}

export function die(message) {
  throw new DotmdError(message);
}

export function levenshtein(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const matrix = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      const cost = b[i - 1] === a[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost);
    }
  }
  return matrix[b.length][a.length];
}

// Edit distance, but only as far as the caller cares. Returns the distance when
// it is <= limit and null when it provably exceeds it. The suggester asks
// "within 3 edits?" of every candidate in the index, and the full matrix
// computes an exact answer it then throws away: ~900 cells and two allocations
// per pair, several hundred thousand pairs per unresolved reference on a large
// corpus. Only cells within `limit` of the diagonal can hold a value <= limit,
// so this walks that band in two flat rows and abandons a row whose cheapest
// cell is already past the limit. Distances <= limit are identical to
// `levenshtein`'s — test/util.test.mjs checks that against it directly.
export function levenshteinWithin(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return null;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const over = limit + 1;
  let prev = new Int32Array(a.length + 2).fill(over);
  let cur = new Int32Array(a.length + 2).fill(over);
  for (let j = 0; j <= Math.min(a.length, limit); j++) prev[j] = j;
  for (let i = 1; i <= b.length; i++) {
    const lo = Math.max(1, i - limit);
    const hi = Math.min(a.length, i + limit);
    // Reset the cells this row will write plus the two the next row reads as
    // band neighbours, so nothing stale survives the row swap.
    cur.fill(over, Math.max(0, lo - 1), hi + 2);
    cur[0] = i <= limit ? i : over;
    let rowMin = over;
    for (let j = lo; j <= hi; j++) {
      const substitution = prev[j - 1] + (b.charCodeAt(i - 1) === a.charCodeAt(j - 1) ? 0 : 1);
      const deletion = prev[j] + 1;
      const insertion = cur[j - 1] + 1;
      let best = substitution < deletion ? substitution : deletion;
      if (insertion < best) best = insertion;
      if (best > limit) best = over;
      cur[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > limit) return null;
    const swap = prev; prev = cur; cur = swap;
  }
  const distance = prev[a.length];
  return distance <= limit ? distance : null;
}

// Top-N candidates from a list, ranked for "did you mean" hints. Substring
// match wins (cheap and intent-revealing for typos that share a prefix or
// stem); Levenshtein distance ≤3 catches transpositions and small edits.
// Results are deduped and capped. Empty input or empty candidate list returns
// an empty array — callers should suppress the hint line in that case.
export function suggestCandidates(query, candidates, max = 3) {
  if (!query || !candidates?.length) return [];
  const lower = String(query).toLowerCase();
  const scored = new Map();

  for (const cand of candidates) {
    if (!cand) continue;
    const candLower = String(cand).toLowerCase();
    if (candLower === lower) continue;
    if (candLower.includes(lower) || lower.includes(candLower)) {
      // Substring hits sort first; shorter candidates rank higher within that bucket.
      scored.set(cand, Math.min(scored.get(cand) ?? Infinity, candLower.length));
    }
  }

  if (scored.size < max) {
    for (const cand of candidates) {
      if (!cand || scored.has(cand)) continue;
      const candLower = String(cand).toLowerCase();
      if (candLower === lower) continue;
      // The candidate list here is every basename AND every repo path in the
      // index, so on a large corpus this loop ran hundreds of thousands of
      // distance computations per unresolved reference. Only "within 3 edits"
      // matters, so it asks for exactly that.
      const dist = levenshteinWithin(lower, candLower, 3);
      if (dist !== null) scored.set(cand, 1000 + dist);
    }
  }

  return [...scored.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, max)
    .map(([cand]) => cand);
}

// One argument as it must be typed into a POSIX shell: bare when it is plainly
// safe, otherwise double-quoted with `"`, `\`, `$` and backtick escaped.
export function shellQuote(value) {
  const raw = String(value);
  return /^[A-Za-z0-9_./:@+-]+$/.test(raw) ? raw : `"${raw.replace(/["\\$`]/g, '\\$&')}"`;
}

// How to spawn a host's command. A Windows `.cmd` shim runs only through a shell,
// which takes 1 line: args passed beside `shell: true` are joined unquoted, so a
// path with a space breaks and Node prints a deprecation warning.
export function hostCommand(file, args, { shell = /\.(?:cmd|bat)$/i.test(file), platform = process.platform } = {}) {
  if (platform !== 'win32' || !shell) return { file, args, shell: false };
  const quote = value => (/^[\w./:@=+\\~-]+$/.test(value) ? value : `"${value.replaceAll('"', '""')}"`);
  return { file: [file, ...args].map(quote).join(' '), args: [], shell: true };
}

// `spawnSync` for a host's command, with a shell when `options.shell` asks for 1.
export function spawnHostSync(file, args, options = {}) {
  const command = hostCommand(file, args, { shell: Boolean(options.shell) });
  return spawnSync(command.file, command.args, { ...options, shell: command.shell });
}

// The file an argument names, tried as given, then against the repo root and
// each docs root in order. A folder of the same name is passed over, so a bare
// `gallery` never stops at `docs/modules/gallery/`; `{ directories: true }`
// accepts one for callers that ask where a path points.
export function resolveDocPath(input, config, { directories = false } = {}) {
  if (!input) return null;
  const found = file => {
    try {
      const stat = statSync(file);
      return stat.isFile() || (directories && stat.isDirectory());
    } catch { return false; }
  };
  if (path.isAbsolute(input)) return found(input) ? input : null;

  let candidate = path.resolve(config.repoRoot, input);
  if (found(candidate)) return candidate;

  const roots = config.docsRoots || [config.docsRoot];
  for (const root of roots) {
    candidate = path.resolve(root, input);
    if (found(candidate)) return candidate;
  }

  return null;
}

// Resolve a reference path written in frontmatter or a body link.
// Tries doc-relative first (the historical convention), then falls back to
// repo-root-relative — so paths like `docs/foo/bar.md` written from any nesting
// level resolve correctly. Returns the absolute path if either form exists,
// else null.
export function resolveRefPath(relPath, docDir, repoRoot) {
  if (!relPath) return null;
  const docRelative = path.resolve(docDir, relPath);
  if (existsSync(docRelative)) return docRelative;
  const repoRelative = path.resolve(repoRoot, relPath);
  if (existsSync(repoRelative)) return repoRelative;
  return null;
}

// A folder directly inside a Claude Code plugin that is on PATH: bin/, which
// Claude Code adds for the commands Claude runs, or the runlist plugin's
// scripts/, which its session start adds and which holds its own `runlist`. That
// copy belongs to the plugin and moves with it, so anything looking for an
// installed CLI on PATH (updates, the release's copy check) passes it over.
export function isPluginBin(dir, exists = existsSync) {
  return exists(path.join(dir, '..', '.claude-plugin', 'plugin.json'));
}
