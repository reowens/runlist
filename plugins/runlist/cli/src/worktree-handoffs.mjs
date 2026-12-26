import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { spawnGit } from './git-process.mjs';
import { createFileExclusive, withPathLocks } from './atomic-mutation.mjs';
import { locateConfig, resolveConfig } from './config.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { inLinkedWorktree, linkedWorktree } from './main-checkout.mjs';
import { isWaitingHandoff } from './handoffs-scope.mjs';
import { CONFIG_FILENAMES, LEGACY_PROMPT_DIR, PROMPT_DIR, STATE_DIR } from './naming.mjs';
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
const ID = /^w[0-9a-f]{12}$/;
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

/**
 * The worktree a first save with no config anywhere shares from, or null. A
 * handoffs-only config in the main checkout turns planning off there and in
 * every worktree without its own, so where anyone has plans the save sets up
 * its own worktree only.
 */
export function firstSaveWorktree(cwd) {
  const linked = linkedWorktree(cwd);
  if (!linked || locateConfig(cwd).configPath || locateConfig(linked.main).configPath) return null;
  return [linked.main, linked.worktree, ...worktreeFolders(linked.main)].some(holdsPlans) ? null : linked;
}

// With no config a plan is one anywhere, ignored files included. Git finds the
// candidates, since reading every document of every worktree would be slow.
function holdsPlans(top) {
  const isPlan = file => asString(parseSimpleFrontmatter(extractFrontmatter(read(file) ?? '').frontmatter ?? '').type) === 'plan';
  const usual = ['plans', 'docs/plans'].map(name => path.join(top, ...name.split('/')));
  if (usual.some(folder => promptFiles(folder, null).some(file => isPlan(path.join(folder, file))))) return true;
  const found = spawnGit(['grep', '--no-color', '--untracked', '--no-exclude-standard', '-lzE', '^type:.*plan', '--', ':(glob)**/*.md', ':(exclude,glob)**/node_modules/**'], { cwd: top, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // 1 is nothing found. Without an answer, leave the main checkout alone.
  if (found.status !== 0 && found.status !== 1) return true;
  return (found.stdout ?? '').split('\0').filter(Boolean).some(file => isPlan(path.join(top, file)));
}

export function withCheckout(config, linked) {
  if (linked) config.checkout = { main: linked.main, worktree: linked.worktree, gitDir: linked.gitDir, id: readId(linked.gitDir), branch: currentBranch(linked.gitDir) };
  return config;
}

function readId(gitDir) {
  const id = read(path.join(gitDir, ID_FILE))?.trim();
  return ID.test(id ?? '') ? id : null;
}

function currentBranch(gitDir) {
  const branch = /^ref: refs\/heads\/(.+?)\s*$/.exec(read(path.join(gitDir, 'HEAD')) ?? '')?.[1] ?? null;
  // A repository with the reftable format keeps a placeholder there.
  if (branch !== '.invalid') return branch;
  return spawnGit(['--git-dir', gitDir, 'symbolic-ref', '--short', '-q', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null;
}

/** This worktree's id, made on its first save. */
function ensureId(checkout) {
  if (checkout.id) return checkout.id;
  const file = path.join(checkout.gitDir, ID_FILE);
  // The letter keeps an id of digits from being read as a number.
  const id = `w${randomBytes(6).toString('hex')}`;
  const temp = `${file}.${process.pid}-${id}.tmp`;
  writeFileSync(temp, `${id}\n`);
  try {
    // Whole or not at all: of two saves at once, both read the one that won.
    try { linkSync(temp, file); }
    catch (err) {
      if (err.code !== 'EEXIST') writeFileSync(file, `${id}\n`, { flag: 'wx' });
      else if (!readId(checkout.gitDir)) writeFileSync(file, `${id}\n`);
    }
  } finally { unlinkSync(temp); }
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
  // A project may have a `worktree:` field of its own.
  const id = ID.test(asString(fm.worktree) ?? '') ? asString(fm.worktree) : null;
  return { id, branch: id ? asString(fm.branch) || null : null };
}

/** Whether a prompt from `origin` is this checkout's own. */
export function savedHere(origin, config) {
  // Committed on this branch, wherever it was first saved.
  if (config.onOwnBranch) return true;
  return config.checkout ? Boolean(origin.id) && origin.id === config.checkout.id : !origin.id;
}

export function originLabel(origin, config) {
  if (!origin.id) return 'main folder';
  const gone = worktreeFolder(config.checkout?.main ?? config.repoRoot, origin.id) ? '' : ', worktree deleted';
  return `${origin.branch ? `branch ${origin.branch}` : 'a worktree without a branch'}${gone}`;
}

/**
 * In the main folder, the newest handoff saved in a worktree when it is newer
 * than the folder's own: work often moves to a worktree and comes back here, so
 * the user says which is meant. Null when this checkout's own is the one to
 * take, which it always is in a worktree. `items` carry `origin` and `savedAt`.
 */
export function newerElsewhere(items, config) {
  if (config.checkout || config.onOwnBranch) return null;
  const newest = list => list.reduce((best, item) => (!best || savedAfter(item.savedAt, best.savedAt) ? item : best), null);
  const own = newest(items.filter(item => savedHere(item.origin, config)));
  const other = newest(items.filter(item => item.savedAt && !savedHere(item.origin, config)));
  if (!own || !other) return null;
  // A date without a time cannot say which of two on one day came first.
  const sameDay = [own, other].some(item => String(item.savedAt ?? '').length <= 10) && String(own.savedAt ?? '').slice(0, 10) === other.savedAt.slice(0, 10);
  return sameDay || savedAfter(other.savedAt, own.savedAt) ? other : null;
}

const savedAfter = (a, b) => (Date.parse(a ?? '') || 0) > (Date.parse(b ?? '') || 0);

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
  const now = folder && currentBranch(worktreeGitDir(main, origin.id));
  if (folder && now !== origin.branch) return `This work was saved ${on}, in ${folder}, which is now ${now ? `on branch ${now}` : 'on no branch'}. ${ask}`;
  if (folder) return `This work is ${on}, in ${folder}. ${ask}`;
  if (!origin.branch) return `This work was ${on}, which is no longer here. Anything that was not committed there is gone.`;
  return hasBranch(main, origin.branch)
    ? `This work was ${on}. Its worktree is no longer here; the branch is. Anything that was not committed there is gone.`
    : `This work was ${on}. Its worktree is no longer here, and no branch has that name now. Anything that was not merged or pushed may be gone.`;
}

// Git's own list of worktrees, checked against the id each one keeps, so a
// moved worktree is found and a new one at an old path is not mistaken for it.
function worktreeGitDir(main, id) {
  const list = path.join(main, '.git', 'worktrees');
  let names = [];
  try { names = readdirSync(list); } catch { return null; }
  const name = names.find(entry => readId(path.join(list, entry)) === id);
  return name ? path.join(list, name) : null;
}

function worktreeFolders(main) {
  const list = path.join(main, '.git', 'worktrees');
  try { return readdirSync(list).map(name => folderOf(path.join(list, name))).filter(Boolean); } catch { return []; }
}

const worktreeFolder = (main, id) => folderOf(worktreeGitDir(main, id));

function folderOf(gitDir) {
  const link = gitDir && read(path.join(gitDir, 'gitdir'))?.trim();
  const file = link && path.resolve(gitDir, link);
  // Another folder made where a deleted worktree was does not point back.
  const target = file && /^gitdir:[ \t]*(.+?)[ \t]*\r?$/m.exec(read(file) ?? '')?.[1];
  return target && samePath(path.resolve(path.dirname(file), target), gitDir) ? path.dirname(file) : null;
}

function hasBranch(main, branch) {
  return spawnGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: main, stdio: 'ignore' }).status === 0;
}

/**
 * A sandboxed session can write in its worktree but not in the main checkout.
 * Saving in the worktree instead would put the handoff where it gets deleted,
 * so the command stops before anything changes.
 */
export function assertMainWritable({ main, gitDir }) {
  const state = path.join(main, STATE_DIR);
  try {
    mkdirStateSync(state, { recursive: true });
    // The folder Git keeps for the worktree is in the main checkout too, and holds its id.
    for (const folder of [state, gitDir]) {
      const probe = path.join(folder, `.runlist-write-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
      closeSync(openSync(probe, 'wx'));
      unlinkSync(probe);
    }
  } catch (err) {
    die(`Nothing changed: handoffs from this worktree are kept in the project's main folder, ${main}, and this command cannot write there (${err.code ?? err.message}).\nIf this session runs in a sandbox, request approval to run this same command outside the sandbox, telling the user why; do not save the handoff anywhere else.`);
  }
}

// Every prompt file under `folder`, except the archive's. Links are not
// followed: what they lead to is somebody else's.
function promptFiles(folder, archiveDir, prefix = '') {
  let entries = [];
  try { entries = readdirSync(path.join(folder, prefix), { withFileTypes: true }); } catch { return []; }
  return entries.flatMap(entry => {
    const name = path.join(prefix, entry.name);
    if (entry.isDirectory()) return entry.name === archiveDir ? [] : promptFiles(folder, archiveDir, name);
    return entry.isFile() && entry.name.endsWith('.md') ? [name] : [];
  });
}

// The same prompt in two places: a copy, or one that came with a branch.
function promptKey(source) {
  const { frontmatter, body } = extractFrontmatter(source);
  const created = asString(parseSimpleFrontmatter(frontmatter ?? '').created) ?? '';
  // Its history is not the handoff: archiving one adds a dated line to it.
  const text = body.replace(/\r\n/g, '\n').replace(/^## Version History[ \t]*$[\s\S]*?(?=^## |(?![\s\S]))/m,
    section => section.replace(/^## .*$/m, '').replace(/^- \*\*\d{4}-\d\d-\d\d[^*\n]*\*\* .*$/gm, ''));
  return `${created}\0${text.replace(/\s+/g, ' ').trim()}`;
}

/**
 * The prompts inside this worktree's own folders, which the shared folder does
 * not hold: `left`, saved here by an older runlist, and `committed`, pending
 * on this branch. One the main checkout has too, waiting or archived, is a
 * copy and is neither.
 */
function promptsInWorktree(config, promptFolder) {
  const nothing = { left: [], committed: [] };
  if (!config.checkout) return nothing;
  const { main, worktree } = config.checkout;
  const folders = [path.join(worktree, path.relative(main, promptFolder))];
  // Where a runlist older than docs/prompts/ saved, with no config here.
  if (!CONFIG_FILENAMES.some(name => existsSync(path.join(worktree, name)))) folders.push(path.join(worktree, LEGACY_PROMPT_DIR));
  const found = folders.filter(folder => existsSync(folder) && !samePath(folder, promptFolder)).flatMap(folder => promptFiles(folder, config.archiveDir).map(name => {
    const file = path.join(folder, name);
    const source = read(file) ?? '';
    const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '');
    return { name, file, source, type: asString(fm.type), status: asString(fm.status) };
  })).filter(item => item.type === 'prompt' && item.status !== 'archived');
  if (!found.length) return nothing;
  const shared = new Set([promptFolder, path.join(promptFolder, config.archiveDir)].flatMap(folder => promptFiles(folder, config.archiveDir).map(name => promptKey(read(path.join(folder, name)) ?? ''))));
  const own = found.filter(item => !shared.has(promptKey(item.source)));
  if (!own.length) return nothing;
  const listed = spawnGit(['ls-files', '-z', '--full-name', '--', ...own.map(item => item.file)], { cwd: worktree, encoding: 'utf8' });
  // Without an answer from Git, none is known to be safe to move.
  if (listed.status !== 0) return nothing;
  const known = new Set(listed.stdout.split('\0').filter(Boolean));
  const isTracked = item => known.has(path.relative(worktree, item.file).split(path.sep).join('/'));
  return { left: own.filter(item => !isTracked(item)), committed: own.filter(item => isTracked(item) && item.status === 'pending') };
}

/** Pending prompts committed on this worktree's branch. */
export const promptsOnBranch = (config, promptFolder) => promptsInWorktree(config, promptFolder).committed;

/** Prompts an older runlist saved inside this worktree. A committed one belongs to the branch and stays. */
export const promptsLeftInWorktree = (config, promptFolder) => promptsInWorktree(config, promptFolder).left;

const stemOf = item => path.basename(item.name, '.md');

/**
 * What else waits for this worktree outside the folder the config reads, as
 * plain sentences: saved here by an older runlist, committed on this branch,
 * or saved from here before the project stopped sharing handoffs.
 */
export function otherSavedLines(config, promptFolder, cwd) {
  const { left, committed } = promptsInWorktree(config, promptFolder);
  const lines = [];
  const one = items => items.length === 1;
  if (left.length) lines.push(`Saved in this worktree by an older runlist: ${left.map(stemOf).join(', ')}. \`runlist use <name>\` moves ${one(left) ? 'it' : 'them'} to the project's main folder and loads the one named.`);
  if (committed.length) lines.push(`Committed on this branch: ${committed.map(stemOf).join(', ')}. \`runlist use <name>\` loads ${one(committed) ? 'it' : 'one'}.`);
  const linked = config.checkout ? null : linkedWorktree(cwd);
  const id = linked && readId(linked.gitDir);
  // With no config here or there, the one that applies is in another worktree:
  // its handoffs are in the main checkout, and nobody else says so.
  const anyones = linked && !config.configFound && !locateConfig(linked.main).configPath;
  if (id || anyones) {
    const folder = path.join(linked.main, ...PROMPT_DIR.split('/'));
    const mine = promptFiles(folder, config.archiveDir).filter(name => {
      const source = read(path.join(folder, name)) ?? '';
      const from = promptOrigin(source).id;
      return from && (anyones || from === id) && asString(parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '').status) === 'pending';
    }).map(name => path.basename(name, '.md'));
    if (mine.length) lines.push(`${anyones ? 'Saved from a worktree of this project' : 'Saved from this worktree while the project shared its handoffs'}, and kept in its main folder: ${mine.join(', ')}. To load ${one(mine) ? 'it' : 'one'}, run \`runlist use <name>\` in ${linked.main}.`);
  }
  return lines;
}

/** Whether `arg`, typed in a worktree, is the path of `file` there, with or without `.md`. */
export function namesPath(arg, file, worktree) {
  return [process.cwd(), worktree].some(base => [arg, `${arg}.md`].some(name => path.resolve(base, name) === file));
}

// The files a path typed in a worktree can mean in its own prompt folder.
function ownPaths(config, promptFolder, arg) {
  const { main, worktree } = config.checkout;
  const folder = path.join(worktree, path.relative(main, promptFolder));
  const files = [process.cwd(), worktree].flatMap(base => [arg, `${arg}.md`].map(name => path.resolve(base, name)));
  return files.map(file => ({ file, name: path.relative(folder, file) }))
    .filter(({ file, name }) => file.endsWith('.md') && !name.startsWith('..') && !path.isAbsolute(name))
    .map(item => ({ ...item, shared: path.join(promptFolder, item.name) }));
}

const byStem = (items, arg) => {
  const stem = path.basename(arg, '.md');
  return items.find(item => stemOf(item) === stem) ?? items.find(item => stemOf(item) === `resume-${stem}`);
};

/** Of a worktree's own `items` and the shared folder's, the ones `arg` names: an exact name goes before `resume-<name>`. `moved` files have only just come to the shared folder. */
export function namedHere(items, promptFolder, archiveDir, arg, moved = new Set()) {
  const own = byStem(items, arg);
  const shared = byStem(promptFiles(promptFolder, archiveDir).filter(name => !moved.has(path.join(promptFolder, name))).map(name => ({ name })), arg);
  const exact = item => stemOf(item) === path.basename(arg, '.md');
  if (own && shared && exact(own) !== exact(shared)) return exact(own) ? { own } : { shared };
  return { own, shared };
}

/**
 * runlist prints a shared handoff as `docs/prompts/<name>.md`, which in a
 * worktree can also be the path of another file. Neither reading is safe, so a
 * name or relative path that fits two different ones stops the command before
 * anything changes; the full path says which.
 */
export function assertOneMeaning(config, promptFolder, argv, files) {
  for (const arg of files.map(at => argv[at]).filter(entry => !path.isAbsolute(entry))) {
    let own = ownPaths(config, promptFolder, arg).find(item => existsSync(item.file));
    if (!own && path.basename(arg) === arg) {
      const { left, committed } = promptsInWorktree(config, promptFolder);
      const named = namedHere([...committed, ...left], promptFolder, config.archiveDir, arg);
      own = named.own && { file: named.own.file, shared: named.shared && path.join(promptFolder, named.shared.name) };
    }
    if (!own?.shared || !existsSync(own.shared) || samePath(own.file, own.shared)) continue;
    const theirs = read(own.shared) ?? '';
    if (promptKey(read(own.file) ?? '') === promptKey(theirs)) continue;
    const origin = promptOrigin(theirs);
    die(`Nothing changed: ${arg} fits two files. Name the one you mean by its full path:\n  ${own.file}  (this worktree's own)\n  ${own.shared}  (shared handoff, ${savedHere(origin, config) ? 'saved from this worktree' : originLabel(origin, config)})`);
  }
}

// The prompt at a path typed in a worktree, or null when the path means the
// shared one: nothing is there, or, for a relative path, the same handoff is. One this branch has
// just archived, renamed or removed is refused when the main checkout has a
// different handoff of that name.
function promptAtPath(config, promptFolder, arg, waitingHere) {
  const { worktree } = config.checkout;
  const waiting = waitingHere.find(item => namesPath(arg, item.file, worktree));
  if (waiting) return waiting;
  const paths = ownPaths(config, promptFolder, arg);
  const own = paths.find(item => existsSync(item.file));
  if (own) {
    if (samePath(own.file, own.shared)) return null;
    const source = read(own.file) ?? '';
    if (asString(parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '').type) !== 'prompt') return null;
    return !path.isAbsolute(arg) && existsSync(own.shared) && promptKey(read(own.shared) ?? '') === promptKey(source) ? null : { ...own, source };
  }
  for (const { file, shared } of path.isAbsolute(arg) ? [] : paths) {
    const inGit = path.relative(worktree, file).split(path.sep).join('/');
    const committed = existsSync(shared) && spawnGit(['show', `HEAD:${inGit}`], { cwd: worktree, encoding: 'utf8' });
    if (!committed || committed.status !== 0 || promptKey(committed.stdout) === promptKey(read(shared) ?? '')) continue;
    const origin = promptOrigin(read(shared) ?? '');
    if (!savedHere(origin, config)) die(`File not found: ${arg}. This branch's own handoff of that name is no longer there.\nThe one in the project's main folder is another handoff (${originLabel(origin, config)}). To use that one, name it by its full path:\n  ${shared}`);
  }
  return null;
}

/**
 * A command that names, or with no name should take, a prompt committed on
 * this branch works on the branch's own copy: `{ config, args, file }`, or
 * null. `files` are the places in `argv` that name files, and `picks` is a verb
 * that takes the next one by itself.
 * `changes` is a command that writes: one committed in the root prompts/ an
 * older runlist used, where nothing is written any more, moves first. With
 * `dryRun` nothing moves, and `moves` says what would.
 */
export async function committedPromptCommand(config, promptFolder, argv, { files, picks = false, changes = false, dryRun = false }) {
  // One an older runlist left has moved by now, unless the command changes nothing.
  const { left, committed } = promptsInWorktree(config, promptFolder);
  const args = [...argv];
  let file = null;
  const others = [];
  for (const at of files) {
    const arg = argv[at];
    const byName = path.basename(arg) === arg;
    let item = byName && !existsSync(path.resolve(arg)) ? null : promptAtPath(config, promptFolder, arg, [...left, ...committed]);
    if (!item && byName) item = namedHere([...committed, ...left], promptFolder, config.archiveDir, arg).own;
    if (item) args[at] = file = item.file;
    else others.push(arg);
  }
  if (file && others.length) die(`${path.basename(file, '.md')} is this worktree's own, and ${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} not. Name them in separate commands.`);
  if (!files.length && picks) {
    const own = promptFiles(promptFolder, config.archiveDir).some(name => {
      const source = read(path.join(promptFolder, name)) ?? '';
      return isWaitingHandoff(path.basename(name), source) && savedHere(promptOrigin(source), config);
    });
    const waiting = committed.filter(entry => isWaitingHandoff(path.basename(entry.name), entry.source));
    if (own || !waiting.length) return null;
    if (waiting.length > 1) die(`Nothing resumed: ${waiting.length} handoffs are committed on this branch:\n${waiting.map(entry => `  ${stemOf(entry)}`).join('\n')}\nAsk the user which one to resume, then run \`runlist use <name>\`.`);
    file = waiting[0].file;
  }
  if (!file) return null;
  const { worktree } = config.checkout;
  // One committed in the root prompts/ is read there.
  const legacy = path.join(worktree, LEGACY_PROMPT_DIR);
  const inLegacy = file.startsWith(legacy + path.sep) && !samePath(legacy, path.join(worktree, path.relative(config.checkout.main, promptFolder)));
  const wanted = new Set([...args, file]);
  const toMove = items => items.filter(item => wanted.has(item.file) && item.file.startsWith(legacy + path.sep));
  if (inLegacy && changes && !dryRun) {
    const moved = new Map((await bringPrompts(config, () => toMove(promptsInWorktree(config, promptFolder).committed))).map(item => [item.source, item.target]));
    return moved.has(file) ? { config, args: args.map(arg => moved.get(arg) ?? arg), file: moved.get(file) } : null;
  }
  const branch = inLegacy
    ? await resolveConfig(process.cwd(), path.join(worktree, CONFIG_FILENAMES[0]), { anchor: worktree, exports: { mode: 'handoffs', root: LEGACY_PROMPT_DIR, promptTracking: 'untracked' } })
    : await resolveConfig(process.cwd(), config.configPath && existsSync(config.configPath) ? config.configPath : undefined, { anchor: worktree });
  branch.onOwnBranch = true;
  // Everything an older runlist left here moves before the one that is named.
  return { config: branch, args, file, moves: inLegacy && changes ? plannedMoves([...left, ...toMove(committed)], promptFolder) : [] };
}

// Where a prompt named `name` can go in the shared folder without replacing another.
function freeTarget(promptFolder, name, taken = new Set()) {
  const wanted = path.join(promptFolder, name);
  let target = wanted;
  for (let n = 2; existsSync(target) || taken.has(target); n++) target = `${wanted.slice(0, -'.md'.length)}-${n}.md`;
  return target;
}

function plannedMoves(items, promptFolder) {
  const taken = new Set();
  return items.map(({ name, file }) => {
    const target = freeTarget(promptFolder, name, taken);
    taken.add(target);
    return { source: file, target };
  });
}

/** Move the prompts `list` names to the main checkout, marked as this worktree's. Returns `{ name, source, target }` for each. */
function movePrompts(config, promptFolder, stamp, list) {
  if (!list().length) return [];
  // Listed again under the lock: another command here may have moved them.
  return withPathLocks([path.join(config.repoRoot, STATE_DIR, 'left-prompts')], { repoRoot: config.repoRoot }, () => {
    const folders = new Set();
    const moved = list().map(({ name, file, source }) => {
      const target = freeTarget(promptFolder, name);
      mkdirSync(path.dirname(target), { recursive: true });
      createFileExclusive(target, stamp(source), { repoRoot: config.checkout.main });
      // Written there first; removed here only if nothing changed it meanwhile.
      if (read(file) === source) unlinkSync(file);
      folders.add(path.dirname(file));
      return { name: path.basename(target, '.md'), source: file, target };
    });
    for (const folder of folders) {
      for (let next = folder; next !== config.checkout.worktree; next = path.dirname(next)) try { rmdirSync(next); } catch { break; }
    }
    return moved;
  });
}

/**
 * Move those an older runlist left here. A save would replace one it has just
 * moved, unread, in a project that keeps one handoff. Where this worktree has
 * no config, the older runlist kept both, so a save leaves them for a pickup.
 */
export async function bringLeftPrompts(config, { saving = false } = {}) {
  if (saving && !CONFIG_FILENAMES.some(name => existsSync(path.join(config.checkout.worktree, name)))) return [];
  const { promptDirectory } = await import('./new.mjs');
  return bringPrompts(config, () => promptsLeftInWorktree(config, promptDirectory(config)));
}

/** The move, with the line that reports it. */
async function bringPrompts(config, list) {
  const { markOrigin, promptDirectory } = await import('./new.mjs');
  const moved = movePrompts(config, promptDirectory(config), source => markOrigin(source, config), list);
  if (moved.length) process.stderr.write(`Moved ${moved.length === 1 ? 'a handoff' : `${moved.length} handoffs`} saved in this worktree to the project's main folder, ${config.checkout.main}: ${moved.map(item => item.name).join(', ')}\n`);
  return moved;
}

/**
 * Setup in a worktree without a config of its own would turn planning on in the
 * main checkout, whose handoffs-only config the lookup finds above `.claude/worktrees/`.
 */
export function assertOwnSetup(config, cwd) {
  const linked = linkedWorktree(cwd);
  if (!linked || !config.configFound || config.mode !== 'handoffs' || !samePath(config.configDir, linked.main)) return;
  die(`Nothing changed: this worktree has no runlist config of its own, and setup would change the one in the project's main folder, ${linked.main}. Run setup there, or commit runlist.config.mjs and bring it to this branch first.`);
}
