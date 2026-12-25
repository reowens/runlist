import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { findGitRoot } from './util.mjs';

// A linked worktree is another folder of the same project, so a handoffs-only
// project keeps its handoffs in the main checkout, where deleting a worktree
// cannot take them along. This finds that checkout from Git's own files and
// starts no process, because hooks ask too.
//
// In a linked worktree `.git` is a file naming the worktree's folder inside the
// repository. That folder holds `commondir`, which leads to the shared
// repository, and `gitdir`, which points back at the worktree. A submodule has
// no `commondir`: it is a project of its own.

/**
 * The main checkout of the linked worktree `start` is in:
 * `{ main, worktree, gitDir }`. Null in a main checkout, a submodule, outside
 * Git, and where the repository has no main checkout (a bare repository, a Git
 * folder kept elsewhere) or the worktree's own files do not agree.
 */
export function linkedWorktree(start, env = process.env) {
  const worktree = findGitRoot(start, env);
  if (!worktree) return null;
  const link = path.join(worktree, '.git');
  if (!isFile(link)) return null;
  const target = /^gitdir:[ \t]*(.+?)[ \t]*\r?$/m.exec(read(link) ?? '')?.[1];
  if (!target) return null;
  const gitDir = path.resolve(worktree, target);
  const shared = read(path.join(gitDir, 'commondir'))?.trim();
  const back = read(path.join(gitDir, 'gitdir'))?.trim();
  // A copied folder, or one moved without telling Git, still names the
  // repository; only the worktree the repository names back is that worktree.
  if (!shared || !back || !samePath(path.resolve(gitDir, back), link)) return null;
  const common = path.resolve(gitDir, shared);
  const main = path.dirname(common);
  if (path.basename(common) !== '.git' || !isDirectory(common) || hasNoCheckoutBeside(common)) return null;
  return { main, worktree, gitDir };
}

/** Whether `start` is in a linked worktree at all, with or without a main checkout beside it. */
export function inLinkedWorktree(start, env = process.env) {
  const worktree = findGitRoot(start, env);
  const target = worktree && isFile(path.join(worktree, '.git')) && /^gitdir:[ \t]*(.+?)[ \t]*\r?$/m.exec(read(path.join(worktree, '.git')) ?? '')?.[1];
  return Boolean(target) && isFile(path.join(path.resolve(worktree, target), 'commondir'));
}

/** Whether `folder` is in a linked worktree of the project `start` is in. */
export function sameProjectWorktree(folder, start, env = process.env) {
  const linked = linkedWorktree(folder, env);
  if (!linked) return false;
  const here = linkedWorktree(start, env)?.main ?? findGitRoot(start, env);
  return Boolean(here) && samePath(here, linked.main);
}

// `core.bare` and `core.worktree` say that the folder around `.git` is not the
// checkout. With `extensions.worktreeConfig` they sit in config.worktree.
function hasNoCheckoutBeside(common) {
  return ['config', 'config.worktree'].some(name => {
    let section = '';
    for (const line of (read(path.join(common, name)) ?? '').split(/\r?\n/)) {
      const heading = /^\s*\[\s*([^\]\s"]+)[^\]]*\]/.exec(line);
      if (heading) section = heading[1].toLowerCase();
      const setting = line.replace(/^\s*\[[^\]]*\]/, '');
      if (section !== 'core') continue;
      if (/^\s*worktree\s*=/i.test(setting)) return true;
      if (/^\s*bare\s*(?:=\s*"?(?:true|yes|on|1)"?\s*)?(?:[#;].*)?$/i.test(setting)) return true;
    }
    return false;
  });
}

function read(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

function isFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

function isDirectory(file) {
  try { return statSync(file).isDirectory(); } catch { return false; }
}

// The native call also expands a Windows short name.
function samePath(a, b) {
  try { return realpathSync.native(a) === realpathSync.native(b); } catch { return false; }
}
