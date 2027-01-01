import { mkdirStateSync } from './state-directory.mjs';
import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { sanitizeTelemetryText } from './journal.mjs';
import { stateDir } from './naming.mjs';
import { isPathInside } from './path-containment.mjs';
import { availableSessionId, sessionProcessOwner } from './pickup.mjs';
import { findGitRoot, hostSessionSource } from './util.mjs';

// What each agent session changed, so sessions that share a checkout can tell
// whose uncommitted files are whose. One file for each session, append only:
// parallel tool calls and subagents run several hooks at once for one session,
// and one short append is the write that needs no lock.
//
// The guard hook writes just before an edit runs. An edit that then fails
// leaves the file as Git has it, and readers only report files Git shows as
// changed. Kept: file names, words of a command that look like
// one, and times. Never the command itself. Local state: never committed, never sent anywhere.

const sessionsDir = config => path.join(stateDir(config.repoRoot), 'sessions');

// Session ids are UUIDs, but an override can be any text, and `opencode:1` is
// no file name on Windows.
export const logName = sessionId => `${/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(sessionId) ? sessionId
  : `id-${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}`}.jsonl`;
const logFile = (config, sessionId) => path.join(sessionsDir(config), logName(sessionId));

/** The real path of a file that may not exist yet, through its nearest folder that does. */
export function realPath(file) {
  try { return realpathSync(file); } catch { /* try its folder */ }
  const parent = path.dirname(file);
  return parent === file ? file : path.join(realPath(parent), path.basename(file));
}

/** The checkout whose files this run is about: a linked worktree's own, also where it shares the main one's state. */
export function checkoutTop(config) {
  const start = config.checkout?.worktree ?? config.repoRoot;
  return realPath(findGitRoot(start) ?? start);
}

/** Absolute paths of the files a tool call is about to change. */
export function editedFiles(payload, cwd = process.cwd()) {
  const input = payload?.tool_input ?? {};
  let files = [];
  if (['Edit', 'Write', 'MultiEdit'].includes(payload?.tool_name)) files = [input.file_path];
  else if (payload?.tool_name === 'apply_patch') {
    const patch = input.command || input.patchText;
    if (typeof patch === 'string') files = [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\r?$/gm)].map(match => match[1]);
  }
  const base = typeof payload?.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : cwd;
  return [...new Set(files.filter(file => typeof file === 'string' && file.trim()).map(file => realPath(path.resolve(base, file))))];
}

export const parse = (source) => {
  const events = [];
  for (const line of source.split('\n')) {
    if (!line) continue;
    // A line cut short by a stop, or written by something else, is skipped.
    try {
      const event = JSON.parse(line);
      if (event && typeof event.t === 'string' && Number.isFinite(Date.parse(event.at))) events.push(event);
    } catch { /* skip */ }
  }
  return events;
};

export const sameOwner = (a, b) => (a?.pid ?? null) === (b?.pid ?? null)
  && (a?.hostname ?? null) === (b?.hostname ?? null)
  && (a?.processStartIdentity ?? null) === (b?.processStartIdentity ?? null);

// Files a shell command names. Agents often edit with sed, a heredoc or a short
// script, and the hook runs before the command, so it notes the names now and
// the session's next tool call looks at which of them changed.
//
// Only a part of the command that could write counts. A file that was merely
// read, tested or committed would otherwise be credited to this session when
// another one changes it in the meantime.
const NAMED_LIMIT = 100;
const MISSING_LIMIT = 30;
const FOLDER_LIMIT = 20;
const READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'view', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'ls', 'stat', 'file', 'diff', 'cmp',
  'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'uniq', 'cut', 'tr', 'jq', 'tree', 'du', 'echo', 'printf', 'test', '[', 'cd', 'pwd', 'which', 'open',
  'pytest', 'jest', 'vitest', 'mocha', 'tsc']);
const GIT_READERS = new Set(['status', 'diff', 'log', 'show', 'blame', 'grep', 'add', 'commit', 'push', 'fetch', 'rev-parse', 'ls-files', 'cat-file', 'check-ignore', 'shortlog', 'branch', 'tag']);
const EXTENSION = /\.(?:[cm]?[jt]sx?|json[cl5]?|mdx?|txt|ya?ml|toml|ini|cfg|conf|env|css|s[ac]ss|less|html?|xml|svg|vue|svelte|astro|py|rb|go|rs|java|kts?|swift|c|cc|cpp|h|hpp|cs|php|pl|lua|sh|bash|zsh|fish|ps1|sql|graphql|proto|csv|tsv|lock|snap)$/i;

function onlyReads(part) {
  // Output sent away is not a file written.
  if (/>/.test(part.replace(/\d?>&\d?-?|&?\d?>>?\s*\/dev\/null/g, ''))) return false;
  const words = part.trim().replace(/^[({\s]+/, '').split(/\s+/);
  while (words.length && (/^[A-Za-z_]\w*=\S*$/.test(words[0]) || ['time', 'command', 'env', 'nice', 'sudo', 'then', 'do', 'if', '!'].includes(words[0]))) words.shift();
  const name = (words[0] ?? '').split('/').pop();
  const flags = words.slice(1);
  if (name === 'git') {
    const at = flags.findIndex((word, index) => !word.startsWith('-') && !['-C', '-c'].includes(flags[index - 1]));
    return GIT_READERS.has(flags[at]);
  }
  if (name === 'sed') return !flags.some(word => /^-[a-zA-Z]*i|^--in-place/.test(word));
  if (['awk', 'gawk'].includes(name)) return !flags.includes('inplace');
  if (name === 'find') return !flags.some(word => /^-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)$/.test(word));
  if (name === 'node') return flags.includes('--test') || flags.includes('--check') || flags.includes('-c');
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return flags[0] === 'test' || flags[0] === 't';
  return READERS.has(name);
}

export function namedFiles(command, bases, inside, { reads = false } = {}) {
  // Tokens and passwords go first: a name that is kept may be any word that
  // looks like a file.
  const source = sanitizeTelemetryText(command);
  const folders = [...bases];
  for (const [, dir] of source.matchAll(/(?:^|[;&|(\n])\s*cd\s+["']?([^\s"';&|)$]+)/g)) folders.push(path.resolve(bases[0], dir));
  const words = source.split(/\n|&&|\|\||[;|]/).filter(part => reads || !onlyReads(part)).flatMap(part => part.split(/[\s'"`=:,;()<>|&{}[\]$*]+/));
  const tokens = [...new Set(words)].filter(token => token && token.length < 300 && !token.startsWith('-')).slice(0, 2000);
  // A script often keeps its folder apart: R = 'src/modules', then R + 'a.js'.
  // Such a pair counts only for a file that is there: a new one is a guess.
  const joined = new Set();
  for (const token of tokens) {
    if (joined.size >= FOLDER_LIMIT) break;
    if (!token.includes('/')) continue;
    const folder = bases.map(base => path.resolve(base, token)).find(dir => inside(dir) && isFolder(dir));
    if (folder && !folders.includes(folder)) joined.add(folder);
  }
  const present = new Set();
  const missing = new Set();
  for (const token of tokens) {
    if (present.size >= NAMED_LIMIT) break;
    const places = path.isAbsolute(token) ? folders.slice(0, 1) : EXTENSION.test(token) ? [...folders, ...joined] : folders;
    for (const base of places) {
      const file = path.resolve(base, token);
      let stat = null;
      try { stat = statSync(file); } catch { /* not there, or not yet */ }
      if (stat ? !stat.isFile() : missing.size >= MISSING_LIMIT || joined.has(base) || !EXTENSION.test(token) || !isFolder(path.dirname(file))) continue;
      const real = realPath(file);
      if (inside(real)) (stat ? present : missing).add(real);
    }
  }
  return { present: [...present], missing: [...missing] };
}

const isFolder = (dir) => { try { return statSync(dir).isDirectory(); } catch { return false; } };

// Calls sent together reach the hook together, so a call this soon after a
// command says nothing about whether that command has finished.
const SETTLE_MS = 2000;
const RUN_LIMIT_MS = 10 * 60 * 1000;

const finished = events => new Set(events.filter(event => event.t === 'done').map(event => event.run));

/** What a noted command changed by `until`: `[{ path, at }]`. */
function runChanges(run, until) {
  const found = [];
  const from = Date.parse(run.at);
  // Coarse file clocks can put a write slightly before the note about it. File
  // times have fractions of a millisecond and `until` has none.
  const during = at => at >= from - 20 && at < Math.min(until, from + RUN_LIMIT_MS) + 1;
  const changedAt = (file) => { try { const stat = statSync(file); return Math.max(stat.mtimeMs, stat.ctimeMs); } catch { return null; } };
  for (const file of Array.isArray(run.present) ? run.present : []) {
    const at = changedAt(file);
    if (at !== null) { if (during(at)) found.push({ path: file, at }); continue; }
    // Deleted. When, only its folder can say.
    let folder = path.dirname(file);
    while (!isFolder(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
    const gone = changedAt(folder);
    if (gone !== null && during(gone)) found.push({ path: file, at: gone });
  }
  for (const file of Array.isArray(run.missing) ? run.missing : []) {
    const at = changedAt(file);
    if (at !== null && during(at)) found.push({ path: file, at });
  }
  return found;
}

// The end of a log. A hook runs on every edit and command, and a long session's
// whole log is no use to it: what matters happened just now.
const TAIL_BYTES = 64 * 1024;
function readTail(file) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return parse(buffer.toString('utf8', 0, length));
  } finally { closeSync(fd); }
}

// A file named here may have been changed by another session's edit meanwhile.
const EDIT_LAG_MS = 5000;
const editedNear = (change, events) => events.some(event => event.t === 'edit' && event.path === change.path && Math.abs(Date.parse(event.at) - change.at) < EDIT_LAG_MS);

function otherTails(config, own) {
  const dir = sessionsDir(config);
  return readdirSync(dir).filter(name => name.endsWith('.jsonl') && path.join(dir, name) !== own)
    .flatMap(name => { try { return readTail(path.join(dir, name)); } catch { return []; } });
}

const context = (config) => {
  const top = checkoutTop(config);
  const state = realPath(stateDir(config.repoRoot));
  return { top, inside: file => file !== top && isPathInside(top, file) && !isPathInside(state, file) && !isPathInside(path.join(top, '.git'), file) };
};
const commandOf = payload => (payload?.tool_name === 'Bash' ? payload.tool_input?.command || payload.tool_input?.cmd : null);
const folderOf = payload => [payload.tool_input.workdir, payload.cwd].find(dir => typeof dir === 'string' && path.isAbsolute(dir)) ?? process.cwd();

/** Absolute paths of the files in this checkout a tool call opens, to read or to change. */
export function filesInCall(payload, config) {
  const { top, inside } = context(config);
  const command = commandOf(payload);
  if (typeof command === 'string') return namedFiles(command, [...new Set([folderOf(payload), top])], inside, { reads: true }).present;
  return editedFiles(payload?.tool_name === 'Read' ? { ...payload, tool_name: 'Edit' } : payload).filter(inside);
}

/** Files other sessions changed lately, with when, from the ends of their logs. Cheap enough for every call; who and whether is asked only on a match. */
export function recentEditsByOthers(config, sessionId) {
  const found = new Map();
  try {
    for (const event of otherTails(config, logFile(config, sessionId))) {
      if (event.t === 'edit') found.set(event.path, Math.max(found.get(event.path) ?? 0, Date.parse(event.at)));
    }
  } catch { /* no logs */ }
  return found;
}

/** This session's own notes about what it was told. */
export function ownNotes(config, sessionId) {
  try { return readTail(logFile(config, sessionId)).filter(event => event.t === 'told' || event.t === 'stop'); } catch { return []; }
}

/** Add one note to this session's log. False when it could not be written. */
export function noteInLog(config, note, { env = process.env } = {}) {
  try {
    const sessionId = availableSessionId(env);
    const file = logFile(config, sessionId);
    const at = new Date().toISOString();
    let known = [];
    try { known = readTail(file); } catch { /* nothing recorded yet */ }
    write(file, [{ at, ...note }], known, { at, sessionId, env });
    return true;
  } catch { return false; }
}

function write(file, events, known, { at, sessionId, env }) {
  const owner = sessionProcessOwner(env);
  const start = known.findLast(event => event.t === 'start');
  // A resumed session keeps its id and gets another process. A long log's
  // start is out of the tail's reach, and saying it again does no harm.
  const first = !start || !sameOwner(start.owner, owner) ? [{ t: 'start', at, sid: sessionId, host: hostSessionSource(env)?.host ?? null, owner }] : [];
  mkdirStateSync(path.dirname(file), { recursive: true });
  appendFileSync(file, [...first, ...events].map(event => `${JSON.stringify(event)}\n`).join(''));
}

/**
 * Record the files a tool call is about to change, and what the commands before
 * it changed. Called from a hook, so it throws nothing and does nothing where no
 * session is named.
 */
export function recordToolCall(payload, config, { env = process.env, now = new Date() } = {}) {
  try {
    const sessionId = availableSessionId(env);
    if (!sessionId || !config?.configFound) return;
    const { top, inside } = context(config);
    const file = logFile(config, sessionId);
    const at = now.toISOString();
    const agent = typeof payload?.agent_id === 'string' ? { agent: payload.agent_id } : {};
    let known = [];
    try { known = readTail(file); } catch { /* nothing recorded yet */ }
    const events = [];

    const done = finished(known);
    const settled = known.filter(event => event.t === 'run' && !done.has(event.run) && (event.agent ?? null) === (agent.agent ?? null)
      && now - Date.parse(event.at) > SETTLE_MS);
    let others = null;
    for (const run of settled) {
      for (const change of runChanges(run, now.getTime())) {
        others ??= otherTails(config, file);
        if (inside(change.path) && !editedNear(change, others)) events.push({ t: 'edit', at: new Date(change.at).toISOString(), path: change.path, shell: true, ...agent });
      }
      events.push({ t: 'done', at, run: run.run });
    }

    for (const edited of editedFiles(payload).filter(inside)) events.push({ t: 'edit', at, path: edited, ...agent });
    const command = commandOf(payload);
    if (typeof command === 'string') {
      const { present, missing } = namedFiles(command, [...new Set([folderOf(payload), top])], inside);
      if (present.length || missing.length) events.push({ t: 'run', at, run: randomUUID().slice(0, 8), present, missing, ...agent });
    }
    if (events.length) write(file, events, known, { at, sessionId, env });
  } catch { /* a log never stands in the way of a tool */ }
}

/** Every session's log: `{ file, sessionId, host, owner, startedAt, lastAt, edits: Map<absolute path, ms>, inferred: Set<absolute path> }`. */
export function readSessionLogs(config, { settle = true, now = Date.now() } = {}) {
  const dir = sessionsDir(config);
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.jsonl')); } catch { return []; }
  const logs = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let events;
    try { events = parse(readFileSync(file, 'utf8')); } catch { continue; }
    const start = events.findLast(event => event.t === 'start' && typeof event.sid === 'string');
    if (!start) continue;
    const edits = new Map();
    const inferred = new Set(); // last seen through a shell command
    const done = finished(events);
    for (const event of events) {
      if (event.t !== 'edit' || typeof event.path !== 'string') continue;
      edits.set(event.path, Math.max(edits.get(event.path) ?? 0, Date.parse(event.at)));
      if (event.shell) inferred.add(event.path); else inferred.delete(event.path);
    }
    logs.push({ file, sessionId: start.sid, host: start.host ?? null, owner: start.owner ?? null,
      startedAt: Date.parse(start.at), lastAt: events.reduce((last, event) => Math.max(last, Date.parse(event.at)), 0), edits, inferred, events,
      open: settle ? events.filter(event => event.t === 'run' && !done.has(event.run)) : [] });
  }
  // A command with no tool call after it: look now, without writing.
  for (const { log, change } of logs.flatMap(log => log.open.flatMap(run => runChanges(run, now).map(change => ({ log, change }))))) {
    if (logs.some(other => other !== log && editedNear(change, other.events))) continue;
    log.edits.set(change.path, Math.max(log.edits.get(change.path) ?? 0, change.at));
    log.inferred.add(change.path);
  }
  return logs;
}

export const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Remove one log, unless it was written to since it was read. */
export function removeOldLog(log, now = Date.now()) {
  try { if (now - statSync(log.file).mtimeMs > LOG_RETENTION_MS) rmSync(log.file, { force: true }); } catch { /* gone, or in use */ }
}
