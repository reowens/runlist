import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCheckoutService } from '../src/app-service.mjs';
import { COMMAND_SCHEMA, fileArgsEntry } from '../src/commands.mjs';
import { resolveConfig } from '../src/config.mjs';
import { verifyGitWorktree } from '../src/handoffs-mode.mjs';

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
const lab = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'runlist-worktrees-')));
after(() => rmSync(lab, { recursive: true, force: true }));
const environment = extra => ({ ...process.env, NO_COLOR: '1', CLAUDE_PLUGIN_ROOT: '', RUNLIST_SESSION_ID: 'worktree-test', GIT_CEILING_DIRECTORIES: lab, ...extra });

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function runlist(cwd, args, { env = {}, input = '' } = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', env: environment(env), input });
  return { ...result, text: result.stdout + result.stderr };
}

function ok(result) {
  assert.equal(result.status, 0, result.text);
  return result;
}

const draft = text => { const file = path.join(lab, `${text.replace(/\W+/g, '-')}.md`); writeFileSync(file, `# Resume\n\n${text}\n`); return `@${file}`; };
const save = (cwd, name, text = `Work on ${name}.`, ...flags) => runlist(cwd, ['baton', name, draft(text), ...flags]);
const listed = folder => { try { return readdirSync(folder).filter(name => name.endsWith('.md')).sort(); } catch { return []; } };
const prompts = checkout => listed(path.join(checkout, 'docs', 'prompts'));
const archived = checkout => listed(path.join(checkout, 'docs', 'prompts', 'archived'));

let count = 0;
/** A project with worktrees `one` (inside it) and `two` (beside it). */
function project({ config = "export const mode = 'handoffs';\nexport const root = 'docs/prompts';\nexport const promptTracking = 'untracked';\nexport const handoffs = 'single';\n", commit = true } = {}) {
  const base = path.join(lab, `p${count += 1}`);
  const main = path.join(base, 'main');
  mkdirSync(main, { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  if (config) writeFileSync(path.join(main, 'runlist.config.mjs'), config);
  writeFileSync(path.join(main, 'a.txt'), 'a\n');
  git(main, 'add', 'a.txt', ...(config && commit ? ['runlist.config.mjs'] : []));
  git(main, 'commit', '-qm', 'init');
  const one = path.join(main, '.claude', 'worktrees', 'one');
  const two = path.join(base, 'two');
  git(main, 'worktree', 'add', '-q', one, '-b', 'fix/one');
  git(main, 'worktree', 'add', '-q', two, '-b', 'two');
  return { base, main, one, two };
}

test('a handoff saved in a worktree is kept in the main checkout and seen from every checkout', () => {
  const { main, one, two } = project();
  const saved = ok(save(one, 'login'));
  assert.match(saved.stderr, /Saved your place: login \(branch fix\/one\)\nNext time, say "pick up where we left off" in this project\./);
  assert.match(saved.stderr, /Kept in the project's main folder/);
  assert.deepEqual(prompts(main), ['resume-login.md']);
  assert.ok(!existsSync(path.join(one, 'docs')), 'nothing is saved in the worktree');
  assert.equal(git(one, 'status', '--porcelain'), '', 'the worktree stays clean');
  for (const checkout of [main, two]) assert.match(ok(runlist(checkout, ['prompts'])).stdout, /resume-login {2}branch fix\/one/);
  assert.doesNotMatch(ok(runlist(one, ['prompts'])).stdout, /branch fix\/one/, 'its own needs no label');
  ok(runlist(main, ['check']));
});

test('deleting the worktree keeps its handoff, even when Git ignores the prompt folder', () => {
  const { main, two } = project();
  writeFileSync(path.join(main, '.git', 'info', 'exclude'), 'docs/prompts/\n');
  ok(save(two, 'exporter'));
  git(main, 'worktree', 'remove', two);
  const used = ok(runlist(main, ['use']));
  assert.match(used.stdout, /^This work was on branch two\. Its worktree is no longer here; the branch is\. Anything that was not committed there is gone\.\n\n# Resume/);
  assert.match(used.stdout, /Work on exporter\./);
});

test('picking up says where the work is: a live worktree, the main folder, a deleted branch', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  assert.ok(ok(runlist(two, ['use'])).stdout.startsWith(`This work is on branch fix/one, in ${one}. Tell the user, and ask whether to continue there or here.\n\n`));
  ok(save(main, 'plain'));
  assert.ok(ok(runlist(two, ['use'])).stdout.startsWith(`This work is in the project's main folder, ${main}.`));
  ok(save(one, 'again'));
  assert.ok(ok(runlist(one, ['use'])).stdout.trimStart().startsWith('# Resume'), 'its own handoff has no heading');
  ok(save(two, 'gone'));
  git(main, 'worktree', 'remove', two);
  git(main, 'branch', '-D', 'two');
  assert.match(ok(runlist(main, ['use'])).stdout, /^This work was on branch two\. Its worktree is no longer here, and no branch has that name now\. Anything that was not merged or pushed may be gone\./);
});

test('a moved worktree is still found', () => {
  const { main, base, two } = project();
  ok(save(two, 'mover'));
  const moved = path.join(base, 'moved');
  git(main, 'worktree', 'move', two, moved);
  assert.ok(ok(runlist(main, ['use'])).stdout.startsWith(`This work is on branch two, in ${moved}.`));
});

test('each checkout keeps one handoff: a save replaces only its own', () => {
  const { main, one, two } = project();
  ok(save(main, 'base'));
  ok(save(one, 'login'));
  ok(save(two, 'exporter'));
  assert.deepEqual(prompts(main), ['resume-base.md', 'resume-exporter.md', 'resume-login.md']);
  ok(save(one, 'login-two', 'Later login work.'));
  assert.deepEqual(prompts(main), ['resume-base.md', 'resume-exporter.md', 'resume-login-two.md']);
  assert.deepEqual(archived(main), ['resume-login.md']);
  ok(save(main, 'base', 'Later base work.'));
  assert.deepEqual(prompts(main), ['resume-base.md', 'resume-exporter.md', 'resume-login-two.md']);
  assert.match(ok(runlist(main, ['doctor'])).stdout, /3 waiting:/);
});

test('a name another checkout is using is refused, with --replace too', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  const before = readFileSync(path.join(main, 'docs/prompts/resume-login.md'), 'utf8');
  for (const flags of [[], ['--replace']]) {
    const refused = save(two, 'login', 'Other work.', ...flags);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /resume-login is waiting from another checkout of this project \(branch fix\/one\)\. Choose another name\./);
  }
  assert.equal(readFileSync(path.join(main, 'docs/prompts/resume-login.md'), 'utf8'), before);
});

for (const mode of ['single', 'list']) test(`pickup order with handoffs: '${mode}': own first, then the only other one, then ask`, () => {
  const { main, one, two } = project();
  if (mode === 'list') ok(runlist(main, ['config', 'set', 'handoffs', 'list']));
  ok(save(one, 'login'));
  ok(save(two, 'exporter'));
  const asked = runlist(main, ['use']);
  assert.notEqual(asked.status, 0);
  assert.match(asked.stderr, /2 handoffs are waiting, saved in other checkouts/);
  assert.match(asked.stderr, /resume-login\.md .*branch fix\/one/);
  assert.match(asked.stderr, /resume-exporter\.md .*branch two/);
  assert.equal(prompts(main).length, 2, 'nothing was consumed');
  assert.match(ok(runlist(two, ['use'])).stdout, /Work on exporter\./, 'its own, though the other is older');
  assert.match(ok(runlist(two, ['use'])).stdout, /Work on login\./, 'then the only one left');
});

test('a new worktree at a deleted one\'s path does not take over its handoff', () => {
  const { main, two } = project();
  ok(save(two, 'first'));
  git(main, 'worktree', 'remove', two);
  git(main, 'worktree', 'add', '-q', two, 'two');
  ok(save(two, 'second'));
  assert.deepEqual(prompts(main), ['resume-first.md', 'resume-second.md']);
});

test('two worktrees saving at once both keep their handoff', async () => {
  const { main, one, two } = project();
  const run = (cwd, name) => new Promise(resolve => {
    const child = spawn(process.execPath, [bin, 'baton', name, draft(`Work on ${name}.`)], { cwd, env: environment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', chunk => { text += chunk; });
    child.stderr.on('data', chunk => { text += chunk; });
    child.on('close', status => resolve({ status, text }));
  });
  for (const result of await Promise.all([run(one, 'left'), run(two, 'right')])) assert.equal(result.status, 0, result.text);
  assert.deepEqual(prompts(main), ['resume-left.md', 'resume-right.md']);
});

test('with no config anywhere, the first save sets up the main checkout', () => {
  const { main, one, two } = project({ config: null });
  const preview = ok(save(two, 'exporter', 'Work on exporter.', '--dry-run'));
  assert.match(preview.stderr, /Would set up runlist for handoffs in the project's main folder/);
  assert.ok(!existsSync(path.join(main, 'runlist.config.mjs')) && !existsSync(path.join(main, 'docs')));
  const saved = ok(save(two, 'exporter'));
  assert.match(saved.stderr, /the user commits runlist\.config\.mjs from that folder/);
  assert.match(readFileSync(path.join(main, 'runlist.config.mjs'), 'utf8'), /maxPrompts = 1;/);
  assert.ok(!existsSync(path.join(two, 'runlist.config.mjs')) && !existsSync(path.join(two, 'docs')));
  assert.match(ok(runlist(one, ['prompts'])).stdout, /resume-exporter/);
});

test('a first save in the main checkout does not count another worktree\'s handoff', () => {
  const { main, two } = project({ config: null });
  writeFileSync(path.join(two, 'runlist.config.mjs'), "export const mode = 'handoffs';\nexport const root = 'docs/prompts';\nexport const promptTracking = 'untracked';\nexport const handoffs = 'single';\n");
  ok(save(two, 'exporter'));
  assert.deepEqual(prompts(main), ['resume-exporter.md'], 'the worktree\'s own config, applied to the main checkout');
  ok(save(main, 'base'));
  assert.match(readFileSync(path.join(main, 'runlist.config.mjs'), 'utf8'), /maxPrompts = 1;/);
  assert.deepEqual(prompts(main), ['resume-base.md', 'resume-exporter.md']);
});

test('an uncommitted config reached from .claude/worktrees no longer lets a worktree replace the main handoff', () => {
  const { main, one } = project({ commit: false });
  ok(save(main, 'base'));
  ok(save(one, 'login'));
  assert.deepEqual(prompts(main), ['resume-base.md', 'resume-login.md']);
});

test('planning or committed handoffs on either side leave each checkout on its own', () => {
  const planning = project({ config: "export const root = 'docs';\n" });
  mkdirSync(path.join(planning.two, 'docs'), { recursive: true });
  ok(save(planning.two, 'exporter'));
  assert.deepEqual(prompts(planning.two), ['resume-exporter.md']);
  assert.deepEqual(prompts(planning.main), []);
  assert.doesNotMatch(readFileSync(path.join(planning.two, 'docs/prompts/resume-exporter.md'), 'utf8'), /^worktree:/m);

  const tracked = project();
  writeFileSync(path.join(tracked.main, 'runlist.config.mjs'), "export const mode = 'handoffs';\nexport const root = 'docs/prompts';\nexport const promptTracking = 'tracked';\n");
  ok(save(tracked.two, 'exporter'));
  assert.deepEqual(prompts(tracked.two), ['resume-exporter.md']);

  const upgraded = project();
  ok(runlist(upgraded.two, ['setup', '--planning', '--yes']));
  assert.match(readFileSync(path.join(upgraded.two, 'runlist.config.mjs'), 'utf8'), /mode = 'plans'/);
  assert.match(readFileSync(path.join(upgraded.main, 'runlist.config.mjs'), 'utf8'), /mode = 'handoffs'/);
  ok(runlist(upgraded.two, ['new', 'plan', 'later']));
  assert.ok(existsSync(path.join(upgraded.two, 'docs/plans/later.md')));
});

test('a handoff an older runlist left in the worktree is announced, then moved by the next pickup', () => {
  const { main, two } = project();
  mkdirSync(path.join(two, 'docs/prompts'), { recursive: true });
  const left = path.join(two, 'docs/prompts/resume-old.md');
  writeFileSync(left, '---\ntype: prompt\nstatus: pending\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# Resume\n\nOlder work.\n');
  assert.match(ok(runlist(two, ['hud'])).stdout, /Saved in this worktree by an older runlist: resume-old\./);
  assert.match(ok(runlist(two, ['doctor'])).stdout, /Saved in this worktree by an older runlist: resume-old\./);
  assert.ok(existsSync(left), 'looking moves nothing');
  const used = ok(runlist(two, ['use']));
  assert.match(used.stderr, /Moved a handoff saved in this worktree/);
  assert.match(used.stdout, /Older work\./);
  assert.ok(!existsSync(path.join(two, 'docs')));
  assert.deepEqual(archived(main), ['resume-old.md']);
});

test('a subagent in its own worktree saves a child handoff beside its parent', () => {
  const { main, one } = project();
  ok(save(main, 'parent'));
  ok(save(one, 'child', 'Child work.', '--subagent', '--parent', 'resume-parent'));
  assert.deepEqual(prompts(main), ['resume-parent.md', 'subagent-child.md']);
  assert.match(ok(runlist(main, ['use'])).stdout, /Work on parent\./);
});

test('in the main folder a newer handoff from a worktree makes the user choose', () => {
  const { main, one } = project();
  ok(save(main, 'cart'));
  ok(save(one, 'login'));
  const file = name => path.join(main, 'docs/prompts', `resume-${name}.md`);
  const savedAt = (name, at) => writeFileSync(file(name), readFileSync(file(name), 'utf8').replace(/^created: .*$/m, `created: ${at}`).replace(/^updated: .*$/m, `updated: ${at}`));
  const ask = cwd => ok(runlist(main, ['hud', '--prompt-submit'], { input: JSON.stringify({ cwd, prompt: 'pick up where we left off' }) })).stdout;
  savedAt('cart', '2026-01-02T10:00:00Z'); savedAt('login', '2026-01-02T11:00:00Z');
  const both = /resume-cart was saved (?:here|in this folder), and resume-login \(branch fix\/one\) is newer/;
  assert.match(ask(main), both);
  assert.match(ok(runlist(main, ['hud'])).stdout, both);
  assert.match(ok(runlist(main, ['prompts'])).stdout, both);
  const refused = runlist(main, ['use']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, both);
  assert.deepEqual(prompts(main), ['resume-cart.md', 'resume-login.md']);
  // A worktree takes its own, whichever is newer.
  savedAt('cart', '2026-01-02T12:00:00Z');
  assert.match(ask(one), /runlist use resume-login/);
  assert.doesNotMatch(ask(one) + ask(main) + ok(runlist(main, ['prompts'])).stdout, /is newer/);
  // Two dates on one day do not say which came first.
  savedAt('cart', '2026-01-02'); savedAt('login', '2026-01-02');
  assert.match(ask(main), both);
  savedAt('login', '2026-01-01');
  assert.match(ok(runlist(main, ['use'])).stdout, /Work on cart\./);
});

test('hooks answer for the folder in their input', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  ok(save(two, 'exporter'));
  const env = { CLAUDE_PLUGIN_ROOT: path.join(lab, 'plugin') };
  const start = (cwd, folder) => ok(runlist(cwd, ['hud'], { env, input: JSON.stringify({ cwd: folder, hook_event_name: 'SessionStart' }) })).stdout;
  assert.match(start(main, two), /1 saved handoff \(resume-exporter\).* 1 more is saved in other checkouts/);
  assert.match(start(main, main), /2 handoffs saved in other checkouts of this project: resume-exporter \(branch two\), resume-login \(branch fix\/one\)|resume-login \(branch fix\/one\), resume-exporter \(branch two\)/);
  assert.equal(start(main, path.join(lab, 'missing')), start(main, main), 'a folder that is gone');
  const asked = ok(runlist(main, ['hud', '--prompt-submit'], { env, input: JSON.stringify({ cwd: two, prompt: 'pick up where we left off' }) })).stdout;
  assert.match(asked, /runlist use resume-exporter/);
  assert.equal(ok(runlist(main, ['guard'], { env, input: JSON.stringify({ cwd: two, tool_name: 'Bash', tool_input: { command: 'ls' } }) })).stdout, '{}\n');
});

test('a main checkout that cannot be written stops the save before anything changes', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const { main, two } = project();
  chmodSync(main, 0o555);
  try {
    const refused = save(two, 'exporter');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /cannot write there \(E[A-Z]+\)\.\nIf this session runs in a sandbox, request approval to run this same command outside the sandbox/);
    assert.ok(!existsSync(path.join(two, 'docs')));
  } finally { chmodSync(main, 0o755); }
});

test('the surveys name the branch, and what an older runlist left in the worktree', () => {
  const { one, two } = project();
  ok(save(one, 'login'));
  ok(save(two, 'exporter'));
  assert.match(ok(runlist(two, ['prompts', 'list', '--status', 'pending', '--all'])).stdout, /Saved in other checkouts of this project: resume-login \(branch fix\/one\)\n/);
  mkdirSync(path.join(two, 'docs/prompts'), { recursive: true });
  writeFileSync(path.join(two, 'docs/prompts/resume-old.md'), '---\ntype: prompt\nstatus: pending\ncreated: 2026-01-01T00:00:00Z\n---\n\nOlder work.\n');
  for (const args of [['prompts'], ['prompts', 'list', '--status', 'pending', '--all']]) assert.match(ok(runlist(two, args)).stdout, /Saved in this worktree by an older runlist: resume-old\./);
});

test('a leftover handoff whose name is taken is loaded by its full path, and asked about by name', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  put(two, 'docs/prompts/resume-login.md', PROMPT('2026-01-01T00:00:00Z', 'Older work.'));
  for (const name of ['resume-login', 'login', 'docs/prompts/resume-login.md']) assert.match(runlist(two, ['use', name]).stderr, /Nothing changed: .* fits two files/);
  assert.deepEqual([prompts(two), prompts(main)], [['resume-login.md'], ['resume-login.md']]);
  assert.match(ok(runlist(two, ['use', path.join(two, 'docs/prompts/resume-login.md')])).stdout, /Older work\./);
  assert.deepEqual(prompts(main), ['resume-login.md'], 'the other worktree\'s still waits');
});

test('cleaning ignored files in a worktree does not lose track of its handoff', () => {
  const { main, two } = project();
  ok(save(two, 'exporter'));
  git(two, 'clean', '-fdxq');
  ok(save(two, 'later'));
  assert.deepEqual(prompts(main), ['resume-later.md'], 'still its own, so replaced');
  assert.ok(ok(runlist(main, ['use'])).stdout.startsWith(`This work is on branch two, in ${two}.`));
  assert.ok(!existsSync(path.join(two, '.runlist')), 'nothing of runlist\'s is kept in the worktree');
});

test('lists, peeks and JSON say where a handoff was saved, and when its worktree is gone', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  const saved = JSON.parse(ok(save(two, 'exporter', 'Work.', '--json')).stdout);
  assert.equal(saved.repoRoot, main);
  assert.ok(existsSync(path.join(saved.repoRoot, saved.prompt)));
  git(main, 'worktree', 'remove', two);
  assert.match(ok(runlist(one, ['prompts'])).stdout, /resume-exporter {2}branch two, worktree deleted/);
  assert.match(ok(runlist(one, ['prompts', '--verbose'])).stdout, /resume-exporter {2}\[PENDING\] · branch two, worktree deleted/);
  assert.match(ok(runlist(one, ['prompts', 'show', 'resume-exporter'])).stderr, /\[pending; branch two, worktree deleted\]/);
  assert.match(ok(runlist(main, ['doctor'])).stdout, /resume-exporter\.md {2}\(branch two, worktree deleted; saved/);
  const hud = JSON.parse(ok(runlist(one, ['hud', '--json'])).stdout);
  assert.equal(hud.repoRoot, main);
  hud.promptOrigins.sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(hud.promptOrigins.map(({ path: file, branch, folder, own }) => ({ file, branch, folder, own })), [
    { file: 'docs/prompts/resume-exporter.md', branch: 'two', folder: null, own: false },
    { file: 'docs/prompts/resume-login.md', branch: 'fix/one', folder: one, own: true },
  ]);
  assert.equal(hud.checkout.worktree, hud.promptOrigins[1].worktree);
  assert.equal(JSON.parse(ok(runlist(one, ['prompts', '--json'])).stdout).docs.find(doc => doc.path.includes('exporter')).branch, 'two');
});

test('a hook whose input stays open still ends', async () => {
  const { main } = project();
  const child = spawn(process.execPath, [bin, 'hud'], { cwd: main, env: environment({ CLAUDE_PLUGIN_ROOT: path.join(lab, 'plugin') }), stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = new Promise(resolve => child.on('close', () => resolve(true)));
  const limit = new Promise(resolve => { setTimeout(() => resolve(false), 20_000).unref(); });
  try { assert.equal(await Promise.race([ended, limit]), true); } finally { child.stdin.destroy(); child.kill(); }
});

const PROMPT = (created, text, extra = '') => `---\ntype: prompt\nstatus: pending\ncreated: ${created}\n${extra}---\n\n${text}\n`;
const put = (folder, file, text) => { mkdirSync(path.dirname(path.join(folder, file)), { recursive: true }); writeFileSync(path.join(folder, file), text); };

test('a handoff committed on the branch is announced and used in its worktree, not moved', () => {
  const { main, two } = project();
  put(two, 'docs/prompts/resume-cloud.md', PROMPT('2026-01-01T00:00:00Z', 'From the cloud.'));
  git(two, 'add', 'docs/prompts/resume-cloud.md');
  git(two, 'commit', '-qm', 'note');
  for (const args of [['hud'], ['prompts'], ['doctor']]) assert.match(ok(runlist(two, args)).stdout, /Committed on this branch: resume-cloud\./, args.join(' '));
  assert.match(ok(runlist(two, ['prompts', 'show', 'resume-cloud'])).stdout, /From the cloud\./);
  put(main, 'docs/prompts/resume-cloud.md', PROMPT('2026-02-02T00:00:00Z', 'Other work.'));
  for (const name of ['resume-cloud', 'cloud', 'docs/prompts/resume-cloud.md']) {
    const refused = runlist(two, ['use', name]);
    assert.notEqual(refused.status, 0);
    for (const folder of [two, main]) assert.ok(refused.stderr.includes(path.join(folder, 'docs/prompts/resume-cloud.md')), refused.text);
  }
  const used = ok(runlist(two, ['use', path.join(two, 'docs/prompts/resume-cloud.md')]));
  assert.match(used.stdout, /^\s*From the cloud\./);
  assert.deepEqual(archived(two), ['resume-cloud.md']);
  assert.deepEqual(prompts(main), ['resume-cloud.md']);
});

test('with no name, the one committed on this branch comes before another checkout\'s', () => {
  const { one, two } = project();
  ok(save(one, 'login'));
  put(two, 'docs/prompts/resume-cloud.md', PROMPT('2026-01-01T00:00:00Z', 'From the cloud.'));
  git(two, 'add', 'docs/prompts/resume-cloud.md');
  assert.match(ok(runlist(two, ['next'])).stdout, /From the cloud\./);
  assert.match(ok(runlist(two, ['use'])).stdout, /Work on login\./);
});

test('a linked or copied prompt folder gives a worktree nothing of its own', () => {
  const linked = project();
  ok(save(linked.main, 'base'));
  ok(save(linked.one, 'other'));
  mkdirSync(path.join(linked.two, 'docs'));
  symlinkSync(path.join(linked.main, 'docs', 'prompts'), path.join(linked.two, 'docs', 'prompts'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(ok(runlist(linked.two, ['use', 'base'])).stdout, /Work on base\./);
  assert.deepEqual(prompts(linked.main), ['resume-other.md']);

  const copied = project();
  ok(save(copied.main, 'base'));
  put(copied.two, 'docs/prompts/resume-base.md', readFileSync(path.join(copied.main, 'docs/prompts/resume-base.md'), 'utf8'));
  assert.match(ok(runlist(copied.two, ['use'])).stdout, /Work on base\./);
  assert.deepEqual(prompts(copied.main), []);
  assert.notEqual(runlist(copied.two, ['use']).status, 0, 'picked up once');
});

test('a first save from a worktree brings its older prompts, in any folder', () => {
  const { main, two } = project({ config: null });
  put(two, 'prompts/resume-older.md', PROMPT('2026-01-01T00:00:00Z', 'Older.'));
  put(two, 'docs/prompts/sub/resume-deep.md', PROMPT('2026-01-02T00:00:00Z', 'Deep.'));
  assert.match(ok(save(two, 'exporter')).stderr, /Moved 2 handoffs/);
  assert.deepEqual(prompts(main), ['resume-exporter.md', 'resume-older.md']);
  assert.ok(existsSync(path.join(main, 'docs/prompts/sub/resume-deep.md')));
  assert.doesNotMatch(readFileSync(path.join(main, 'runlist.config.mjs'), 'utf8'), /maxPrompts = 1;/, 'the older ones are kept');
  assert.equal(git(two, 'status', '--porcelain'), '');
});

test('with the config only in one worktree, the others say where its handoff is', () => {
  const { main, one, two } = project({ config: null });
  writeFileSync(path.join(two, 'runlist.config.mjs'), "export const mode = 'handoffs'; // notes\nexport const root = 'docs/prompts';\nexport const promptTracking = 'untracked';\nexport const handoffs = 'single';\n");
  ok(save(two, 'exporter'));
  const line = `kept in its main folder: resume-exporter. To load it, run \`runlist use <name>\` in ${main}.`;
  for (const args of [['hud'], ['prompts']]) assert.ok(ok(runlist(one, args)).stdout.includes(line), args.join(' '));
  assert.ok(runlist(one, ['use']).stderr.includes(line));
  assert.match(ok(runlist(main, ['use'])).stdout, /Work on exporter\./);
  assert.equal(ok(runlist(one, ['hud'])).stdout, '');
});

test('two first saves at once in one worktree leave one waiting', async () => {
  const { main, two } = project();
  const run = name => new Promise(resolve => {
    const child = spawn(process.execPath, [bin, 'baton', name, draft(`Work on ${name}.`)], { cwd: two, env: environment(), stdio: 'ignore' });
    child.on('close', resolve);
  });
  assert.deepEqual(await Promise.all([run('left'), run('right')]), [0, 0]);
  assert.equal(prompts(main).length, 1);
  assert.equal(archived(main).length, 1);
});

test('two pickups at once of a leftover handoff print it once', async () => {
  for (let round = 0; round < 4; round++) {
    const { two } = project();
    put(two, 'docs/prompts/resume-old.md', PROMPT('2026-01-01T00:00:00Z', 'Older work.'));
    const run = () => new Promise(resolve => {
      const child = spawn(process.execPath, [bin, 'use'], { cwd: two, env: environment(), stdio: ['ignore', 'pipe', 'ignore'] });
      let text = '';
      child.stdout.on('data', chunk => { text += chunk; });
      child.on('close', () => resolve(text));
    });
    assert.equal((await Promise.all([run(), run()])).filter(text => text.includes('Older work.')).length, 1);
  }
});

test('a project\'s own worktree field, and one copied into a draft, claim nothing', () => {
  const planning = project({ config: "export const root = 'docs';\n" });
  put(planning.main, 'docs/prompts/resume-a.md', PROMPT('2026-01-01T00:00:00Z', 'Feature a.', 'worktree: ../feature-a\nbranch: a\n'));
  put(planning.main, 'docs/prompts/resume-b.md', PROMPT('2026-01-02T00:00:00Z', 'Feature b.', 'worktree: ../feature-b\n'));
  assert.match(ok(runlist(planning.main, ['use'])).stdout, /^\s*Feature a\./);

  const { main, two } = project();
  ok(save(two, 'exporter'));
  const copy = path.join(lab, 'copied-draft.md');
  writeFileSync(copy, readFileSync(path.join(main, 'docs/prompts/resume-exporter.md'), 'utf8'));
  ok(runlist(main, ['baton', 'mine', `@${copy}`]));
  assert.doesNotMatch(readFileSync(path.join(main, 'docs/prompts/resume-mine.md'), 'utf8'), /^(worktree|branch):/m);
  ok(save(main, 'mine-later'));
  assert.deepEqual(prompts(main), ['resume-exporter.md', 'resume-mine-later.md']);
});

test('handoffs already shared stay findable when a checkout turns planning on', () => {
  const { main, two } = project();
  ok(save(two, 'exporter'));
  ok(runlist(main, ['setup', '--planning', '--yes']));
  for (const args of [['hud'], ['prompts'], ['doctor']]) assert.match(ok(runlist(two, args)).stdout, /kept in its main folder: resume-exporter\. To load it, run `runlist use <name>` in /, args.join(' '));
  assert.match(ok(runlist(main, ['use', 'resume-exporter'])).stdout, /Work on exporter\./);
});

test('setup in a worktree does not change the main checkout\'s config', () => {
  const { main, one } = project({ config: null });
  ok(save(one, 'login'));
  const before = readFileSync(path.join(main, 'runlist.config.mjs'), 'utf8');
  const refused = runlist(one, ['setup', '--planning', '--yes']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /setup would change the one in the project's main folder/);
  assert.equal(readFileSync(path.join(main, 'runlist.config.mjs'), 'utf8'), before);
});

test('in list mode a real handoff goes before a subagent\'s', () => {
  const { main, two } = project();
  ok(runlist(main, ['config', 'set', 'handoffs', 'list']));
  ok(save(two, 'login'));
  ok(save(main, 'child', 'Child work.', '--subagent'));
  assert.match(ok(runlist(main, ['use'])).stdout, /Work on login\./);
});

test('a worktree that moved to another branch is described as it is', () => {
  const { main, two } = project();
  ok(save(two, 'exporter'));
  git(two, 'checkout', '-q', '-b', 'other');
  assert.ok(ok(runlist(main, ['use'])).stdout.startsWith(`This work was saved on branch two, in ${two}, which is now on branch other.`));
});

test('the guard keeps to its project when Claude works in a folder outside it', () => {
  const { base, main } = project({ config: "export const root = 'docs';\n" });
  put(main, 'docs/plans/a.md', '---\ntype: plan\nstatus: active\n---\n\n# A\n');
  const outside = path.join(base, 'outside');
  mkdirSync(outside);
  const input = JSON.stringify({ cwd: outside, tool_name: 'Edit', tool_input: { file_path: path.join(main, 'docs/plans/a.md'), old_string: 'status: active', new_string: 'status: planned' } });
  assert.match(ok(runlist(main, ['guard'], { input })).stdout, /"permissionDecision":"deny"/);
});

test('with no config, a worktree\'s own plans and commands stay its own', () => {
  const { base, main } = project({ config: null });
  put(main, 'docs/plans/x.md', '---\ntype: plan\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# X\n');
  git(main, 'add', 'docs/plans/x.md');
  git(main, 'commit', '-qm', 'plan');
  put(main, 'docs/prompts/resume-m.md', PROMPT('2026-01-01T00:00:00Z', 'Main work.'));
  const three = path.join(base, 'three');
  git(main, 'worktree', 'add', '-q', three, '-b', 'three');
  put(main, 'docs/prompts/resume-x.md', PROMPT('2026-01-02T00:00:00Z', 'About x.', 'plan: ../plans/x.md\n'));
  put(three, 'docs/prompts/resume-x.md', PROMPT('2026-01-03T00:00:00Z', 'About x, here.', 'plan: ../plans/x.md\n'));
  ok(runlist(three, ['use', 'docs/plans/x.md']));
  const status = folder => /^status: (.*)$/m.exec(readFileSync(path.join(folder, 'docs/plans/x.md'), 'utf8'))[1];
  assert.deepEqual([status(three), status(main)], ['in-session', 'active']);
  ok(runlist(three, ['set', 'active', 'docs/plans/x.md']));
  assert.match(ok(runlist(three, ['use'])).stdout, /About x, here\./);
  assert.deepEqual([status(three), status(main)], ['in-session', 'active'], 'the linked plan is this checkout\'s');
});

test('a broken config in another worktree breaks nothing here', () => {
  const { main, one, two } = project({ config: null });
  put(main, 'docs/prompts/resume-m.md', PROMPT('2026-01-01T00:00:00Z', 'Main work.'));
  writeFileSync(path.join(two, 'runlist.config.mjs'), 'export const = 1;\n');
  for (const args of [['hud'], ['prompts'], ['doctor']]) ok(runlist(one, args));
  assert.match(runlist(one, ['use']).stderr, /nothing is saved in this project yet/);
});

for (const verb of [['set', 'archived'], ['touch'], ['archive'], ['bulk', 'archive']]) test(`${verb.join(' ')} changes the handoff committed on this branch, not its namesake`, () => {
  const { main, two } = project();
  put(two, 'docs/prompts/resume-cloud.md', PROMPT('2026-01-01T00:00:00Z', 'From the cloud.'));
  git(two, 'add', 'docs/prompts/resume-cloud.md');
  put(main, 'docs/prompts/resume-cloud.md', PROMPT('2026-02-02T00:00:00Z', 'Other work.'));
  const before = readFileSync(path.join(main, 'docs/prompts/resume-cloud.md'), 'utf8');
  ok(runlist(two, [...verb, path.join(two, 'docs/prompts/resume-cloud.md')]));
  assert.equal(readFileSync(path.join(main, 'docs/prompts/resume-cloud.md'), 'utf8'), before);
  assert.deepEqual([prompts(two), archived(two)], verb[0] === 'touch' ? [['resume-cloud.md'], []] : [[], ['resume-cloud.md']]);
});

test('a flag\'s value is not taken for a file, and files from two places are refused', () => {
  const { main, two } = project();
  ok(save(two, 'mine'));
  put(two, 'docs/prompts/resume-cloud.md', PROMPT('2026-01-01T00:00:00Z', 'From the cloud.'));
  git(two, 'add', 'docs/prompts/resume-cloud.md');
  assert.match(runlist(two, ['prompts', 'show', 'resume-mine', 'resume-cloud']).stderr, /resume-cloud is this worktree's own, and resume-mine is not\. Name them in separate commands\./);
  ok(runlist(two, ['archive', '--note', 'cloud', 'docs/prompts/resume-mine.md']));
  assert.deepEqual(archived(main), ['resume-mine.md']);
  ok(runlist(two, ['archive', '--note', 'why', 'resume-cloud']));
  assert.deepEqual(archived(two), ['resume-cloud.md']);
});

// Every command that takes a file and runs in a handoffs-only project. FILE
// stands for the path; `doctor` and `check` also sweep, and must not reach out.
const FILE_COMMANDS = [
  ['use', 'FILE'], ['show', 'FILE', '--frontmatter'], ['archive', 'FILE'], ['archive', 'FILE', '--note', 'why'], ['set', 'archived', 'FILE'], ['set', 'held', 'FILE'], ['status', 'FILE', 'archived'],
  ['touch', 'FILE'], ['rename', 'FILE', 'renamed'], ['export', 'FILE', '--output', 'out.md'], ['migrate', 'status', 'pending', 'held', 'FILE'], ['lint', 'FILE', '--fix'],
  ['check', 'FILE', '--fix'], ['doctor', 'FILE', '--apply'], ['diff', 'FILE'], ['app', 'FILE', '--dry-run'], ['bulk', 'archive', 'FILE'],
  ...['use', 'resume', 'show', 'peek', 'archive'].map(verb => ['prompts', verb, 'FILE']),
];
for (const state of ['pending', 'held', 'archived', 'older copy', 'leftover']) test(`no command given a path in this worktree reaches another handoff of that name (${state})`, () => {
  const { main, two } = project();
  const file = path.join(two, 'docs/prompts/resume-cloud.md');
  const theirs = path.join(main, 'docs/prompts/resume-cloud.md');
  const source = PROMPT('2026-01-01T00:00:00Z', 'From this worktree.').replace('status: pending', `status: ${['held', 'archived'].includes(state) ? state : 'pending'}`);
  put(two, 'docs/prompts/resume-cloud.md', source);
  if (state !== 'leftover') {
    git(two, 'add', 'docs/prompts/resume-cloud.md');
    git(two, 'commit', '-qm', 'prompt');
  }
  // Complete, so `doctor --apply`, which mends every handoff, has nothing to add.
  const other = PROMPT('2026-02-02T00:00:00Z', 'Other work.', 'updated: 2026-02-02T00:00:00Z\n');
  for (const command of FILE_COMMANDS) {
    for (const folder of [path.join(main, 'docs'), path.join(two, 'docs')]) rmSync(folder, { recursive: true, force: true });
    if (state !== 'leftover') git(two, 'reset', '-q', '--hard');
    else put(two, 'docs/prompts/resume-cloud.md', source);
    // Git may have written it with Windows line endings.
    const mine = readFileSync(file, 'utf8');
    put(main, 'docs/prompts/resume-cloud.md', other);
    // Merged here from the main checkout, which has finished it since.
    if (state === 'older copy') put(main, 'docs/prompts/archived/resume-cloud-2.md', source.replace('pending', 'archived'));
    // A relative path fits both, so it is refused; the full path is this
    // worktree's. After that the file may be gone, and the path is still not theirs.
    // One that moved to the main folder has the shared folder's path from then on.
    const paths = ['docs/prompts/resume-cloud', 'docs/prompts/resume-cloud.md', file, ...(state === 'leftover' ? [] : ['docs/prompts/resume-cloud.md'])];
    paths.forEach((given, at) => {
      const args = command.map(arg => arg === 'FILE' ? given : arg);
      const result = runlist(two, args);
      const label = `run ${at + 1}: ${args.join(' ')}\n${result.text}`;
      assert.ok(existsSync(theirs), label);
      assert.equal(readFileSync(theirs, 'utf8'), other, label);
      assert.doesNotMatch(result.stdout, /Other work\./, label);
      if (existsSync(path.join(two, 'out.md'))) assert.doesNotMatch(readFileSync(path.join(two, 'out.md'), 'utf8'), /Other work\./, label);
      if (at < 2) {
        assert.match(result.stderr, /Nothing changed: .* fits two files/, label);
        assert.equal(readFileSync(file, 'utf8'), mine, label);
      }
      if (at !== 2) return;
      if (command[0] === 'app') assert.ok(result.stdout.includes(`for ${two} on`), label);
      if (['show', 'touch', 'export', 'migrate', ...(state === 'archived' ? [] : ['archive', 'bulk'])].includes(command[0])) assert.equal(result.status, 0, label);
      if (command[0] === 'show') assert.match(result.stdout, /2026-01-01/, label);
    });
    rmSync(path.join(two, 'out.md'), { force: true });
  }
  assert.ok(!existsSync(file) || readFileSync(file, 'utf8').includes('From this worktree.'));
});

test('the shared folder\'s paths work from a worktree, whatever other names were used', () => {
  const { main, two } = project({ config: "export const mode = 'handoffs';\nexport const root = 'docs/prompts';\n" });
  ok(save(main, 'phase'));
  ok(save(two, 'phase-2'));
  assert.match(ok(runlist(two, ['use', 'docs/prompts/resume-phase.md'])).stdout, /Work on phase\./);
  for (const text of ['One.', 'Two.']) {
    ok(save(two, 'job', text));
    ok(runlist(two, ['use', 'resume-job']));
  }
  put(two, 'docs/prompts/archived/resume-job.md', PROMPT('2026-01-01T00:00:00Z', 'Long done.').replace('pending', 'archived'));
  git(two, 'add', 'docs/prompts/archived/resume-job.md');
  git(two, 'commit', '-qm', 'old');
  ok(save(main, 'job', 'Three.'));
  assert.match(ok(runlist(two, ['use', 'docs/prompts/resume-job.md'])).stdout, /Three\./);
});

test('a path runlist prints never loads something else', () => {
  const { main, two } = project();
  put(main, 'docs/prompts/resume-x.md', PROMPT('2026-01-01T00:00:00Z', 'First.'));
  git(main, 'add', 'docs/prompts/resume-x.md');
  git(main, 'commit', '-qm', 'x');
  git(two, 'merge', '-q', 'main');
  // The same handoff in both is the shared one, picked up once.
  assert.match(ok(runlist(two, ['use', 'docs/prompts/resume-x.md'])).stdout, /First\./);
  assert.notEqual(runlist(two, ['use']).status, 0);
  ok(save(main, 'x', 'Second.'));
  assert.match(ok(runlist(two, ['prompts', 'show', path.join(main, 'docs/prompts/resume-x.md')])).stdout, /Second\./);
  assert.match(runlist(two, ['use', 'docs/prompts/resume-x.md']).stderr, /fits two files/);
  assert.deepEqual([prompts(two), prompts(main)], [['resume-x.md'], ['resume-x.md']]);
  assert.match(ok(runlist(two, ['use', path.join(main, 'docs/prompts/resume-x.md')])).stdout, /Second\./);
  // A file that is no handoff does not lead to one either.
  put(two, 'docs/prompts/notes.md', '# Notes\n');
  put(main, 'docs/prompts/notes.md', PROMPT('2026-01-01T00:00:00Z', 'Notes.'));
  assert.match(runlist(two, ['archive', 'docs/prompts/notes.md']).stderr, /fits two files/);
  assert.deepEqual(prompts(main), ['notes.md']);
});

test('a handoff committed in the old prompts folder is read there and moved when used, and a save leaves it', () => {
  const { main, two } = project({ commit: false });
  put(two, 'prompts/resume-old.md', PROMPT('2026-01-01T00:00:00Z', 'Older work.'));
  git(two, 'add', 'prompts/resume-old.md');
  git(two, 'commit', '-qm', 'old');
  ok(save(two, 'fresh'));
  assert.equal(git(two, 'status', '--porcelain'), '');
  assert.deepEqual([prompts(main), archived(main)], [['resume-fresh.md'], []]);
  for (const args of [['prompts', 'show', 'resume-old'], ['prompts', 'show', 'prompts/resume-old.md']]) assert.match(ok(runlist(two, args)).stdout, /Older work\./);
  ok(runlist(two, ['show', 'resume-old']));
  assert.match(ok(runlist(two, ['use', 'resume-old'])).stdout, /Older work\./);
  assert.ok(!existsSync(path.join(two, 'prompts/resume-old.md')));
  assert.deepEqual([prompts(main), archived(main)], [['resume-fresh.md'], ['resume-old.md']]);
  assert.match(ok(runlist(two, ['use'])).stdout, /Work on fresh\./);
});

for (const committed of [true, false]) test(`--dry-run of a ${committed ? 'committed' : 'left'} handoff in the old prompts folder previews the move and changes nothing`, () => {
  const { main, two } = project({ commit: false });
  for (const name of ['old', 'older']) put(two, `prompts/resume-${name}.md`, PROMPT('2026-01-01T00:00:00Z', `Work ${name}.`));
  if (committed) git(two, 'add', 'prompts');
  put(main, 'docs/prompts/resume-older.md', PROMPT('2026-02-01T00:00:00Z', 'Another.', 'worktree: w0123456789ab\nbranch: gone\n'));
  const state = () => [git(two, 'status', '--porcelain'), git(main, 'status', '--porcelain', '-uall'), listed(path.join(two, 'prompts')), prompts(main), archived(main)];
  const before = state();
  const used = ok(runlist(two, ['use', 'resume-old', '--dry-run']));
  // A pickup brings everything an older runlist left; one that is committed moves alone.
  const planned = [...used.stderr.matchAll(/^ {2}(prompts\/.*) → docs\/prompts\/(.*)$/gm)].map(([, from, to]) => [from, to]).sort();
  assert.deepEqual(planned, [['prompts/resume-old.md', 'resume-old.md'], ...(committed ? [] : [['prompts/resume-older.md', 'resume-older-2.md']])]);
  assert.match(used.stderr, committed ? /Would move a handoff saved in this worktree to the project's main folder/ : /Would move 2 handoffs saved in this worktree/);
  assert.match(used.stderr, /Work old\.\n[^\n]*\n\[dry-run\] Would move: docs\/prompts\/resume-old\.md → docs\/prompts\/archived\/resume-old\.md\n$/);
  // The name the move will give it beside a handoff that has it already.
  assert.match(ok(runlist(two, ['use', path.join(two, 'prompts/resume-older.md'), '--dry-run'])).stderr, /→ docs\/prompts\/resume-older-2\.md\n/);
  for (const args of [['archive', 'resume-old'], ['prompts', 'archive', 'resume-old'], ['prompts', 'hold', 'resume-old'], ['touch', 'resume-old']]) {
    assert.match(ok(runlist(two, [...args, '--dry-run'])).stderr, /then runs there; nothing else is previewed until (?:it has|they have) moved\./, args.join(' '));
  }
  assert.match(ok(runlist(two, ['bulk', 'archive', 'prompts/resume-old.md', path.join(two, 'prompts/resume-older.md'), '--dry-run'])).stderr, /Would move 2 handoffs/);
  assert.deepEqual(state(), before);
  ok(runlist(two, ['use', 'resume-old']));
  assert.deepEqual(archived(main), ['resume-old.md'], 'where the preview said');
  assert.deepEqual(listed(path.join(two, 'prompts')), committed ? ['resume-older.md'] : [], 'what the preview said');
  assert.deepEqual(prompts(main), committed ? ['resume-older.md'] : ['resume-older-2.md', 'resume-older.md']);
});

for (const folder of ['prompts', 'docs/prompts']) test(`a save does not archive a handoff an older runlist left unread in ${folder}`, () => {
  const { main, two } = project({ commit: false });
  put(two, `${folder}/resume-old.md`, PROMPT('2026-01-01T00:00:00Z', 'Older work.'));
  ok(save(two, 'fresh'));
  assert.deepEqual([prompts(main), archived(main)], [['resume-fresh.md'], []]);
  assert.match(ok(runlist(two, ['prompts'])).stdout, /Saved in this worktree by an older runlist: resume-old\./);
  assert.match(ok(runlist(two, ['use', 'resume-old'])).stdout, /Older work\./);
  assert.match(ok(runlist(two, ['use'])).stdout, /Work on fresh\./);
});

for (const [how, name, extra] of [['name', 'resume-foo', ''], ['plan link', 'resume-other', 'plan: ../plans/foo.md\n']]) test(`handing off a plan does not replace another worktree's handoff (same ${how})`, () => {
  const { main } = project({ config: "export const root = 'docs';\n" });
  put(main, 'docs/plans/foo.md', '---\ntype: plan\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# Foo\n');
  const file = `docs/prompts/${name}.md`;
  put(main, file, PROMPT('2026-01-01T00:00:00Z', 'From a worktree.', `${extra}worktree: w0123456789ab\nbranch: two\n`));
  const before = readFileSync(path.join(main, file), 'utf8');
  ok(runlist(main, ['use', 'docs/plans/foo.md']));
  for (const flags of [['--replace'], []]) {
    const result = runlist(main, ['baton', draft('Plan work.'), ...flags]);
    assert.equal(readFileSync(path.join(main, file), 'utf8'), before, result.text);
    if (how === 'name') assert.match(result.stderr, /waiting from another checkout of this project \(branch two/);
  }
  assert.deepEqual(prompts(main), how === 'name' ? ['resume-foo.md'] : ['resume-foo.md', 'resume-other.md']);
});

test('several handoffs committed in the old prompts folder are archived together', () => {
  const { main, two } = project({ commit: false });
  for (const name of ['a', 'b']) put(two, `prompts/resume-${name}.md`, PROMPT('2026-01-01T00:00:00Z', `Work ${name}.`));
  git(two, 'add', 'prompts');
  ok(runlist(two, ['bulk', 'archive', 'prompts/resume-a.md', 'prompts/resume-b.md']));
  assert.deepEqual(archived(main), ['resume-a.md', 'resume-b.md']);
});

for (const mode of ['single', 'list']) test(`a save about the same plan leaves another worktree's handoff alone (${mode})`, () => {
  const { main, one, two } = project({ config: `export const mode = 'handoffs';\nexport const root = 'docs/prompts';\nexport const handoffs = '${mode}';\n` });
  const about = text => `${text}\n\nPlan: docs/plans/x.md`;
  ok(save(one, 'first', about('From one.')));
  const theirs = path.join(main, 'docs/prompts/resume-first.md');
  const before = readFileSync(theirs, 'utf8');
  for (const flags of [[], ['--replace'], ['--separate']]) {
    runlist(two, ['baton', 'second', draft(about(`From two ${flags.join('')}.`)), ...flags]);
    assert.equal(readFileSync(theirs, 'utf8'), before, flags.join(' '));
  }
  ok(runlist(two, ['prompts', 'show', 'resume-second']));
});

test('--separate counts only this worktree\'s own waiting handoff, and the command it names works there', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  ok(save(two, 'exporter', 'Export.', '--separate'));
  const refused = save(two, 'totals', 'Totals.', '--separate');
  assert.equal(refused.status, 1, refused.text);
  assert.match(refused.stderr, /beside resume-exporter, which is waiting/);
  assert.deepEqual([prompts(main), archived(main)], [['resume-exporter.md', 'resume-login.md'], []]);
  ok(runlist(two, ['config', 'set', 'handoffs', 'list']));
  ok(save(two, 'totals', 'Totals.', '--separate'));
  assert.deepEqual([prompts(main), archived(main)], [['resume-exporter.md', 'resume-login.md', 'resume-totals.md'], []]);
});

test('a full path is that file, also when the same handoff is in both places', () => {
  const { main, two } = project();
  put(main, 'docs/prompts/resume-x.md', PROMPT('2026-01-01T00:00:00Z', 'Both.'));
  git(main, 'add', 'docs/prompts/resume-x.md');
  git(main, 'commit', '-qm', 'x');
  git(two, 'merge', '-q', 'main');
  const file = path.join(two, 'docs/prompts/resume-x.md');
  assert.match(ok(runlist(two, ['prompts', 'show', file])).stdout, /Both\./);
  for (const args of [['touch', file], ['archive', file]]) ok(runlist(two, args));
  assert.deepEqual([prompts(two), prompts(main)], [[], ['resume-x.md']]);
  // Gone here, and the shared one is the same handoff: its path still means it.
  assert.match(ok(runlist(two, ['use', 'docs/prompts/resume-x.md'])).stdout, /Both\./);
});

test('line endings do not make two handoffs of one', () => {
  const { main, two } = project();
  const source = PROMPT('2026-01-01T00:00:00Z', 'Both.\n\n## Version History\n\n- **2026-01-02T00:00:00Z** Created.');
  put(main, 'docs/prompts/resume-x.md', source);
  put(two, 'docs/prompts/resume-x.md', source.replaceAll('\n', '\r\n'));
  git(two, '-c', 'core.autocrlf=false', 'add', 'docs/prompts/resume-x.md');
  assert.doesNotMatch(ok(runlist(two, ['prompts'])).stdout, /Committed on this branch/);
  assert.match(ok(runlist(two, ['use', 'docs/prompts/resume-x.md'])).stdout, /Both\./);
  assert.notEqual(runlist(two, ['use']).status, 0, 'picked up once');

  const plans = project({ config: null });
  put(plans.main, 'docs/x.md', '---\r\ntype: plan\r\nstatus: active\r\n---\r\n\r\n# X\r\n');
  ok(save(plans.two, 'fresh'));
  assert.ok(!existsSync(path.join(plans.main, 'runlist.config.mjs')));
});

test('an exact name goes before a similar one, in either place', () => {
  const { main, two } = project();
  put(main, 'docs/prompts/job.md', PROMPT('2026-01-01T00:00:00Z', 'Shared job.'));
  put(two, 'docs/prompts/resume-job.md', PROMPT('2026-01-02T00:00:00Z', 'Job here.'));
  put(main, 'docs/prompts/resume-tax.md', PROMPT('2026-01-03T00:00:00Z', 'Shared tax.'));
  put(two, 'docs/prompts/tax.md', PROMPT('2026-01-04T00:00:00Z', 'Tax here.'));
  git(two, 'add', 'docs/prompts/tax.md');
  assert.match(ok(runlist(two, ['prompts', 'show', 'job'])).stdout, /Shared job\./);
  assert.match(ok(runlist(two, ['use', 'job'])).stdout, /Shared job\./);
  assert.match(ok(runlist(two, ['use', 'tax'])).stdout, /Tax here\./);
  assert.match(ok(runlist(two, ['use', 'resume-tax'])).stdout, /Shared tax\./);
  assert.match(ok(runlist(two, ['use', 'resume-job'])).stdout, /Job here\./);
});

test('every command that takes arguments says whether they are files', () => {
  // These run in a handoffs-only project and take something else.
  const none = new Set(['help', 'completions', 'watch', 'query', 'grep', 'model measure', 'model use', 'model cap', 'baton', 'install', 'ship', 'new', 'refs', 'prompts new', 'config get', 'config set',
    'statuses add', 'statuses set', 'statuses remove', 'statuses migrate', 'unpickup', 'release', 'finish', 'sessions changing', 'sessions done']);
  const missing = [];
  for (const command of Object.values(COMMAND_SCHEMA)) for (const entry of command.forms) {
    if (entry.positionals.max === 0 || (entry.planning ?? command.planning)) continue;
    for (const sub of entry.subcommands.length ? entry.subcommands : ['']) {
      const name = `${command.name} ${sub}`.trim();
      if (!none.has(name) && !fileArgsEntry(command.name, sub)) missing.push(name);
    }
  }
  assert.deepEqual(missing, [], 'add each to FILE_ARGS in src/commands.mjs, or here when it takes no file');
});

test('a handoff left by an older runlist is matched only where a file is named', () => {
  const { main, two } = project();
  const leave = name => put(two, `docs/prompts/${name}.md`, PROMPT('2026-01-01T00:00:00Z', `About ${name}.`));
  leave('resume-old');
  ok(runlist(two, ['rename', 'resume-old', 'old']));
  assert.deepEqual(prompts(main), ['old.md']);
  leave('resume-archived');
  ok(runlist(two, ['set', 'archived', 'docs/prompts/old.md']));
  assert.deepEqual([prompts(main), archived(main)], [['resume-archived.md'], ['old.md']]);
  leave('resume-why');
  ok(runlist(two, ['archive', 'resume-why', '--note', 'why']));
  assert.match(readFileSync(path.join(main, 'docs/prompts/archived/resume-why.md'), 'utf8'), /Archived — why$/m);
});

for (const plan of ['docs/plans/x.md', 'docs/design/x.md', 'x.md']) test(`a first save where the project has a plan at ${plan} sets up its own worktree only`, () => {
  const { base, main, one, two } = project({ config: null });
  const PLAN = '---\ntype: plan\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# X\n';
  // Only on another worktree's branch, not merged.
  const three = path.join(base, 'three');
  git(main, 'worktree', 'add', '-q', three, '-b', 'three');
  put(three, plan, PLAN);
  git(main, 'config', 'color.ui', 'always');
  const planner = { env: { RUNLIST_SESSION_ID: 'planner' } };
  ok(runlist(three, ['use', plan], planner));
  const saved = ok(save(two, 'exporter'));
  assert.match(saved.text, /Kept in this worktree: deleting the worktree deletes it\./);
  assert.deepEqual([main, one, three].map(folder => existsSync(path.join(folder, 'runlist.config.mjs'))), [false, false, false]);
  assert.deepEqual([prompts(two), prompts(main)], [['resume-exporter.md'], []]);
  for (const folder of [main, three]) assert.doesNotMatch(ok(runlist(folder, ['plans'])).text, /Planning is off/i);
  assert.match(ok(runlist(three, ['baton', draft('Plan work.')], planner)).text, /x\.md/);
  assert.match(readFileSync(path.join(three, plan), 'utf8'), /^status: active/m);
  // Readable by name until it moves.
  assert.match(ok(runlist(two, ['prompts', 'show', 'exporter'])).stdout, /Work on exporter\./);
  ok(runlist(two, ['show', 'resume-exporter']));
  ok(runlist(two, ['use', '--dry-run', 'resume-exporter']));
  // From its second save on, the handoff is in the main folder.
  ok(save(two, 'exporter', 'Newer.', '--replace'));
  assert.deepEqual([prompts(two), prompts(main).filter(name => name.includes('exporter'))], [[], ['resume-exporter.md']]);
  assert.ok(!existsSync(path.join(main, 'runlist.config.mjs')));
  assert.match(ok(runlist(two, ['use'])).stdout, /Newer\./);
});

test('work written under Version History is not taken for history', () => {
  const { main, two } = project();
  const text = 'Work k.\n\n## Version History\n\n- **2026-01-02T00:00:00Z** Created.\n';
  put(main, 'docs/prompts/resume-k.md', PROMPT('2026-01-01T00:00:00Z', text));
  put(two, 'docs/prompts/resume-k.md', PROMPT('2026-01-01T00:00:00Z', `${text}\n### Next\n\nOnly here.\n`));
  assert.match(ok(runlist(two, ['use'])).stdout, /Only here\./);
});

test('only the arguments that name files are matched to a committed handoff', () => {
  const { main, two } = project();
  for (const name of ['resume-cloud', 'resume-archived']) put(two, `docs/prompts/${name}.md`, PROMPT('2026-01-01T00:00:00Z', `About ${name}.`));
  git(two, 'add', 'docs/prompts');
  ok(save(two, 'mine'));
  ok(runlist(two, ['rename', 'resume-mine', 'cloud']));
  assert.deepEqual(prompts(main), ['cloud.md'], 'the new name is not a file');
  ok(runlist(two, ['set', 'archived', 'docs/prompts/cloud.md']));
  assert.deepEqual(archived(main), ['cloud.md'], 'nor is the status');
  assert.doesNotMatch(runlist(two, ['show', 'resume-cloud', '--section', 'Resume', '--from', '9']).stderr, /Name them in separate commands/, 'nor is a flag\'s value');
  ok(runlist(two, ['rename', 'resume-cloud', 'cloud']));
  assert.ok(prompts(two).includes('cloud.md'));
});

test('a copy of a handoff finished elsewhere is not offered again', () => {
  const { main, two } = project();
  put(main, 'docs/prompts/resume-k.md', PROMPT('2026-01-01T00:00:00Z', 'Work k.'));
  put(two, 'docs/prompts/resume-k.md', PROMPT('2026-01-01T00:00:00Z', 'Work k.'));
  ok(runlist(main, ['archive', 'resume-k', '--note', 'done it']));
  assert.doesNotMatch(ok(runlist(two, ['prompts'])).stdout, /resume-k/);
  assert.notEqual(runlist(two, ['use']).status, 0);
});

test('an edited copy is a handoff of its own', () => {
  const { main, two } = project();
  const long = 'Same start. '.repeat(60);
  put(main, 'docs/prompts/resume-long.md', PROMPT('2026-01-01T00:00:00Z', `${long}First end.`));
  put(two, 'docs/prompts/resume-long.md', PROMPT('2026-01-01T00:00:00Z', `${long}Second end.`));
  assert.match(ok(runlist(two, ['prompts'])).stdout, /Saved in this worktree by an older runlist: resume-long\./);
  assert.match(ok(runlist(two, ['use'])).stdout, /Second end\./);
  assert.deepEqual(prompts(main), ['resume-long.md']);
});

test('setup in a worktree of a planning project works as it did', () => {
  const { one } = project({ config: "export const root = 'docs';\n", commit: false });
  ok(runlist(one, ['setup', '--dry-run']));
});

test('another folder where a deleted worktree was is not that worktree', () => {
  const { main, two } = project();
  ok(save(two, 'exporter'));
  rmSync(two, { recursive: true });
  mkdirSync(two);
  assert.match(ok(runlist(main, ['prompts'])).stdout, /branch two, worktree deleted/);
});

test('config set from a worktree changes the config that applies, and names it', () => {
  const shared = project();
  const changed = ok(runlist(shared.two, ['config', 'set', 'handoffs', 'list']));
  assert.ok(changed.stdout.includes(`Config path: ${path.join(shared.main, 'runlist.config.mjs')}`), changed.stdout);
  assert.match(readFileSync(path.join(shared.main, 'runlist.config.mjs'), 'utf8'), /maxPrompts = null;/);
  assert.match(readFileSync(path.join(shared.two, 'runlist.config.mjs'), 'utf8'), /handoffs = 'single'/, "the worktree's own copy is left alone");

  const own = project({ config: null });
  writeFileSync(path.join(own.two, 'runlist.config.mjs'), "export const mode = 'handoffs';\nexport const root = 'docs/prompts';\nexport const promptTracking = 'untracked';\nexport const handoffs = 'single';\n");
  // Reached through a linked folder, as a temporary folder is on a Mac.
  const alias = path.join(own.base, 'alias');
  symlinkSync(own.base, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok(ok(runlist(path.join(alias, 'two'), ['config', 'set', 'handoffs', 'list'])).stdout.includes(path.join('two', 'runlist.config.mjs')));
  assert.match(readFileSync(path.join(own.two, 'runlist.config.mjs'), 'utf8'), /maxPrompts = null;/);
  assert.ok(!existsSync(path.join(own.main, 'runlist.config.mjs')));
});

test('a save that stays in the worktree says that deleting it deletes the handoff', () => {
  const { base, main, two } = project();
  const bare = path.join(base, 'bare.git');
  git(base, 'clone', '-q', '--bare', main, bare);
  const copy = path.join(base, 'copy');
  git(bare, 'worktree', 'add', '-q', copy, '-b', 'copy');
  assert.match(ok(save(copy, 'exporter')).stderr, /Kept in this worktree: deleting the worktree deletes it\./);
  assert.doesNotMatch(ok(save(two, 'exporter')).stderr, /Kept in this worktree/);
  assert.doesNotMatch(ok(save(main, 'base')).stderr, /Kept in/);
});

for (const branch of ['1234', 'true', 'null', '1e3']) test(`branch ${branch} reads back as a name`, () => {
  const { main, two } = project();
  git(two, 'checkout', '-q', '-b', branch);
  ok(save(two, 'odd'));
  assert.ok(ok(runlist(main, ['use'])).stdout.startsWith(`This work is on branch ${branch}, in `));
});

test('a worktree without a branch says so', () => {
  const { main, two } = project();
  git(two, 'checkout', '-q', '--detach');
  assert.match(ok(save(two, 'loose')).stderr, /Saved your place: loose \(this worktree\)/);
  assert.match(ok(runlist(main, ['prompts'])).stdout, /resume-loose .*a worktree without a branch/);
  assert.ok(ok(runlist(main, ['use'])).stdout.startsWith(`This work is in a worktree without a branch, in ${two}.`));
});

test('Git\'s answer counts when a sandbox adds an error to it', () => {
  const { main } = project();
  const run = (...args) => ({ ...spawnSync(...args), error: Object.assign(new Error('spawnSync git EPERM'), { code: 'EPERM' }) });
  assert.equal(verifyGitWorktree(main, main, run).refusal, undefined);
  assert.match(verifyGitWorktree(main, main, () => ({ status: null, error: new Error('spawnSync git ENOENT') })).refusal, /Could not run git/);
});

test('a branch name with special characters reads back whole', () => {
  const { main, two } = project();
  git(two, 'checkout', '-q', '-b', "odd/$&-it's#1");
  ok(save(two, 'odd'));
  assert.match(ok(runlist(main, ['use'])).stdout, /^This work is on branch odd\/\$&-it's#1, in /);
});

test('a draft started in a worktree stays out of it, and saves as that worktree\'s handoff', () => {
  const { main, one, two } = project();
  ok(save(one, 'login'));
  const out = JSON.parse(ok(runlist(two, ['baton', '--start', 'exporter', '--json'])).stdout);
  assert.equal(out.refreshes, null, 'another worktree\'s handoff is not this one\'s to refresh');
  assert.equal(git(two, 'status', '--porcelain'), '');
  assert.deepEqual(prompts(main), ['resume-login.md']);
  writeFileSync(out.draft, readFileSync(out.draft, 'utf8').replace(/^#(?: .*)?$/m, '# Exporter').replace(/^Next:.*$/m, 'Next: Go on.').replace(/^(## .+)$/gm, '$1\n\nNone.'));
  ok(runlist(two, ['baton', 'exporter', `@${out.draft}`]));
  assert.ok(!existsSync(out.draft));
  assert.deepEqual(prompts(main), ['resume-exporter.md', 'resume-login.md']);
  const taken = runlist(two, ['baton', '--start', 'login']);
  assert.notEqual(taken.status, 0);
  assert.match(taken.stderr, /waiting from another checkout/);
});

test('the desktop app cannot put a handoff in a worktree: it has no way to create one', async () => {
  const { main, two } = project();
  writeFileSync(path.join(main, '.git', 'info', 'exclude'), '.runlist/\n');
  const app = createCheckoutService({ config: await resolveConfig(two) });
  try {
    assert.deepEqual((await app.request({ method: 'GET' }, '/api/create')).templates, []);
    for (const [template, status, folder] of [['prompt', 'pending', 'docs/prompts'], ['prompt', 'pending', 'docs'], ['doc', 'active', 'docs/prompts']]) {
      const request = { template, status, folder, title: 'Login', filename: 'resume-login.md', body: 'Next: login.', operationId: randomUUID() };
      await assert.rejects(async () => app.request({ method: 'POST' }, '/api/create/preview', request), { code: template === 'prompt' ? 'invalid-template' : 'planning-off' });
    }
  } finally { await app.close(); }
  assert.deepEqual([prompts(two), prompts(main)], [[], []]);
});
