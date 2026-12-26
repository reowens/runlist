import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fakeGit, script } from './release-git-fixture.mjs';
import { commitVersionQualified } from '../src/git-commit-support.mjs';
import { desktopReleaseEnvironment } from '../scripts/desktop-release-config.mjs';
import { runReleasePreflight } from '../scripts/release-preflight.mjs';
import { assertReleaseGit, firstGit, QUALIFIED_GIT, withReleaseGit } from '../scripts/release-toolchain.mjs';

const posixOnly = { skip: process.platform === 'win32' && 'release automation is POSIX-only' };
const V = version => `git version ${version}`;

function fixture(t) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'runlist-release-git-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cellar = path.join(dir, 'Cellar');
  const mac = { platform: 'darwin', arch: 'arm64', cellars: [cellar], systemGit: path.join(dir, 'none/git'), xcrun: path.join(dir, 'xcrun') };
  return {
    dir, cellar, mac,
    git: (name, version, options) => fakeGit(path.join(dir, name), V(version), options),
    // Only the fixture's own folders: this computer's Git can be a version that qualifies.
    env: (...bins) => ({ PATH: bins.join(path.delimiter) }),
  };
}

test('the versions named in the messages are the ones that qualify', () => {
  for (const [platform, text] of Object.entries(QUALIFIED_GIT)) {
    for (const version of text.match(/\d+\.\d+\.[\dx]+/g)) assert.ok(commitVersionQualified(V(version.replace('x', '1')), platform, 'arm64'), version);
  }
});

test('a qualified Git that is already first is used as it is', posixOnly, t => {
  const f = fixture(t), env = f.env(f.git('good', '2.56.3'));
  assert.deepEqual(withReleaseGit({ ...env, GIT_EXEC_PATH: '/elsewhere' }, f.mac, chosen => chosen), env);
});

test('a later PATH entry wins over a Homebrew version, which wins over the system Git', posixOnly, t => {
  const f = fixture(t), lines = [], say = line => lines.push(line);
  const bad = f.git('bad', '2.57.0'), later = f.git('later', '2.54.0');
  f.git('Cellar/git/2.55.0', '2.55.0'); f.git('Cellar/git/2.56.9', '2.56.9'); f.git('Cellar/git/2.56.10', '2.56.10');
  const system = path.join(f.git('system', '2.54.0'), 'git');
  script(f.mac.xcrun, `echo ${system}`);
  const pick = (options, ...bins) => withReleaseGit(f.env(...bins), { ...f.mac, say, ...options }, env => realpathSync(firstGit(env)));
  assert.equal(pick({ systemGit: system }, bad, later), path.join(later, 'git'));
  assert.equal(pick({ systemGit: system }, bad), path.join(f.cellar, 'git/2.56.10/bin/git'));
  assert.equal(pick({ systemGit: system, cellars: [] }, bad), system);
  assert.match(lines[1], /the release uses .*2\.56\.10\/bin\/git: git version 2\.56\.10$/);
});

test('the chosen Git goes first through a folder that holds nothing else, removed afterwards', posixOnly, t => {
  const f = fixture(t), bad = f.git('bad', '2.57.0'), good = f.git('good', '2.55.0');
  script(path.join(bad, 'node'), 'echo wanted'); script(path.join(good, 'node'), 'echo shadow');
  let folder;
  withReleaseGit(f.env(bad, good), f.mac, env => {
    folder = path.dirname(firstGit(env));
    assert.equal(spawnSync('git', ['--version'], { env, encoding: 'utf8' }).stdout, 'git version 2.55.0\n');
    assert.equal(spawnSync('node', [], { env, encoding: 'utf8' }).stdout, 'wanted\n');
  });
  assert.ok(!existsSync(folder));
  assert.throws(() => withReleaseGit(f.env(bad, good), f.mac, env => { folder = path.dirname(firstGit(env)); throw new Error('stopped'); }), /stopped/);
  assert.ok(!existsSync(folder));
});

test('a leftover Homebrew Git that runs a newer version\'s helpers does not count', posixOnly, t => {
  const f = fixture(t), opt = path.join(f.dir, 'opt/git');
  f.git('Cellar/git/2.57.0', '2.57.0');
  f.git('Cellar/git/2.55.0', '2.55.0', { helpers: path.join(opt, 'libexec/git-core') });
  mkdirSync(path.dirname(opt)); symlinkSync(path.join(f.cellar, 'git/2.57.0'), opt);
  assert.throws(() => withReleaseGit(f.env(), f.mac, () => assert.fail('must not run')),
    /2\.55\.0\/bin\/git: git version 2\.55\.0 \(its helpers are in another install: .*2\.57\.0\/libexec\/git-core\)/);
  const mixed = f.git('mixed', '2.55.0', { helperVersion: V('2.56.0') });
  assert.throws(() => withReleaseGit(f.env(mixed), f.mac, () => assert.fail('must not run')), /its helpers report git version 2\.56\.0/);
});

test('the macOS system Git is judged by the developer tools it starts', posixOnly, t => {
  const f = fixture(t), tools = path.join(f.dir, 'tools');
  const real = f.git('tools', '2.54.0'), systemGit = path.join(f.git('usr', '2.54.0', { helpers: path.join(tools, 'libexec/git-core') }), 'git');
  script(f.mac.xcrun, `[ "$*" = "--find git" ] && echo ${path.join(real, 'git')}`);
  assert.equal(withReleaseGit(f.env(), { ...f.mac, systemGit }, env => realpathSync(firstGit(env))), systemGit);
  script(f.mac.xcrun, 'exit 1');
  // Also from a folder beside the helpers, which no answer must not stand for.
  const from = process.cwd(), beside = path.join(tools, 'any/folder');
  mkdirSync(beside, { recursive: true });
  t.after(() => process.chdir(from));
  for (const folder of [from, beside]) {
    process.chdir(folder);
    assert.throws(() => withReleaseGit(f.env(), { ...f.mac, systemGit }, () => assert.fail('must not run')), /needs Git/);
  }
});

test('a host with no qualified version at all keeps the Git on its PATH', posixOnly, t => {
  const f = fixture(t), env = f.env(f.git('any', '2.40.0')), lines = [];
  assert.equal(withReleaseGit(env, { platform: 'linux', arch: 'x64', say: line => lines.push(line) }, chosen => chosen), env);
  assert.match(lines[0], /no Git version is qualified on linux\/x64/);
  assert.doesNotThrow(() => assertReleaseGit(env, { platform: 'linux', arch: 'x64' }));
});

test('a direct npm version stops when npm started with another Git, and names the one to use', posixOnly, t => {
  const f = fixture(t), bad = f.git('bad', '2.57.0'), good = f.git('good', '2.55.0');
  assert.doesNotThrow(() => assertReleaseGit(f.env(good, bad), f.mac));
  assert.throws(() => assertReleaseGit(f.env(bad, good), f.mac), /started with .*bad\/bin\/git: git version 2\.57\.0[\s\S]*good\/bin\/git: git version 2\.55\.0 qualifies: start the release with `npm run release/);
  assert.throws(() => assertReleaseGit({ ...f.env(good), GIT_EXEC_PATH: '/elsewhere' }, { ...f.mac, cellars: [] }), /npm run release/);
  const repo = path.join(f.dir, 'repo'); mkdirSync(repo);
  spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  assert.throws(() => runReleasePreflight(repo, { env: f.env(bad), platform: 'darwin', arch: 'arm64', checkGit: env => assertReleaseGit(env, f.mac) }), /needs Git/);
});

test('every step of a real npm version, with its own commit and tag, runs on the chosen Git', { ...posixOnly, timeout: 60_000 }, t => {
  const f = fixture(t), log = path.join(f.dir, 'log'), repo = path.join(f.dir, 'repo');
  const bad = f.git('bad', '2.57.0', { log }), good = f.git('good', '2.55.0', { log });
  mkdirSync(repo);
  const scripts = Object.fromEntries(['preversion', 'version', 'postversion'].map(name => [name, `git rev-parse --git-path ${name}`]));
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'release-fixture', version: '1.0.0', scripts }));
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.'); git('commit', '-qm', 'base');
  const env = { ...process.env, PATH: [bad, good, process.env.PATH].join(path.delimiter) };
  const result = withReleaseGit(env, f.mac, chosen => spawnSync('npm', ['version', 'patch'], { cwd: repo, env: chosen, encoding: 'utf8' }));
  assert.equal(result.status, 0, result.stderr);
  const calls = readFileSync(log, 'utf8');
  assert.doesNotMatch(calls, /^bad /m);
  for (const call of [/--git-path preversion$/m, /--git-path version$/m, /--git-path postversion$/m, /^good .*\bcommit\b/m, /^good .*\btag\b/m]) assert.match(calls, call);
});

test('the desktop release keeps the release\'s Git when another sits beside Node', posixOnly, t => {
  const f = fixture(t), nodeBin = f.git('node', '2.57.0'), good = f.git('good', '2.55.0');
  const env = desktopReleaseEnvironment(f.dir, { ...f.env(good, nodeBin), RUNLIST_RELEASE_CONFIG: path.join(f.dir, 'none.json') }, nodeBin);
  assert.equal(firstGit(env), path.join(good, 'git'));
  const plain = desktopReleaseEnvironment(f.dir, { ...f.env(nodeBin), RUNLIST_RELEASE_CONFIG: path.join(f.dir, 'none.json') }, nodeBin);
  assert.ok(plain.PATH.startsWith(nodeBin));
});
