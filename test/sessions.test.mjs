import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { editedFiles, namedFiles, readSessionLogs, recordToolCall } from '../src/session-log.mjs';
import { claudeSessions, surveySessions } from '../src/sessions.mjs';
import { SESSION_ID_VARIABLES } from '../src/util.mjs';

const bin = fileURLToPath(new URL('../bin/runlist.mjs', import.meta.url));
const HOUR = 60 * 60 * 1000;

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function project(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'runlist-sessions-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  mkdirSync(path.join(root, 'src'));
  mkdirSync(path.join(root, 'docs'));
  writeFileSync(path.join(root, 'runlist.config.mjs'), "export const root = 'docs';\n");
  writeFileSync(path.join(root, '.gitignore'), '.runlist/\n');
  for (const name of ['a', 'b', 'c']) writeFileSync(path.join(root, 'src', `${name}.js`), `${name}\n`);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'start');
  return { root, config: { configFound: true, repoRoot: root } };
}

const claude = (id, pid = process.pid) => ({ CLAUDE_CODE_SESSION_ID: id, CLAUDE_PID: String(pid) });
const codex = id => ({ CODEX_THREAD_ID: id });
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const edit = (root, file, extra = {}) => ({ tool_name: 'Edit', cwd: root, tool_input: { file_path: path.join(root, file) }, ...extra });
const bash = (root, command, extra = {}) => ({ tool_name: 'Bash', cwd: root, tool_input: { command }, ...extra });
const change = (root, file, text = 'changed\n') => appendFileSync(path.join(root, file), text);
const survey = (config, options = {}) => surveySessions(config, { sessionId: null, running: [], claims: [], ...options });
const files = (result, id) => result.sessions.find(session => session.ids.includes(id))?.files.map(file => file.path) ?? null;
// A file made just before a command runs is as new as one the command made.
const settleClock = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
const later = (ms = 3000) => new Date(Date.now() + ms);

test('each uncommitted file is listed under the session that edited it, and the rest are unclaimed', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('one') });
  recordToolCall(edit(root, 'src/b.js'), config, { env: codex('two') });
  for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) change(root, file);
  const result = survey(config);
  assert.deepEqual(files(result, 'one'), ['src/a.js']);
  assert.deepEqual(files(result, 'two'), ['src/b.js']);
  assert.deepEqual(result.unclaimed, ['src/c.js']);
  assert.equal(result.changed, 3);
});

test('an edit that changed nothing is not listed', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('one') });
  assert.deepEqual(files(survey(config), 'one'), []);
});

test('a file two sessions edited is shared', (t) => {
  const { root, config } = project(t);
  for (const id of ['one', 'two']) recordToolCall(edit(root, 'src/a.js'), config, { env: codex(id) });
  change(root, 'src/a.js');
  const { sessions } = survey(config);
  assert.deepEqual(sessions.find(item => item.sessionId === 'one').files[0].sharedWith, ['two']);
  assert.deepEqual(sessions.find(item => item.sessionId === 'two').files[0].sharedWith, ['one']);
});

test('after a commit only the session that edited the file since holds it', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('one'), now: new Date(Date.now() - 2 * HOUR) });
  change(root, 'src/a.js');
  git(root, 'commit', '-qam', 'one is done');
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('two'), now: later() });
  change(root, 'src/a.js');
  const result = survey(config);
  assert.deepEqual(files(result, 'one'), []);
  assert.deepEqual(files(result, 'two'), ['src/a.js']);
});

test('what is left after someone commits only their own lines is a maybe, not unclaimed', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('one'), now: new Date(Date.now() - 2 * HOUR) });
  change(root, 'src/a.js', 'staged\n');
  git(root, 'add', 'src/a.js');
  change(root, 'src/a.js', 'left\n');
  git(root, 'commit', '-qm', 'part of it');
  const result = survey(config);
  assert.equal(result.sessions[0].files[0].certain, false);
  assert.deepEqual(result.unclaimed, []);
});

test('renamed, deleted, new and oddly named files are found', (t) => {
  const { root, config } = project(t);
  const odd = 'src/é space.js';
  for (const file of ['src/a.js', 'src/b.js', odd]) recordToolCall(edit(root, file), config, { env: codex('one') });
  git(root, 'mv', 'src/a.js', 'src/moved.js');
  rmSync(path.join(root, 'src/b.js'));
  writeFileSync(path.join(root, odd), 'new\n');
  assert.deepEqual(files(survey(config), 'one').sort(), ['src/b.js', 'src/moved.js', odd].sort());
});

test('a repository with no commit yet, and a folder without Git', (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'runlist-sessions-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { configFound: true, repoRoot: root };
  writeFileSync(path.join(root, 'a.js'), 'a\n');
  recordToolCall(edit(root, 'a.js'), config, { env: codex('one') });
  assert.equal(survey(config).git, false);
  git(root, 'init', '-q');
  assert.deepEqual(files(survey(config), 'one'), ['a.js']);
});

test('live, ended and unknown sessions are told apart', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: claude('alive') });
  recordToolCall(edit(root, 'src/b.js'), config, { env: claude('gone', deadPid()) });
  recordToolCall(edit(root, 'src/c.js'), config, { env: codex('unsure') });
  const states = Object.fromEntries(survey(config).sessions.map(session => [session.sessionId, session.state]));
  assert.deepEqual(states, { alive: 'live', gone: 'ended', unsure: 'unknown' });
});

test('a cleared conversation keeps its files, and OpenCode sessions in one process stay apart', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: claude('before'), now: new Date(Date.now() - 1000) });
  recordToolCall(edit(root, 'src/b.js'), config, { env: claude('after') });
  for (const id of ['x', 'y']) recordToolCall(edit(root, 'src/c.js'), config, { env: { RUNLIST_SESSION_ID: id, OPENCODE_PID: String(process.pid) } });
  for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) change(root, file);
  const result = survey(config, { sessionId: 'after' });
  assert.equal(result.sessions.length, 3);
  const mine = result.sessions.find(session => session.you);
  assert.equal(mine.sessionId, 'after');
  assert.deepEqual(mine.files.map(file => file.path).sort(), ['src/a.js', 'src/b.js']);
});

test('a resumed session is judged by its newest process', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: claude('same', deadPid()), now: new Date(Date.now() - HOUR) });
  assert.equal(survey(config).sessions[0].state, 'ended');
  recordToolCall(edit(root, 'src/a.js'), config, { env: claude('same') });
  assert.equal(survey(config).sessions[0].state, 'live');
});

test('a file a shell command named and changed is recorded, and one it only read is not', (t) => {
  const { root, config } = project(t);
  const env = codex('one');
  settleClock();
  recordToolCall(bash(root, "cat src/b.js; python3 - <<'X'\nopen('src/a.js', 'a').write('x')\nopen('src/new.js', 'w')\nX\nrm src/c.js"), config, { env });
  change(root, 'src/a.js');
  writeFileSync(path.join(root, 'src/new.js'), 'new\n');
  rmSync(path.join(root, 'src/c.js'));
  const expected = ['src/a.js', 'src/c.js', 'src/new.js'];
  assert.deepEqual(files(survey(config), 'one').sort(), expected, 'read before the session makes another call');
  recordToolCall({ tool_name: 'Read', cwd: root, tool_input: {} }, config, { env, now: later() });
  assert.deepEqual(files(survey(config), 'one').sort(), expected);
  change(root, 'src/b.js');
  assert.deepEqual(survey(config).unclaimed, ['src/b.js'], 'a change after the command is not its own');
});

test('a command in another folder of the checkout, and calls sent together', (t) => {
  const { root, config } = project(t);
  const env = codex('one');
  settleClock();
  const now = new Date();
  recordToolCall(bash(root, 'cd src && sed -i s/a/b/ a.js'), config, { env, now });
  recordToolCall(bash(root, 'ls'), config, { env, now: new Date(now.getTime() + 100) });
  change(root, 'src/a.js');
  recordToolCall(bash(root, 'ls'), config, { env, now: later() });
  assert.deepEqual([...readSessionLogs(config, { settle: false })[0].edits.keys()], [path.join(root, 'src/a.js')]);
});

test("another session's edit during a command that names the file stays that session's", (t) => {
  const { root, config } = project(t);
  recordToolCall(bash(root, 'node fix.js src/a.js'), config, { env: codex('tester') });
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('editor') });
  change(root, 'src/a.js');
  recordToolCall(bash(root, 'ls'), config, { env: codex('tester'), now: later() });
  const result = survey(config);
  assert.deepEqual(files(result, 'editor'), ['src/a.js']);
  assert.deepEqual(files(result, 'tester') ?? [], []);
});

test('a file only read, tested or committed is never credited, whoever changes it next', (t) => {
  const { root, config } = project(t);
  settleClock();
  const reads = ['cat src/a.js', 'grep -n x src/a.js 2>/dev/null | head -5', 'sed -n 1,5p src/a.js', 'npm test src/a.js', 'node --test src/a.js 2>&1', 'git diff src/a.js',
    'cd src && git -C . add a.js && git commit -m x a.js', 'FOO=1 wc -l src/a.js', 'find src/a.js -name x'];
  reads.forEach((command, i) => recordToolCall(bash(root, command), config, { env: codex(`reader-${i}`) }));
  change(root, 'src/a.js'); // another session's script, which names nothing
  reads.forEach((_, i) => recordToolCall(bash(root, 'ls'), config, { env: codex(`reader-${i}`), now: later() }));
  assert.deepEqual(survey(config).unclaimed, ['src/a.js']);
  const writes = ['sed -i s/a/b/ src/b.js', 'cat x > src/b.js', "perl -pi -e 's/a/b/' src/b.js", 'find src/b.js -exec rm {} +', 'git checkout -- src/b.js', 'node fix.js src/b.js', 'ls; tee src/b.js'];
  for (const command of writes) assert.deepEqual(namedFiles(command, [root], () => true).present, [path.join(root, 'src/b.js')], command);
});

test('a script that keeps its folder apart from the file name is followed', (t) => {
  const { root } = project(t);
  const named = command => namedFiles(command, [root], file => file.startsWith(root + path.sep));
  const script = "python3 - <<'X'\nR = 'src/'\nfor name in ('a.js', 'new.js'):\n    edit(R + name)\nX";
  assert.deepEqual(named(script), { present: [path.join(root, 'src/a.js')], missing: [path.join(root, 'a.js'), path.join(root, 'new.js')] });
  assert.deepEqual(named('ls src/; node fix.js a.js').present, [], 'a folder that was only listed does not count');
});

test('a file deleted long after the command that named it is not credited', async (t) => {
  const { root, config } = project(t);
  recordToolCall(bash(root, 'node fix.js src/a.js'), config, { env: codex('one'), now: new Date(Date.now() - HOUR) });
  rmSync(path.join(root, 'src/a.js'));
  assert.deepEqual(survey(config).unclaimed, ['src/a.js']);
});

test('a very long log still settles, and says its session again', (t) => {
  const { root, config } = project(t);
  const env = codex('one');
  recordToolCall(edit(root, 'src/a.js'), config, { env });
  const file = path.join(root, '.runlist/sessions/one.jsonl');
  appendFileSync(file, `${JSON.stringify({ t: 'done', at: new Date().toISOString(), run: 'x'.repeat(60) })}\n`.repeat(2000));
  settleClock();
  recordToolCall(bash(root, 'sed -i s/b/c/ src/b.js'), config, { env });
  change(root, 'src/b.js');
  recordToolCall(bash(root, 'ls'), config, { env, now: later() });
  const [log] = readSessionLogs(config);
  assert.equal(log.sessionId, 'one');
  assert.deepEqual([...log.edits.keys()].map(name => path.basename(name)), ['a.js', 'b.js']);
  assert.deepEqual([...log.inferred].map(name => path.basename(name)), ['b.js']);
});

test('no command is kept, nor a password in it', (t) => {
  const { root, config } = project(t);
  recordToolCall(bash(root, 'TOKEN=hunter2.secret PASSWORD=hunter3.js node fix.js src/a.js hunter4.word https://me:hunter5.js@host/x'), config, { env: codex('one') });
  const dir = path.join(root, '.runlist/sessions');
  assert.doesNotMatch(readdirSync(dir).map(name => readFileSync(path.join(dir, name), 'utf8')).join(''), /hunter|node fix/);
});

test('files outside the checkout, in .git and in local state are left out, and damaged lines are skipped', (t) => {
  const { root, config } = project(t);
  const env = codex('one');
  for (const file of ['../elsewhere.js', '.git/config', '.runlist/x.json']) recordToolCall(edit(root, file), config, { env });
  assert.equal(existsSync(path.join(root, '.runlist/sessions')), false);
  recordToolCall(edit(root, 'src/a.js'), config, { env });
  appendFileSync(path.join(root, '.runlist/sessions/one.jsonl'), '{"t":"edit","at":"20\nnull\n[]\n');
  recordToolCall(edit(root, 'src/b.js'), config, { env });
  assert.deepEqual([...readSessionLogs(config)[0].edits.keys()].map(file => path.basename(file)), ['a.js', 'b.js']);
});

test('patch files, including a move, and a session id that is no file name', (t) => {
  const { root, config } = project(t);
  const patch = '*** Begin Patch\n*** Update File: src/a.js\n*** Move to: src/z.js\n@@\n-a\n+b\n*** Add File: src/n.js\n+n\n*** Delete File: src/b.js\n*** End Patch';
  assert.deepEqual(editedFiles({ tool_name: 'apply_patch', cwd: root, tool_input: { command: patch } }).map(file => path.relative(root, file).split(path.sep).join('/')),
    ['src/a.js', 'src/z.js', 'src/n.js', 'src/b.js']);
  recordToolCall(edit(root, 'src/a.js'), config, { env: { OPENCODE_PID: '12' } });
  assert.match(readdirSync(path.join(root, '.runlist/sessions'))[0], /^id-[0-9a-f]{32}\.jsonl$/);
  assert.equal(readSessionLogs(config)[0].sessionId, 'opencode:12');
});

test('names and activity come from Claude Code, also for a session that has edited nothing', (t) => {
  const { root, config } = project(t);
  const nested = path.join(root, 'nested');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  recordToolCall(edit(root, 'src/a.js'), config, { env: claude('one') });
  const running = [
    { sessionId: 'one', name: 'Writer', status: 'busy', cwd: root, pid: process.pid },
    { sessionId: 'two', name: 'Reader', status: 'idle', cwd: path.join(root, 'src'), pid: 1 },
    { sessionId: 'three', name: 'Other project', cwd: nested, pid: 1 },
    { sessionId: 'four', name: 'Elsewhere', cwd: tmpdir(), pid: 1 },
  ];
  assert.deepEqual(survey(config, { running }).sessions.map(session => [session.name, session.activity]), [['Writer', 'busy'], ['Reader', 'idle']]);
  assert.deepEqual(claudeSessions({ run: () => ({ stdout: 'not json' }) }), []);
  assert.deepEqual(claudeSessions({ run: () => { throw new Error('ENOENT'); } }), []);
});

// The command line, with no real `claude` to ask.
function cli(root, args, { env = {}, input = '' } = {}) {
  const clean = { ...process.env };
  for (const name of [...SESSION_ID_VARIABLES, 'CLAUDE_PID', 'RUNLIST_SESSION_PID', 'RUNLIST_GUARD']) delete clean[name];
  const gitDir = path.dirname(spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0]);
  return spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8', input, env: { ...clean, PATH: gitDir, Path: gitDir, ...env } });
}

test('the guard records an allowed edit, not a refused one or a dry run', (t) => {
  const { root } = project(t);
  const doc = path.join(root, 'docs/plan.md');
  writeFileSync(doc, '---\ntype: plan\nstatus: active\n---\n# Plan\n');
  const env = codex('one');
  const guard = (payload, ...args) => cli(root, ['guard', ...args], { env, input: JSON.stringify(payload) });
  const refused = guard({ tool_name: 'Edit', cwd: root, tool_input: { file_path: doc, old_string: 'status: active', new_string: 'status: paused' } });
  assert.match(refused.stdout, /"deny"/);
  guard(edit(root, 'src/a.js'), '--dry-run');
  assert.equal(existsSync(path.join(root, '.runlist/sessions')), false);
  assert.equal(guard(edit(root, 'src/a.js')).stdout, '{}\n');
  assert.equal(existsSync(path.join(root, '.runlist/sessions/one.jsonl')), true);
});

test('--mine prints paths Git can take and names shared files on stderr', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('one') });
  for (const id of ['one', 'two']) recordToolCall(edit(root, 'src/b.js'), config, { env: codex(id) });
  for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) change(root, file);
  const mine = cli(path.join(root, 'src'), ['sessions', '--mine'], { env: codex('one') });
  assert.equal(mine.stdout, 'a.js\n');
  assert.match(mine.stderr, /Not listed: src\/b\.js was also edited by Codex two/);
  assert.deepEqual(JSON.parse(cli(root, ['sessions', '--mine', '--json'], { env: codex('one') }).stdout).files, ['src/a.js']);
  assert.notEqual(cli(root, ['sessions', '--mine']).status, 0);
});

test('--file says who changed a file, and the list names everyone', (t) => {
  const { root, config } = project(t);
  recordToolCall(edit(root, 'src/a.js'), config, { env: codex('one') });
  change(root, 'src/a.js');
  change(root, 'src/c.js');
  assert.match(cli(root, ['sessions', '--file', 'src/a.js']).stdout, /uncommitted changes\n {2}Codex one \[may have ended\] edited it just now/);
  assert.match(cli(root, ['sessions', '--file', 'src/c.js']).stdout, /Unclaimed/);
  assert.match(cli(root, ['sessions', '--file', 'src/b.js']).stdout, /no uncommitted changes/);
  assert.notEqual(cli(root, ['sessions', '--file', '../x']).status, 0);
  const list = cli(root, ['sessions'], { env: codex('one') }).stdout;
  assert.match(list, /Codex one \(this session\)/);
  assert.match(list, /Unclaimed[^]*src\/c\.js/);
  assert.equal(JSON.parse(cli(root, ['sessions', '--json']).stdout).sessions[0].files[0].path, 'src/a.js');
});

test('a log unused for 14 days goes, unless it explains a changed file', (t) => {
  const { root, config } = project(t);
  const old = new Date(Date.now() - 15 * 24 * HOUR);
  for (const [id, file] of [['idle', 'src/a.js'], ['left', 'src/b.js']]) {
    recordToolCall(edit(root, file), config, { env: claude(id, deadPid()), now: old });
    utimesSync(path.join(root, `.runlist/sessions/${id}.jsonl`), old, old);
  }
  recordToolCall(edit(root, 'src/a.js'), config, { env: claude('new', deadPid()) });
  change(root, 'src/b.js');
  const names = () => readdirSync(path.join(root, '.runlist/sessions')).sort();
  cli(root, ['sessions', '--dry-run']);
  assert.deepEqual(names(), ['idle.jsonl', 'left.jsonl', 'new.jsonl']);
  cli(root, ['sessions']);
  assert.deepEqual(names(), ['left.jsonl', 'new.jsonl']);
});

test('hooks that run at once for one session lose nothing', async (t) => {
  const { root, config } = project(t);
  const count = 8;
  await Promise.all(Array.from({ length: count }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'guard'], { cwd: root, env: { ...process.env, ...codex('one'), RUNLIST_SESSION_ID: 'one' }, stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('exit', resolve);
    child.stdin.end(JSON.stringify(edit(root, `src/f${i}.js`)));
  })));
  assert.equal(readSessionLogs(config)[0].edits.size, count);
});
