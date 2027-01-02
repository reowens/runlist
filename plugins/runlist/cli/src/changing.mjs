import { appendFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { mkdirStateSync } from './state-directory.mjs';
import { stateDir } from './naming.mjs';
import { isPathInside } from './path-containment.mjs';
import { availableSessionId, ownershipLiveness, sessionProcessOwner } from './pickup.mjs';
import { logName, parse, sameOwner } from './session-log.mjs';
import { hostSessionSource } from './util.mjs';

// `runlist sessions changing <folder>`: a session says what it is about to
// change. A script or several agents can rewrite a folder without any command
// naming the files, and then the log has nobody to name.
//
// What a session says it will do is not a record of what it did. It warns
// others and suggests whose a file may be, and never makes one certainly theirs.
//
// Kept apart from the session's log: the hook reads only the end of that, and a
// busy session writes past it in minutes.

const HOLD_MS = 4 * 60 * 60 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;

const folderOf = config => path.join(stateDir(config.repoRoot), 'sessions', 'changing');
const fileOf = (config, sessionId) => path.join(folderOf(config), logName(sessionId));

function read(file, now) {
  let said = null;
  for (const event of parse(readFileSync(file, 'utf8'))) {
    if (event.t === 'done') {
      for (const folder of Array.isArray(event.paths) ? event.paths : []) said?.folders.delete(folder);
    } else if (event.t === 'changing' && typeof event.sid === 'string' && Array.isArray(event.paths) && Number.isFinite(event.until)) {
      const at = Date.parse(event.at);
      const owner = event.owner ?? null;
      // A resumed session has another process, and what the old one said ended with it.
      if (!said || !sameOwner(said.owner, owner)) said = { file, sessionId: event.sid, host: event.host ?? null, owner, folders: new Map() };
      for (const folder of event.paths.filter(item => typeof item === 'string')) {
        const before = said.folders.get(folder);
        said.folders.set(folder, { path: folder, since: before && before.until > at ? before.since : at, until: event.until });
      }
    }
  }
  return said && { ...said, folders: [...said.folders.values()].filter(folder => folder.until > now) };
}

/** What sessions said they are changing and has not lapsed: `[{ sessionId, host, owner, folders: [{ path, since, until }] }]`. Whether each still runs is for `isOpen`, which costs more. */
export function readChanging(config, { now = Date.now() } = {}) {
  let names = [];
  try { names = readdirSync(folderOf(config)).filter(name => name.endsWith('.jsonl')); } catch { return []; }
  return names.map((name) => { try { return read(path.join(folderOf(config), name), now); } catch { return null; } }).filter(said => said?.folders.length);
}

export const isOpen = said => ownershipLiveness({ sessionId: said.sessionId, sessionOwner: said.owner }) !== 'dead';
export const covers = (folder, file) => folder.path === file || isPathInside(folder.path, file);

/** Whether this session said it, also before Claude Code gave the same process a new session id. */
export const saidByMe = (said, sessionId, env = process.env) => said.sessionId === sessionId
  || (said.host === 'Claude Code' && Boolean(said.owner) && sameOwner(said.owner, sessionProcessOwner(env)));

function append(config, sessionId, event) {
  mkdirStateSync(folderOf(config), { recursive: true });
  appendFileSync(fileOf(config, sessionId), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
}

export function sayChanging(config, paths, { env = process.env, now = Date.now() } = {}) {
  const sessionId = availableSessionId(env);
  const until = now + HOLD_MS;
  append(config, sessionId, { t: 'changing', sid: sessionId, host: hostSessionSource(env)?.host ?? null, owner: sessionProcessOwner(env), paths, until });
  return until;
}

/** End these, in every file that is this session's. */
export function sayDone(config, paths, { env = process.env } = {}) {
  const sessionId = availableSessionId(env);
  for (const said of readChanging(config)) if (saidByMe(said, sessionId, env)) append(config, said.sessionId, { t: 'done', paths });
}

/** Folders this session, or this one of its subagents, was told about: `[{ at, by, paths }]`. Kept here for the same reason: its own log runs past the note. */
export function toldFolders(config, sessionId, agent = null) {
  try { return parse(readFileSync(fileOf(config, sessionId), 'utf8')).filter(event => event.t === 'told' && (event.agent ?? null) === agent && Array.isArray(event.paths)); } catch { return []; }
}

/** False when it could not be written. */
export function noteTold(config, sessionId, agent, by, paths) {
  try { append(config, sessionId, { t: 'told', by, paths, ...(agent ? { agent } : {}) }); return true; } catch { return false; }
}

/** Remove the files whose every word has long lapsed. */
export function pruneChanging(config, now = Date.now()) {
  try {
    for (const name of readdirSync(folderOf(config))) {
      const file = path.join(folderOf(config), name);
      if (name.endsWith('.jsonl') && now - statSync(file).mtimeMs > KEEP_MS) rmSync(file, { force: true });
    }
  } catch { /* none, or in use */ }
}
