// Finding and reading a workspace config (`.runlist/workspace.mjs`), and
// resolving `<member>:<path>` references to a document in another member.
// Kept free of command imports so config resolution and validation can use it.
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { STATE_DIR } from './naming.mjs';

export const WORKSPACE_FILE = 'workspace.mjs';
export const STORE_NAME = 'workspace';
const NAME = /^[A-Za-z0-9][\w.-]*$/;
// A member name is 2 characters or more, so `C:\…` is never read as one, and
// `name://` is a URL.
const MEMBER_REF = /^([A-Za-z0-9][\w.-]+):(?!\/\/)(.+)$/;

export function findWorkspaceFile(start, { home = process.env.HOME || os.homedir() } = {}) {
  const stop = home ? path.resolve(home) : null;
  for (let dir = path.resolve(start); ;) {
    const file = path.join(dir, STATE_DIR, WORKSPACE_FILE);
    if (existsSync(file)) return file;
    const parent = path.dirname(dir);
    if (dir === stop || parent === dir) return null;
    dir = parent;
  }
}

export function isDir(dir) {
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

// { dir, file, members: [{ name, dir }], maxLines }
export async function readWorkspaceFile(file) {
  const dir = path.dirname(path.dirname(file));
  let mod;
  try {
    mod = await import(`${pathToFileURL(file).href}?t=${statSync(file).mtimeMs}`);
  } catch (err) {
    throw new Error(`Failed to load workspace config: ${file}\n${err.message}`);
  }
  const listed = mod.members;
  if (!listed || typeof listed !== 'object' || Array.isArray(listed)) {
    throw new Error(`Workspace config ${file} must export members as { name: 'folder' }.`);
  }
  const members = [];
  for (const [name, folder] of Object.entries(listed)) {
    if (!NAME.test(name) || name === STORE_NAME) throw new Error(`Workspace member name "${name}" is not allowed (${file}).`);
    if (typeof folder !== 'string' || !folder) throw new Error(`Workspace member "${name}" needs a folder (${file}).`);
    members.push({ name, dir: path.resolve(dir, folder) });
  }
  return { file, dir, members, maxLines: mod.maxLines };
}

// The workspace a repository sits in, for resolving references to its
// siblings. A broken workspace config never breaks the repository's own
// commands: it is read as no workspace.
export async function workspaceForRepo(repoRoot) {
  const file = findWorkspaceFile(path.dirname(path.resolve(repoRoot)));
  if (!file) return null;
  try {
    const ws = await readWorkspaceFile(file);
    const self = ws.members.find(m => path.resolve(m.dir) === path.resolve(repoRoot))?.name ?? null;
    return { dir: ws.dir, file, self, members: new Map(ws.members.map(m => [m.name, m.dir])) };
  } catch {
    return null;
  }
}

// `<member>:<path>` names a file in a workspace member. Returns null for any
// other reference, so the caller resolves it as it always has.
export function resolveWorkspaceRef(ref, config) {
  const members = config?.workspace?.members;
  if (!members || typeof ref !== 'string') return null;
  const match = MEMBER_REF.exec(ref);
  if (!match || !members.has(match[1])) return null;
  const memberDir = members.get(match[1]);
  const rel = match[2].split('#')[0];
  const abs = path.resolve(memberDir, rel);
  const within = path.relative(memberDir, abs);
  if (within.startsWith('..') || path.isAbsolute(within)) return null;
  const present = isDir(memberDir);
  return { member: match[1], rel, abs, present, exists: present && existsSync(abs) };
}
