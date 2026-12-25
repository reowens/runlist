import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createFileExclusive } from './atomic-mutation.mjs';
import { locateConfig, resolveConfig } from './config.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { inLinkedWorktree, linkedWorktree } from './main-checkout.mjs';
import { STATE_DIR } from './naming.mjs';
import { mkdirStateSync } from './state-directory.mjs';
import { asString, die } from './util.mjs';

// Handoffs across worktrees. In a handoffs-only project every linked worktree
// is the same project as its main checkout: handoffs, locks and local state
// are the main checkout's, so deleting a worktree takes none of them along.
// Each worktree keeps its own waiting handoff there, told apart by the id and
// branch in its frontmatter; one without an id belongs to the main checkout.
//
// `config.checkout` is set on a config shared this way, and only then:
// `{ main, worktree, gitDir, id, branch }`. `id` is null until the worktree's
// first save. It lives in the folder Git keeps for the worktree
// (`.git/worktrees/<name>`), which `git clean` leaves alone and which goes with
// the worktree: a new worktree at the same path is another one.

const ID_FILE = 'runlist-id';

const samePath = (a, b) => {
  try { return realpathSync.native(a) === realpathSync.native(b); } catch { return path.resolve(a) === path.resolve(b); }
};
const read = file => { try { return readFileSync(file, 'utf8'); } catch { return null; } };

// Committed handoffs travel with their branch, and plans belong to one, so
// those projects keep handoffs in each checkout.
const shares = config => config.configFound && config.mode === 'handoffs' && config.promptTracking !== 'tracked';

/**
 * The config a command in `cwd` uses: `config` itself, except in a linked
 * worktree of a handoffs-only project. There the main checkout's config
 * applies when it has one, and otherwise the worktree's settings, both rooted
 * at the main checkout. A planning or tracked config on either side, or a
 * config that is not at the top of its checkout, changes nothing.
 */
export async function shareHandoffs(config, cwd) {
  const linked = linkedWorktree(cwd);
  if (!linked || (config.configFound && !shares(config))) return config;
  // `.claude/worktrees/` is inside the main checkout, whose config the lookup
  // reaches when the worktree has none.
  if (config.configFound && samePath(config.configDir, linked.main)) return withCheckout(config, linked);
  if (config.configFound && !samePath(config.configDir, linked.worktree)) return config;
  if (locateConfig(linked.main).configPath) {
    const main = await resolveConfig(linked.main);
    return shares(main) && samePath(main.configDir, linked.main) ? withCheckout(main, linked) : config;
  }
  if (!config.configFound) return config;
  return withCheckout(await resolveConfig(cwd, config.configPath, { anchor: linked.main }), linked);
}

/**
 * A handoff saved in a worktree that shares with no main checkout (a bare
 * repository, a Git folder kept elsewhere, a main checkout that uses plans)
 * goes with that worktree: the line that says so, or null.
 */
export function keptInWorktreeLine(config, cwd) {
  if (config.checkout || !shares(config) || !inLinkedWorktree(cwd)) return null;
  return 'Kept in this worktree: deleting the worktree deletes it. Pick it up or copy it elsewhere first.';
}

/** The worktree a first save with no config anywhere shares from, or null. */
export function firstSaveWorktree(cwd) {
  const linked = linkedWorktree(cwd);
  return linked && !locateConfig(cwd).configPath && !locateConfig(linked.main).configPath ? linked : null;
}

export function withCheckout(config, linked) {
  if (linked) config.checkout = { main: linked.main, worktree: linked.worktree, gitDir: linked.gitDir, id: readId(linked.gitDir), branch: currentBranch(linked.gitDir) };
  return config;
}

function readId(gitDir) {
  const id = read(path.join(gitDir, ID_FILE))?.trim();
  return /^w[0-9a-f]{12}$/.test(id ?? '') ? id : null;
}

function currentBranch(gitDir) {
  return /^ref: refs\/heads\/(.+?)\s*$/.exec(read(path.join(gitDir, 'HEAD')) ?? '')?.[1] ?? null;
}

/** This worktree's id, made on its first save. */
function ensureId(checkout) {
  if (checkout.id) return checkout.id;
  const file = path.join(checkout.gitDir, ID_FILE);
  // The letter keeps an id of digits from being read as a number.
  const id = `w${randomBytes(6).toString('hex')}`;
  try { writeFileSync(file, `${id}\n`, { flag: 'wx' }); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    // Another save in this worktree made one, or what is there is not an id.
    if (!readId(checkout.gitDir)) writeFileSync(file, `${id}\n`);
  }
  checkout.id = readId(checkout.gitDir) ?? id;
  return checkout.id;
}

/** The frontmatter that marks a prompt saved here, or null in a main checkout. */
export function originFields(config) {
  if (!config.checkout) return null;
  return { worktree: ensureId(config.checkout), ...(config.checkout.branch ? { branch: config.checkout.branch } : {}) };
}

/** Where a prompt was saved, from its text: `{ id, branch }`, id null for the main checkout. */
export function promptOrigin(source) {
  const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '');
  const id = asString(fm.worktree) || null;
  return { id, branch: id ? asString(fm.branch) || null : null };
}

/** Whether a prompt from `origin` is this checkout's own. */
export function savedHere(origin, config) {
  return config.checkout ? Boolean(origin.id) && origin.id === config.checkout.id : !origin.id;
}

export function originLabel(origin, config) {
  if (!origin.id) return 'main folder';
  const gone = worktreeFolder(config.checkout?.main ?? config.repoRoot, origin.id) ? '' : ', worktree deleted';
  return `${origin.branch ? `branch ${origin.branch}` : 'a worktree without a branch'}${gone}`;
}

/** For JSON output: where a prompt was saved, and whether that is this checkout. */
export function originDetails(source, config) {
  const origin = promptOrigin(source);
  return { worktree: origin.id, branch: origin.branch, folder: origin.id ? worktreeFolder(config.checkout?.main ?? config.repoRoot, origin.id) : config.checkout?.main ?? config.repoRoot, own: savedHere(origin, config) };
}

/**
 * Where the work of a handoff saved in another checkout is, for the session
 * about to continue it; null for this checkout's own. Uncommitted work is only
 * ever in the worktree, so a deleted one says that it is gone.
 */
export function whereWorkIs(origin, config) {
  if (savedHere(origin, config)) return null;
  const main = config.checkout?.main ?? config.repoRoot;
  const ask = 'Tell the user, and ask whether to continue there or here.';
  if (!origin.id) return `This work is in the project's main folder, ${main}. ${ask}`;
  const folder = worktreeFolder(main, origin.id);
  const on = origin.branch ? `on branch ${origin.branch}` : 'in a worktree without a branch';
  if (folder) return `This work is ${on}, in ${folder}. ${ask}`;
  if (!origin.branch) return `This work was ${on}, which is no longer here. Anything that was not committed there is gone.`;
  return hasBranch(main, origin.branch)
    ? `This work was ${on}. Its worktree is no longer here; the branch is. Anything that was not committed there is gone.`
    : `This work was ${on}. Its worktree and branch are no longer here. Anything that was not merged or pushed is gone.`;
}

// Git's own list of worktrees, checked against the id each one keeps, so a
// moved worktree is found and a new one at an old path is not mistaken for it.
function worktreeFolder(main, id) {
  const list = path.join(main, '.git', 'worktrees');
  let names = [];
  try { names = readdirSync(list); } catch { return null; }
  for (const name of names) {
    const link = read(path.join(list, name, 'gitdir'))?.trim();
    const folder = link && path.dirname(path.resolve(list, name, link));
    if (folder && readId(path.join(list, name)) === id && existsSync(folder)) return folder;
  }
  return null;
}

function hasBranch(main, branch) {
  return spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: main, stdio: 'ignore' }).status === 0;
}

/**
 * A sandboxed session can write in its worktree but not in the main checkout.
 * Saving in the worktree instead would put the handoff where it gets deleted,
 * so the command stops before anything changes.
 */
export function assertMainWritable(main) {
  const state = path.join(main, STATE_DIR);
  const probe = path.join(state, `.write-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    mkdirStateSync(state, { recursive: true });
    closeSync(openSync(probe, 'wx'));
    unlinkSync(probe);
  } catch (err) {
    die(`Nothing changed: handoffs from this worktree are kept in the project's main folder, ${main}, and this command cannot write there (${err.code ?? err.message}).\nIf this session runs in a sandbox, request approval to run this same command outside the sandbox, telling the user why; do not save the handoff anywhere else.`);
  }
}

/**
 * Prompts an older runlist saved inside this worktree. A committed one belongs
 * to the branch and stays.
 */
export function promptsLeftInWorktree(config, promptFolder) {
  if (!config.checkout) return [];
  const folder = path.join(config.checkout.worktree, path.relative(config.checkout.main, promptFolder));
  let names = [];
  try { names = readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => entry.name); } catch { return []; }
  const found = names.map(name => ({ name, file: path.join(folder, name), source: read(path.join(folder, name)) ?? '' })).filter(({ source }) => {
    const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '');
    return asString(fm.type) === 'prompt' && asString(fm.status) !== 'archived';
  });
  if (!found.length) return found;
  const tracked = spawnSync('git', ['ls-files', '-z', '--', ...found.map(item => item.file)], { cwd: config.checkout.worktree, encoding: 'utf8' });
  // Without an answer from Git, none is known to be safe to move.
  if (tracked.status !== 0) return [];
  const committed = new Set((tracked.stdout ?? '').split('\0').filter(Boolean).map(name => path.basename(name)));
  return found.filter(item => !committed.has(item.name));
}

/** For `runlist doctor`: those prompts, with their paths. */
export function leftInWorktreeReport(config, promptFolder) {
  const left = promptsLeftInWorktree(config, promptFolder);
  if (!left.length) return '';
  return `Saved in this worktree by an older runlist, and lost with it; the next save or pickup here moves ${left.length === 1 ? 'it' : 'them'} to ${config.checkout.main}:\n${left.map(item => `  ${item.file}`).join('\n')}\n`;
}

/** Move those to the main checkout, marked as this worktree's. Returns `{ name, source, target }` for each. */
export function moveLeftPrompts(config, promptFolder, stamp) {
  const left = promptsLeftInWorktree(config, promptFolder);
  if (!left.length) return [];
  mkdirSync(promptFolder, { recursive: true });
  const moved = left.map(({ name, file, source }) => {
    const stem = path.basename(name, '.md');
    let target = path.join(promptFolder, name);
    for (let n = 2; existsSync(target); n++) target = path.join(promptFolder, `${stem}-${n}.md`);
    createFileExclusive(target, stamp(source), { repoRoot: config.checkout.main });
    // Written there first; removed here only if nothing changed it meanwhile.
    if (read(file) === source) unlinkSync(file);
    return { name: path.basename(target, '.md'), source: file, target };
  });
  const folder = path.dirname(left[0].file);
  for (const directory of [folder, path.dirname(folder)]) try { rmdirSync(directory); } catch { break; }
  return moved;
}
