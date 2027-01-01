import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readChanging } from '../src/changing.mjs';
import { recordToolCall } from '../src/session-log.mjs';
import { surveySessions } from '../src/sessions.mjs';
import { evaluateSharedCheckout } from '../src/shared-checkout.mjs';
import { SESSION_ID_VARIABLES } from '../src/util.mjs';

const bin = fileURLToPath(new URL('../bin/runlist.mjs', import.meta.url));
const codex = id => ({ CODEX_THREAD_ID: id });
const claude = (id, pid = process.pid) => ({ CLAUDE_CODE_SESSION_ID: id, CLAUDE_PID: String(pid) });
const tick = (ms = 60) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function project(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'runlist-changing-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  for (const dir of ['app/deep', 'lib', 'docs']) mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, 'runlist.config.mjs'), "export const root = 'docs';\n");
  writeFileSync(path.join(root, '.gitignore'), '.runlist/\n');
  for (const file of ['app/a.js', 'app/b.js', 'app/deep/c.js', 'lib/d.js']) writeFileSync(path.join(root, file), 'x\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'start');
  const config = { configFound: true, repoRoot: root };
  const env = (extra) => {
    const clean = { ...process.env, ...extra };
    for (const name of [...SESSION_ID_VARIABLES, 'CLAUDE_PID', 'OPENCODE_PID', 'RUNLIST_SESSION_PID', 'DOTMD_SESSION_PID', 'RUNLIST_GUARD']) if (!(name in extra)) delete clean[name];
    return clean;
  };
  const run = (who, args, { cwd = root } = {}) => spawnSync(process.execPath, [bin, 'sessions', ...args], { cwd, encoding: 'utf8', env: env(who) });
  const ok = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return result.stdout; };
  const script = (...files) => { tick(); for (const file of files) appendFileSync(path.join(root, file), 'script\n'); };
  const edit = (who, file) => { recordToolCall({ tool_name: 'Edit', cwd: root, tool_input: { file_path: path.join(root, file) } }, config, { env: who }); appendFileSync(path.join(root, file), 'edit\n'); };
  const ask = (who, payload, extra = {}) => evaluateSharedCheckout({ cwd: root, ...payload }, config, { env: who, names: () => [], ...extra });
  const open = (who, file, extra = {}) => ask(who, { tool_name: 'Read', tool_input: { file_path: path.join(root, file) }, ...extra });
  const bash = (who, command) => ask(who, { tool_name: 'Bash', tool_input: { command } });
  const survey = who => surveySessions(config, { sessionId: who, running: [], claims: [] });
  const likely = id => survey().sessions.find(session => session.ids.includes(id))?.likely.map(file => file.path);
  return { root, config, run, ok, script, edit, ask, open, bash, survey, likely };
}

const me = codex('me');
const them = codex('them');

test('others get one line for the folder, also for a file nothing has changed', (t) => {
  const { ok, open, bash, script } = project(t);
  assert.match(ok(them, ['changing', 'app']), /told that you are changing app .* for 4 hours/);
  const line = open(me, 'app/a.js');
  assert.equal(line.rule, 'others-folder-open');
  assert.equal(line.decision, 'warn');
  assert.match(line.reason, /^Codex them, another session, said it is changing app \(just now\)\. /);
  script('app/b.js', 'app/deep/c.js');
  assert.equal(open(me, 'app/deep/c.js'), null, 'one line for the folder, not one for each file');
  assert.equal(open(me, 'lib/d.js'), null);
  assert.match(bash(codex('third'), "sed -i 's/x/y/' app/a.js").reason, /changing app/);
  assert.equal(open(them, 'app/a.js'), null, 'not to the session that said it');
  assert.equal(open(them, 'app/a.js', { agent_id: 'helper' }), null, 'nor to its own subagent');
  assert.match(open(me, 'app/a.js', { agent_id: 'helper' }).reason, /changing app/, 'another session\'s subagent was not told yet');
});

test('a line about the folder and one about a recorded edit come together', (t) => {
  const { ok, edit, open } = project(t);
  ok(them, ['changing', 'app']);
  edit(them, 'app/a.js');
  const line = open(me, 'app/a.js');
  assert.match(line.reason, /said it is changing app .*another live session, changed app\/a\.js/);
  assert.equal(line.reason.match(/not a task/g).length, 1);
});

test('it still warns when the session has since written far more than a hook reads', (t) => {
  const { root, ok, edit, open } = project(t);
  ok(them, ['changing', 'app']);
  edit(them, 'lib/d.js');
  const log = path.join(root, '.runlist/sessions/them.jsonl');
  appendFileSync(log, `${JSON.stringify({ t: 'done', at: new Date().toISOString(), run: 'x'.repeat(200) })}\n`.repeat(600));
  assert.match(open(me, 'app/a.js').reason, /changing app/);
});

test('files nobody is recorded for are likely that session\'s, from when it said so', (t) => {
  const { ok, run, script, edit, likely, survey } = project(t);
  script('app/a.js');
  tick();
  assert.match(ok(them, ['changing', 'app']), /1 file there was already changed by nobody known/);
  script('app/b.js', 'app/deep/c.js', 'lib/d.js');
  edit(me, 'app/deep/c.js');
  assert.deepEqual(likely('them'), ['app/b.js']);
  assert.deepEqual(survey().unclaimed, ['app/a.js', 'lib/d.js']);
  assert.deepEqual(survey().sessions.find(session => session.ids.includes('me')).files.map(file => file.path), ['app/deep/c.js'], 'a recorded edit stays with who made it');
  assert.match(ok(me, []), /Changing: app \(said just now\)\n {2}Likely theirs[^\n]*\n {4}app\/b\.js/);
  assert.match(ok(me, ['--file', 'app/b.js']), /said just now that it is changing app, and this changed since, so it is likely theirs/);
  const mine = run(them, ['--mine']);
  assert.equal(mine.stdout, '', 'never offered as certainly its own');
  assert.match(mine.stderr, /Not listed: 1 file changed in app since you said/);
  const json = JSON.parse(ok(me, ['--json'])).sessions.find(session => session.sessionId === 'them');
  assert.deepEqual([json.changing[0].path, json.likely[0].path, json.lastEditAt], ['app', 'app/b.js', null]);
});

test('two sessions that name the same folder are credited with nothing there, and each hears of the other', (t) => {
  const { ok, script, likely, survey } = project(t);
  ok(them, ['changing', 'app']);
  script('app/b.js');
  const said = ok(me, ['changing', 'app/deep', 'lib']);
  assert.match(said, /Codex them \[may have ended\] said it is changing app\./);
  assert.doesNotMatch(said, /uncommitted file/, 'app/b.js is outside what this session named');
  script('app/deep/c.js', 'lib/d.js');
  assert.deepEqual([likely('them'), likely('me')], [['app/b.js'], ['lib/d.js']]);
  assert.deepEqual(survey().unclaimed, ['app/deep/c.js']);
  assert.match(ok(me, ['changing', 'app']), /has 1 uncommitted file there: app\/b\.js\./);
});

test('naming a folder later takes nothing from the session that was there first', (t) => {
  const { ok, script, likely, bash } = project(t);
  ok(them, ['changing', 'app']);
  script('app/b.js');
  tick();
  ok(me, ['changing', 'app']);
  assert.deepEqual([likely('them'), likely('me')], [['app/b.js'], []]);
  assert.equal(bash(me, 'git checkout -- app/b.js').decision, 'deny');
  script('app/a.js');
  assert.deepEqual([likely('them'), likely('me')], [['app/b.js'], []], 'changed while both were there');
});

test('an edit committed long ago does not outrank who is changing the folder now', (t) => {
  const { root, config, ok, script, edit, likely, bash, survey } = project(t);
  const settle = () => tick(1100); // a commit's time is a whole second
  edit(me, 'app/b.js');
  settle();
  git(root, 'commit', '-qam', 'mine');
  settle();
  ok(them, ['changing', 'app']);
  script('app/b.js');
  assert.deepEqual(likely('them'), ['app/b.js']);
  assert.deepEqual(survey().sessions.find(session => session.ids.includes('me')).files, []);
  assert.equal(bash(me, 'git add app/b.js').decision, 'deny');

  // Left over after only some lines were committed: still whoever edited it.
  edit(me, 'app/a.js');
  git(root, 'add', 'app/a.js');
  edit(me, 'app/a.js');
  settle();
  git(root, 'commit', '-qm', 'some of it');
  const mine = surveySessions(config, { sessionId: 'me', running: [], claims: [] }).sessions.find(session => session.you);
  assert.deepEqual(mine.files.map(file => file.path), ['app/a.js']);
  assert.deepEqual(likely('them'), ['app/b.js']);
});

test('the reader is told once, however much it does afterwards', (t) => {
  const { root, ok, open, edit } = project(t);
  ok(them, ['changing', 'app']);
  assert.match(open(me, 'app/a.js').reason, /changing app/);
  edit(me, 'lib/d.js');
  appendFileSync(path.join(root, '.runlist/sessions/me.jsonl'), `${JSON.stringify({ t: 'done', at: new Date().toISOString(), run: 'x'.repeat(200) })}\n`.repeat(600));
  assert.equal(open(me, 'app/b.js'), null);
  assert.equal(open(me, 'app/deep/c.js'), null);
});

test('another session is stopped over such a file, and the one that said it still checks once', (t) => {
  const { ok, script, bash } = project(t);
  ok(them, ['changing', 'app']);
  script('app/b.js');
  for (const command of ['git checkout -- app/b.js', 'git add app/b.js', 'git add -A', 'git stash']) {
    const stop = bash(me, command);
    assert.equal(stop?.decision, 'deny', command);
    assert.match(stop.reason, /app\/b\.js \(likely Codex them, just now, in app, which it said it is changing\)/);
  }
  ok(me, ['changing', 'lib']);
  const own = bash(them, 'git add -A');
  assert.equal(own.decision, 'deny');
  assert.match(own.reason, /Changed in app since you said you are changing it, but nobody is recorded: app\/b\.js\./);
  assert.doesNotMatch(own.reason, /Unclaimed|sessions changing/);
  assert.equal(bash(them, 'git add -A').decision, 'allow');
  assert.equal(bash(them, 'git commit -m x'), null);
});

test('it ends with done, with the session, and after 4 hours', (t) => {
  const { root, config, ok, run, open } = project(t);
  ok(them, ['changing', 'app', 'lib']);
  assert.match(ok(them, ['done', 'lib']), /No longer telling other sessions that you are changing lib\./);
  assert.equal(open(me, 'lib/d.js'), null);
  const wrong = run(them, ['done', 'docs']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /docs is not marked.*Marked: app\./);
  ok(them, ['done']);
  assert.equal(open(me, 'app/a.js'), null);
  assert.match(ok(them, ['done']), /Nothing was marked/);

  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  ok(claude('gone', gone), ['changing', 'app']);
  assert.equal(readChanging(config).length, 1);
  assert.equal(open(me, 'app/a.js'), null, 'its process is over');

  ok(them, ['changing', 'app']);
  const file = path.join(root, '.runlist/sessions/changing/them.jsonl');
  const event = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1));
  assert.ok(Math.abs(event.until - Date.now() - 4 * 3600_000) < 60_000);
  writeFileSync(file, `${JSON.stringify({ ...event, at: new Date(Date.now() - 5 * 3600_000).toISOString(), until: Date.now() - 3600_000 })}\nnot json\n`);
  assert.equal(open(me, 'app/a.js'), null);
  const old = new Date(Date.now() - 25 * 3600_000);
  utimesSync(file, old, old);
  ok(me, ['--dry-run']);
  assert.ok(existsSync(file));
  ok(me, []);
  assert.ok(!existsSync(file));
});

test('saying it again keeps its start, and a cleared conversation keeps what it said', (t) => {
  const { config, ok, open } = project(t);
  ok(claude('before'), ['changing', 'app']);
  const [{ folders: [first] }] = readChanging(config);
  tick();
  ok(claude('before'), ['changing', 'app']);
  const [{ folders: [second] }] = readChanging(config);
  assert.equal(second.since, first.since);
  assert.ok(second.until > first.until);
  assert.equal(open(claude('after'), 'app/a.js'), null, 'the same process with a new id');
  assert.match(open(me, 'app/a.js').reason, /changing app/);
  ok(claude('after'), ['done']);
  assert.deepEqual(readChanging(config), []);
});

test('what cannot be named is refused, and a dry run says without doing', (t) => {
  const { root, config, run, ok } = project(t);
  for (const [args, pattern] of [[['changing', '.'], /whole checkout/], [['changing', '..'], /outside this checkout/], [['changing', 'nope'], /is not there/], [['changing'], /changing/], [['changing', 'app', 'nope'], /is not there/]]) {
    const result = run(me, args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, pattern);
  }
  assert.deepEqual(JSON.parse(ok(codex('flag-first'), ['--json', 'changing', 'app', '--dry-run'])).changing, ['app']);
  assert.match(run({}, ['changing', 'app']).stderr, /No agent session here/);
  assert.match(ok(me, ['changing', 'app', '--dry-run']), /\[dry-run\] Would tell/);
  assert.deepEqual(readChanging(config), []);
  assert.ok(!existsSync(path.join(root, '.runlist/sessions/changing')));
});

test('a folder is found from below it and through a link, and a path with a space is kept', { skip: process.platform === 'win32' }, (t) => {
  const { root, config, ok, open } = project(t);
  symlinkSync(path.join(root, 'app'), path.join(root, 'linked'));
  ok(them, ['changing', '../linked/deep'], { cwd: path.join(root, 'lib') });
  assert.equal(readChanging(config)[0].folders[0].path, path.join(root, 'app/deep'));
  assert.match(open(me, 'linked/deep/c.js').reason, /changing app\/deep/);
  mkdirSync(path.join(root, 'two words'));
  ok(them, ['changing', 'two words']);
  writeFileSync(path.join(root, 'two words/new.js'), 'x\n');
  assert.match(open(me, 'two words/new.js').reason, /changing two words/);
});

test('a linked worktree has its own files, and damaged or foreign notes are skipped', (t) => {
  const { root, config, ok, open } = project(t);
  const tree = `${root}-tree`;
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  git(root, 'worktree', 'add', '-q', tree);
  ok(them, ['changing', 'app'], { cwd: tree });
  assert.equal(open(me, 'app/a.js'), null, 'the same path in another checkout is another file');
  const other = evaluateSharedCheckout({ cwd: tree, tool_name: 'Read', tool_input: { file_path: path.join(tree, 'app/a.js') } }, { configFound: true, repoRoot: realpathSync(tree) }, { env: me, names: () => [] });
  assert.match(other.reason, /changing app/);
  const dir = path.join(root, '.runlist/sessions/changing');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'bad.jsonl'), '{"t":"changing","at":"2026-01-01T00:00:00Z","sid":"bad","paths":"app","until":9999999999999}\n{"t":"changing"\n[]\n');
  assert.deepEqual(readChanging(config), []);
  assert.deepEqual(readdirSync(dir), ['bad.jsonl']);
});

test('the setting that turns off lines and stops turns these off too', (t) => {
  const { root, ok } = project(t);
  ok(them, ['changing', 'app']);
  const payload = { cwd: root, tool_name: 'Read', tool_input: { file_path: path.join(root, 'app/a.js') } };
  assert.equal(evaluateSharedCheckout(payload, { configFound: true, repoRoot: root, guard: { sessions: false } }, { env: me, names: () => [] }), null);
});
