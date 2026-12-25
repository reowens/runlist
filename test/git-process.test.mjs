import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execGit, gitAnswer } from '../src/git-process.mjs';
import { gitCommitPaths } from '../src/git.mjs';

const source = path.resolve(import.meta.dirname, '../src');
const bin = path.resolve(import.meta.dirname, '../bin/runlist.mjs');
const lab = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'runlist-git-process-')));
after(() => rmSync(lab, { recursive: true, force: true }));

// Codex's sandbox: Git runs and answers, and Node reports an EPERM as well.
// `blocked` is the other case, a Git that never started.
const sandbox = path.join(lab, 'sandbox.mjs');
const probe = path.join(lab, 'probe.mjs');
const url = file => JSON.stringify(pathToFileURL(path.join(source, file)).href);
before(() => {
  writeFileSync(sandbox, `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawnSync, execFileSync } = childProcess;
const eperm = () => Object.assign(new Error('spawnSync git EPERM'), { code: 'EPERM' });
const never = () => ({ pid: 0, status: null, signal: null, output: null, stdout: null, stderr: null, error: eperm() });
const run = (file, args, options) => process.env.GIT_CASE === 'blocked' ? never() : { ...spawnSync(file, args, options), error: eperm() };
childProcess.spawnSync = (file, args, options) => file === 'git' ? run(file, args, options) : spawnSync(file, args, options);
childProcess.execFileSync = (file, args, options) => {
  if (file !== 'git') return execFileSync(file, args, options);
  const { error, ...result } = run(file, args, options);
  throw Object.assign(error, result);
};
syncBuiltinESMExports();
`);
  writeFileSync(probe, `import path from 'node:path';
import { readdirSync } from 'node:fs';
import * as git from ${url('git.mjs')};
import { summarizePlanChanges } from ${url('plan-changes.mjs')};
import { assertPrivateEditorStorage } from ${url('source-editor.mjs')};
import { assertRecordTrackable } from ${url('record-create.mjs')};
import { run } from ${url('git-commit-protocol.mjs')};
import { verifyGitWorktree } from ${url('handoffs-mode.mjs')};
const root = process.cwd();
const plan = 'docs/plans/a.md';
const config = { repoRoot: root };
const calls = {
  modified: () => git.getGitLastModified(plan, root),
  added: () => git.getGitFirstAdded(plan, root),
  commit: () => git.getGitFileCommit(plan, root),
  batch: () => { const { dates, complete, reason } = git.getGitLastModifiedBatch(root, [plan]); return { dates: [...dates], complete, reason }; },
  guard: () => git.inspectGitCommandPaths('add', ['-A'], root),
  staged: () => git.listStagedPaths(root),
  commitPaths: () => git.gitCommitPaths([plan, 'new.md', 'local/x.md', 'gone.md'], root),
  index: () => path.basename(git.gitIndexLocations(root).indexPath),
  snapshot: () => git.captureGitIndexPaths([plan], root).records,
  diff: () => git.gitDiffSince(plan, '2020-01-01', root),
  changes: () => summarizePlanChanges([{ plan, since: '2020-01-01T00:00:00Z' }], config),
  editor: () => assertPrivateEditorStorage(root, path.join(root, '.runlist', 'editor')) ?? 'private',
  editorTracked: () => assertPrivateEditorStorage(root, path.join(root, 'docs')) ?? 'private',
  record: () => assertRecordTrackable(config, path.join(root, 'records', 'x.md'), true) ?? 'trackable',
  recordIgnored: () => assertRecordTrackable(config, path.join(root, 'local', 'x.md'), true) ?? 'trackable',
  desktopCommit: () => run({ root }, ['rev-parse', '--is-inside-work-tree']).text(),
  desktopRefused: () => run({ root }, ['rev-parse', '--verify', 'no-such-ref']).text(),
  project: () => verifyGitWorktree(root, root),
};
const out = {};
for (const [name, call] of Object.entries(calls)) try { out[name] = call(); } catch (error) { out[name] = 'threw: ' + error.message; }
process.stdout.write(JSON.stringify(out));
`);
});

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const plan = 'docs/plans/a.md';
function project(name) {
  const root = path.join(lab, name);
  for (const folder of ['docs/plans', 'local', 'lib']) mkdirSync(path.join(root, folder), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'runlist.config.mjs'), "export const root = 'docs';\n");
  writeFileSync(path.join(root, '.gitignore'), '.runlist/\nlocal/\n');
  writeFileSync(path.join(root, 'lib/old.mjs'), 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n');
  writeFileSync(path.join(root, plan), '---\ntype: plan\nstatus: active\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n# A\n\nSee `lib/old.mjs`.\n\n## Closeout\n\nShipped.\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'first');
  git(root, 'mv', 'lib/old.mjs', 'lib/new.mjs');
  git(root, 'commit', '-qm', 'second');
  return root;
}
function node(root, which, args) {
  const load = which ? ['--import', pathToFileURL(sandbox).href] : [];
  return spawnSync(process.execPath, [...load, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CASE: which ?? '', NO_COLOR: '1', RUNLIST_SESSION_ID: 'git-process-test', GIT_CEILING_DIRECTORIES: lab } });
}

test('an exit status outranks an EPERM beside it, and no other error', () => {
  const error = code => Object.assign(new Error(code), { code });
  for (const status of [0, 1, 128]) assert.deepEqual(gitAnswer({ status, stdout: 'x', error: error('EPERM') }), { status, stdout: 'x', error: undefined });
  for (const result of [{ status: null, error: error('EPERM') }, { status: null, signal: 'SIGTERM', error: error('EPERM') }, { status: null, error: error('ENOENT') },
    { status: null, error: error('ETIMEDOUT') }, { status: 0, error: error('ENOBUFS') }, { status: 0, stdout: 'x' }]) assert.equal(gitAnswer(result), result);
});

test('execGit gives the output, or throws with the status Git gave', () => {
  assert.match(execGit(['--version'], { encoding: 'utf8' }), /^git version/);
  assert.throws(() => execGit(['rev-parse', '--verify', 'no-such-ref'], { cwd: lab, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(lab) } }), error => error.status === 128 && /git rev-parse/.test(error.message));
});

test('every reader gives the same answer when the sandbox adds an EPERM, and still fails when Git never started', () => {
  const root = project('readers');
  writeFileSync(path.join(root, 'new.md'), 'new\n');
  writeFileSync(path.join(root, 'local/x.md'), 'local\n');
  const answers = which => { const result = node(root, which, [probe]); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
  const plain = answers(null);
  assert.equal(plain.batch.complete, true);
  assert.deepEqual(plain.commitPaths, { paths: [plan, 'new.md'], add: ['new.md'] });
  assert.deepEqual([plain.editor, plain.record, plain.desktopCommit, plain.project], ['private', 'trackable', 'true', {}]);
  assert.match(plain.recordIgnored, /ignored by Git/);
  assert.match(plain.desktopRefused, /Git refused/);
  assert.deepEqual(answers('eperm'), plain);
  const blocked = answers('blocked');
  assert.deepEqual([blocked.modified, blocked.added, blocked.commit.repository, blocked.batch.complete, blocked.guard], [null, null, false, false, []]);
  for (const name of ['staged', 'index', 'snapshot', 'diff', 'editor', 'record', 'desktopCommit']) assert.match(blocked[name], /^threw: /, name);
  assert.match(blocked.project.refusal, /Could not run git/);
});

test('an unborn HEAD is read from its status', () => {
  const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });
  const runGit = (_, args) => ({ stdout: '', status: { 'ls-tree': 128, 'rev-parse': 1 }[args[0]] ?? 0, error: eperm() });
  assert.deepEqual(gitCommitPaths(['gone.md'], lab, { runGit }), { paths: [], add: [] });
});

test('commands do the same work when the sandbox adds an EPERM', () => {
  const [plain, sandboxed] = ['plain', 'eperm'].map(which => {
    const root = project(`commands-${which}`);
    const run = (...args) => { const result = node(root, which === 'plain' ? null : which, [bin, ...args]); return { status: result.status, text: result.stdout + result.stderr }; };
    const xref = run('xref', plan);
    const archive = run('archive', plan);
    assert.equal(archive.status, 0, archive.text);
    const staged = git(root, 'diff', '--cached', '--name-status', '--no-renames');
    return { xref, staged };
  });
  assert.match(plain.xref.text, /lib\/new\.mjs/);
  assert.match(plain.staged, /^A\tdocs\/archived\/a\.md\nD\tdocs\/plans\/a\.md\n$/);
  assert.deepEqual(sandboxed, plain);
});

test('synchronous Git calls go through src/git-process.mjs', () => {
  // local-cli.mjs is copied to another machine by itself, so it imports nothing new.
  const direct = readdirSync(source).filter(name => name.endsWith('.mjs') && !['git-process.mjs', 'local-cli.mjs'].includes(name))
    .filter(name => /\b(?:spawnSync|execFileSync|execSync)\(\s*['"`]git\b/.test(readFileSync(path.join(source, name), 'utf8')));
  assert.deepEqual(direct, []);
});
