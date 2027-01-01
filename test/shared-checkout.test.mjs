import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { recordToolCall } from '../src/session-log.mjs';
import { evaluateSharedCheckout, gitEffect } from '../src/shared-checkout.mjs';
import { parseGit, shellTokens } from '../src/guard.mjs';

const bin = fileURLToPath(new URL('../bin/runlist.mjs', import.meta.url));

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// Two live sessions: `me` and `them`. Codex ids, which count as active for an hour.
function project(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'runlist-shared-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  for (const dir of ['src', 'docs']) mkdirSync(path.join(root, dir));
  writeFileSync(path.join(root, 'runlist.config.mjs'), "export const root = 'docs';\n");
  writeFileSync(path.join(root, '.gitignore'), '.runlist/\n');
  for (const name of ['mine', 'theirs', 'both', 'nobody', 'clean']) writeFileSync(path.join(root, 'src', `${name}.js`), 'x\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'start');
  const config = { configFound: true, repoRoot: root };
  const as = (id, file, env = { CODEX_THREAD_ID: id }) => {
    recordToolCall({ tool_name: 'Edit', cwd: root, tool_input: { file_path: path.join(root, file) } }, config, { env });
    appendFileSync(path.join(root, file), `${id}\n`);
  };
  const ask = (payload, { id = 'me', names = () => [], cfg = config } = {}) => evaluateSharedCheckout({ cwd: root, ...payload }, cfg, { env: { CODEX_THREAD_ID: id }, names });
  const bash = (command, options) => ask({ tool_name: 'Bash', tool_input: { command } }, options);
  return { root, config, as, ask, bash };
}

function busy(t) {
  const made = project(t);
  made.as('me', 'src/mine.js');
  made.as('them', 'src/theirs.js');
  made.as('me', 'src/both.js');
  made.as('them', 'src/both.js');
  appendFileSync(path.join(made.root, 'src/nobody.js'), 'script\n');
  return made;
}

test('a sweeping add stops once, names whose each file is, and runs when repeated', (t) => {
  const { bash } = busy(t);
  const stop = bash('git add -A');
  assert.equal(stop.decision, 'deny');
  assert.equal(stop.rule, 'others-files');
  assert.match(stop.reason, /would take 3 files/);
  assert.match(stop.reason, /src\/theirs\.js \(Codex them, just now\)/);
  assert.match(stop.reason, /src\/both\.js \(Codex them, just now; you changed it too\)/);
  assert.match(stop.reason, /Unclaimed[^\n]*src\/nobody\.js/);
  assert.match(stop.reason, /Yours here: `git add -- src\/mine\.js`/);
  assert.equal(bash('git add -A').decision, 'allow', 'the same command again is the answer');
  assert.equal(bash('git commit -m done'), null, 'and the commit after it is not stopped for the same files');
});

test('a stop that was heeded is not a pass for the next sweep', (t) => {
  for (const command of ['git add -A', 'git stash']) {
    const { bash } = busy(t);
    assert.equal(bash(command).decision, 'deny');
    assert.equal(bash('git status'), null);
    assert.equal(bash('git add -- src/mine.js'), null);
    assert.equal(bash(command).decision, 'deny', command);
    assert.equal(bash(command).decision, 'allow', command);
    assert.equal(bash('git commit -m x -- src/mine.js'), null);
  }
});

test('an answer covers the files as they were, and never a later discard', (t) => {
  const { as, bash } = busy(t);
  assert.equal(bash('git add -A').decision, 'deny');
  assert.equal(bash('git add -A').decision, 'allow');
  assert.equal(bash('git add .'), null);
  as('them', 'src/theirs.js');
  assert.equal(bash('git add .').decision, 'deny', 'changed again since');
  assert.equal(bash('git restore src/theirs.js').decision, 'deny');
  assert.equal(bash('git restore src/theirs.js').decision, 'allow');
  assert.equal(bash('git reset --hard').decision, 'deny');
  assert.equal(bash('git restore src/theirs.js').decision, 'deny');
});

test('one subagent\'s stop is not another\'s pass', (t) => {
  const { ask } = busy(t);
  const by = agent_id => ask({ tool_name: 'Bash', tool_input: { command: 'git add -A' }, ...(agent_id ? { agent_id } : {}) })?.decision;
  assert.deepEqual([by('one'), by('two'), by(), by('one'), by('two'), by()], ['deny', 'deny', 'deny', 'allow', 'allow', 'allow']);
});

test('each way to sweep is stopped, and only when it takes what is not recorded as this session\'s', (t) => {
  const sweeps = ['git add .', 'git add --all', 'git add -u', 'git add src', 'git add "src/*.js"', 'git commit -am wip', 'git commit --all -m wip',
    'cd src && git add .', 'git -C src add .', 'git add -A && git commit -m x', 'echo hi; git stage -A 2>&1 | tail -3', '(git add -A)', "git add -A # don't stop; really", '# all of it\ngit add -A'];
  const shared = busy(t);
  for (const command of sweeps) assert.equal(shared.bash(command)?.decision, 'deny', command);
  const alone = project(t);
  alone.as('me', 'src/mine.js');
  alone.as('them', 'docs/theirs.md');
  for (const command of ['git add src', 'cd src && git add .', 'git commit -m x']) assert.equal(alone.bash(command), null, command);
});

test('with no other session here nothing is stopped, unless Claude Code knows of one', (t) => {
  const { root, as, bash } = project(t);
  as('me', 'src/mine.js');
  appendFileSync(path.join(root, 'src/nobody.js'), 'script\n');
  assert.equal(bash('git add -A'), null);
  const names = () => [{ sessionId: 'quiet', name: 'Quiet one', cwd: root, pid: 1, status: 'busy' }];
  assert.equal(bash('git add -A', { names }).decision, 'deny');
});

test('files named on purpose stop only for another session\'s, and naming them again is enough', (t) => {
  const { bash } = busy(t);
  for (const command of ['git add src/mine.js', 'git add src/nobody.js', 'git commit -m x -- src/mine.js src/nobody.js', "git commit -F - -- src/mine.js <<'E'\nhello\nE", 'git commit -m "#12 fix" -- src/mine.js']) assert.equal(bash(command), null, command);
  assert.equal(bash('git add src/both.js').decision, 'deny');
  assert.equal(bash('git add src/both.js src/mine.js'), null);
  assert.equal(bash('git commit -m x src/theirs.js').decision, 'deny');
});

test('a plain commit stops for files another session staged, also after an unanswered stop', (t) => {
  const { root, bash } = busy(t);
  assert.equal(bash('git add -A').decision, 'deny');
  git(root, 'add', 'src/mine.js');
  assert.equal(bash('git commit -m x'), null);
  git(root, 'add', 'src/theirs.js');
  const stop = bash('git commit -m x');
  assert.equal(stop.decision, 'deny');
  assert.match(stop.reason, /would take 1 file /);
  assert.equal(bash('git commit -m x -- src/mine.js'), null, 'the way out it names');
});

test('a command that would throw away another session\'s work is stopped', (t) => {
  const { root, bash } = busy(t);
  writeFileSync(path.join(root, 'new.js'), 'new\n');
  const discards = ['git restore src/theirs.js', 'git restore .', 'git checkout -- src/theirs.js', 'git checkout HEAD src/theirs.js', 'git checkout .', 'git checkout -f main',
    'git stash', 'git stash push -m wip', 'git stash -u', 'git reset --hard', 'git reset --hard HEAD~1', 'git clean -fd', 'git switch --discard-changes main'];
  for (const command of discards) {
    const stop = bash(command);
    assert.equal(stop?.decision, 'deny', command);
    assert.match(stop.reason, /would discard/, command);
  }
  for (const command of ['git restore src/mine.js', 'git restore --staged src/theirs.js', 'git stash list', 'git stash pop', 'git stash push -- src/mine.js', 'git reset', 'git reset --soft HEAD',
    'git checkout main', 'git checkout -b other', 'git clean -n', 'git status', 'git diff src/theirs.js | cat', 'echo "git reset --hard"']) {
    assert.notEqual(bash(command)?.decision, 'deny', command);
  }
});

test('work an ended session left can be committed by name, but not swept up or lost unseen', (t) => {
  const { root, config, as, bash } = project(t);
  const pid = spawnSync(process.execPath, ['-e', '']).pid;
  as('gone', 'src/theirs.js', { CLAUDE_CODE_SESSION_ID: 'gone', CLAUDE_PID: String(pid) });
  assert.equal(bash('git add src/theirs.js'), null);
  const names = () => assert.fail('no name is asked for when nothing is said');
  assert.equal(evaluateSharedCheckout({ tool_name: 'Bash', cwd: root, tool_input: { command: 'cat src/theirs.js' } }, config, { env: { CODEX_THREAD_ID: 'me' }, names }), null);
  assert.match(bash('git add -A').reason, /Claude Code gone, just now, ended/);
  assert.equal(bash('git restore src/theirs.js').decision, 'deny');
});

test('commands it cannot read, or for another repository, pass', (t) => {
  const { root, bash } = busy(t);
  const other = path.join(root, 'other');
  mkdirSync(other);
  git(other, 'init', '-q');
  writeFileSync(path.join(other, 'a.js'), 'a\n');
  for (const command of ['cd "$D" && git add -A', 'cd "$D" && cd .. && git commit -am x', 'git -C "$D" add -A', 'cd - && git add -A', 'cd ~/no-such-folder && git add -A', 'cd && git add -A', 'cd missing && git stash',
    'cd other && git add -A', 'git --git-dir=x add -A', 'git add $FILES', 'git add -p', 'git add -n .', 'git add', 'ls; echo git add']) assert.equal(bash(command), null, command);
  assert.equal(bash(`cd "$D" && cd ${root} && git add -A`).decision, 'deny', 'known again');
  const effect = text => gitEffect(parseGit(shellTokens(text), root));
  assert.equal(effect('git add --pathspec-from-file=x'), null);
  assert.equal(effect('git commit -m x > log.txt').specs, null, 'a redirection is not a path');
});

test('opening a file another live session changed gives one line, by any tool', (t) => {
  for (const open of [root => ({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'src/theirs.js') } }),
    root => ({ tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/theirs.js') } }),
    () => ({ tool_name: 'Bash', tool_input: { command: 'cat src/theirs.js' } })]) {
    const { root, as, ask } = busy(t);
    const line = ask(open(root));
    assert.equal(line.decision, 'warn');
    assert.equal(line.rule, 'others-file-open');
    assert.match(line.reason, /Codex them, another live session, changed src\/theirs\.js \(just now\) and has not committed\./);
    assert.equal(ask(open(root)), null, 'once');
    as('them', 'src/theirs.js');
    assert.equal(ask(open(root))?.decision, 'warn', 'again once it changed again');
  }
  const { ask, root } = busy(t);
  for (const file of ['src/mine.js', 'src/nobody.js', 'src/clean.js']) assert.equal(ask({ tool_name: 'Read', tool_input: { file_path: path.join(root, file) } }), null, file);
});

test('nothing is said after it is committed, without a session, or when it is turned off', (t) => {
  const { root, config, bash, ask } = busy(t);
  const payload = { tool_name: 'Bash', cwd: root, tool_input: { command: 'git add -A' } };
  assert.equal(evaluateSharedCheckout(payload, config, { env: {}, names: () => [] }), null);
  assert.equal(evaluateSharedCheckout(payload, config, { env: { CODEX_THREAD_ID: 'me', RUNLIST_GUARD: '0' }, names: () => [] }), null);
  assert.equal(bash('git add -A', { cfg: { ...config, guard: { sessions: false } } }), null);
  git(root, 'commit', '-qam', 'all');
  assert.equal(ask({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'src/theirs.js') } }), null);
});

test('a stop over a very large sweep keeps its note short and still gives way', (t) => {
  const { root, bash } = busy(t);
  mkdirSync(path.join(root, 'made'));
  for (let i = 0; i < 120; i++) writeFileSync(path.join(root, 'made', `f${i}.js`), 'x\n');
  const stop = bash('git add -A');
  assert.match(stop.reason, /would take 123 files/);
  assert.ok(stop.reason.length < 2000, `${stop.reason.length}`);
  assert.ok(readFileSync(path.join(root, '.runlist/sessions/me.jsonl'), 'utf8').length < 2000);
  assert.equal(bash('git add -A').decision, 'allow');
  git(root, 'add', '-A');
  assert.equal(bash('git commit -m x'), null);
});

test('the hook refuses, then lets it through, and a dry run writes nothing', (t) => {
  const { root } = busy(t);
  const logs = path.join(root, 'logs');
  const guard = (command, ...args) => JSON.parse(spawnSync(process.execPath, [bin, 'guard', ...args], { cwd: root, encoding: 'utf8',
    env: { ...process.env, RUNLIST_SESSION_ID: 'me', RUNLIST_ERROR_LOG_DIR: logs }, input: JSON.stringify({ tool_name: 'Bash', cwd: root, tool_input: { command } }) }).stdout);
  assert.deepEqual(guard('git add src', '--dry-run'), {});
  const first = guard('git add src').hookSpecificOutput;
  assert.equal(first.permissionDecision, 'deny');
  assert.match(first.permissionDecisionReason, /^Stopped once/);
  assert.deepEqual(guard('git add src'), {});
  const line = guard('cat src/theirs.js').hookSpecificOutput;
  assert.match(line.additionalContext, /^\[runlist\] Codex them/);
  assert.equal(line.permissionDecision, undefined);
  const rules = readFileSync(path.join(logs, 'runlist-misuse.log'), 'utf8').trim().split('\n').map(entry => JSON.parse(entry).rule);
  assert.deepEqual(rules, ['others-files', 'others-files-repeat', 'others-file-open']);
  const recap = spawnSync(process.execPath, [bin, 'hud'], { cwd: root, encoding: 'utf8', env: { ...process.env, RUNLIST_SESSION_ID: 'me', RUNLIST_ERROR_LOG_DIR: logs } });
  assert.doesNotMatch(recap.stdout, /others-/);
  assert.equal(existsSync(path.join(root, '.runlist/sessions/me.jsonl')), true);
});
