import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundlePluginCli, PLUGIN_CLI, restorePluginCli, stagePluginCli } from '../scripts/bundle-plugin-cli.mjs';
import { discoverExecutables } from '../scripts/sync-global-cli.mjs';
import { warnOtherVersions } from '../src/cli-update.mjs';
import { persistentCliOnPath } from '../src/installation.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const version = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
const windows = process.platform === 'win32';
const posixOnly = { skip: windows && 'stubs Node.js with a shell script' };
// Claude Code on Windows runs hooks and commands through Git Bash.
const sh = windows ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe') : '/bin/sh';
const needsShell = { skip: !existsSync(sh) && 'Git Bash is not installed' };
const system = windows ? [path.join(process.env.SystemRoot, 'System32'), path.join(path.dirname(path.dirname(sh)), 'cmd')] : [];

let root, plugin, home, project, bins;
const bin = name => path.join(plugin, 'bin', name);
const pathOf = (...dirs) => [...dirs, ...system].join(path.delimiter);

function run(file, args, PATH, { input, env = {} } = {}) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (/^path$/i.test(key) || /^npm_/i.test(key) || key === 'CLAUDE_PLUGIN_ROOT') delete base[key];
  return spawnSync(file, args, { cwd: project, encoding: 'utf8', input, timeout: 30_000,
    env: { ...base, HOME: home, USERPROFILE: home, NO_COLOR: '1', PATH, ...env } });
}
// Forward slashes after the plugin folder, as hooks.json writes them.
const script = name => `${plugin}/bin/${name}`;
const launch = (args, PATH, options) => run(sh, [script('runlist'), ...args], PATH, options);
const hook = (args, PATH, options) => run(sh, [script('runlist-hook'), ...args], PATH, options);

before(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'runlist-bundle-')));
  plugin = path.join(root, 'plugins', 'cache', 'runlist', 'runlist', version);
  cpSync(path.join(repo, 'plugins/runlist'), plugin, { recursive: true, filter: file => path.basename(file) !== 'cli' });
  bundlePluginCli(repo, { into: path.join(plugin, 'cli') });
  [home, project, bins] = ['home', 'project', 'bins'].map(name => path.join(root, name));
  for (const dir of [home, project, path.join(bins, 'node'), path.join(bins, 'old'), path.join(bins, 'none'), path.join(bins, 'global')]) mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: project });
  if (windows) return;
  // Only the tools the scripts name, so no other Node.js is in reach.
  const tool = (dir, name, body) => { const file = path.join(bins, dir, name); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); };
  for (const dir of ['node', 'old', 'none', 'global']) for (const name of ['cat', 'git']) tool(dir, name, `PATH="${process.env.PATH}" exec ${name} "$@"`);
  tool('node', 'node', `exec "${process.execPath}" "$@"`);
  tool('old', 'node', 'echo v20.19.5');
  tool('global', 'runlist', 'echo "separate copy: $*"');
});
after(() => rmSync(root, { recursive: true, force: true }));

const nodeDir = () => windows ? path.dirname(process.execPath) : path.join(bins, 'node');

test('with only Node.js installed, the plugin runs its own copy', needsShell, () => {
  const result = launch(['--version'], pathOf(nodeDir()));
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), version);
});

test('the Windows launcher runs the same copy', { skip: !windows && 'Windows only' }, () => {
  const result = spawnSync(`"${bin('runlist.cmd')}" --version`, { shell: true, cwd: project, encoding: 'utf8' });
  assert.equal(result.stdout.trim(), version, result.stderr);
});

test('a handoff saved with the plugin\'s copy is announced by the plugin\'s hook', needsShell, () => {
  const session = { CLAUDE_CODE_SESSION_ID: 'bundle-session', CLAUDE_PLUGIN_ROOT: plugin };
  const saved = launch(['baton', 'first-save', '--message', 'Where things stand.'], pathOf(nodeDir()), { env: session });
  assert.equal(saved.status, 0, saved.stdout + saved.stderr);
  const start = hook(['--hint', 'hud'], pathOf(nodeDir()), { env: session });
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.stdout, /first-save|1 pending prompt/);
  assert.doesNotMatch(start.stdout, /npm install -g|is behind/);
  const guard = hook(['guard'], pathOf(nodeDir()), { env: session, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat docs/prompts/resume-first-save.md' } }) });
  assert.equal(guard.status, 0, guard.stderr);
  assert.match(guard.stdout, /deny|runlist/);
});

test('a separately installed runlist still comes first in hooks', posixOnly, () => {
  assert.equal(hook(['hud'], [path.join(bins, 'global'), path.join(bins, 'node')].join(':')).stdout, 'separate copy: hud\n');
});

for (const [dir, says] of [['none', /Node\.js was not found on the PATH this app sees/], ['old', /Node\.js on the PATH this app sees is v20\.19\.5/]]) {
  test(`${dir === 'none' ? 'without Node.js' : 'with an older Node.js'}, only session start speaks, and nothing blocks`, posixOnly, () => {
    const PATH = path.join(bins, dir);
    const start = hook(['--hint', 'hud'], PATH);
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, says);
    assert.match(start.stdout, /install it only if they agree/);
    assert.equal(start.stdout.trim().split('\n').length, 2);
    for (const [args, input] of [[['hud', '--subagent']], [['guard'], 'git commit x.md'], [['hud', '--prompt-submit'], 'baton']]) {
      const quiet = hook(args, PATH, { input });
      assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, '', ''], args.join(' '));
    }
    const typed = launch(['plans'], PATH);
    assert.equal(typed.status, 127);
    assert.match(typed.stderr, /^runlist needs Node\.js 22 or newer; Node\.js (?:was not found|here is v20\.19\.5)[^\n]*\n$/);
  });
}

test('update from the plugin\'s copy points at the plugin instead of refusing', needsShell, () => {
  const result = launch(['update', '--dry-run'], pathOf(nodeDir()));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /this runlist came with the Claude Code plugin; updating the plugin updates it/);
  assert.doesNotMatch(result.stdout, /Refused/);
});

test('a plugin\'s bin is not an installed CLI to updates or to the release check', () => {
  const PATH = path.join(plugin, 'bin');
  assert.equal(persistentCliOnPath({ env: { PATH }, cwd: project }).available, false);
  assert.deepEqual(discoverExecutables(['runlist', 'runlist.cmd'], PATH), []);
  const asked = [];
  warnOtherVersions({ launcher: process.execPath, version: '0.0.0' }, { PATH }, file => { asked.push(file); return { status: 0, stdout: version }; });
  assert.deepEqual(asked, [], 'an update does not warn about the plugin\'s copy');
});

test('the committed copy, once a release has made one, is that release', () => {
  const copy = path.join(repo, PLUGIN_CLI, 'package.json');
  if (!existsSync(copy)) return;
  const manifest = JSON.parse(readFileSync(path.join(repo, 'plugins/runlist/.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(JSON.parse(readFileSync(copy, 'utf8')).version, manifest.version);
});

test('the copy is staged whole, follows removals and rolls back to HEAD', () => {
  const tree = mkdtempSync(path.join(root, 'tree-'));
  const git = (...args) => { const result = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: tree, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout; };
  const write = (file, text) => { mkdirSync(path.dirname(path.join(tree, file)), { recursive: true }); writeFileSync(path.join(tree, file), text); };
  git('init', '-q');
  write('package.json', '{"version":"1.0.0"}\n'); write('bin/runlist.mjs', '// one\n'); write('src/gone.mjs', '// gone\n');
  assert.deepEqual(bundlePluginCli(tree), [], 'no launcher, nothing to fill');
  mkdirSync(path.join(tree, 'plugins/runlist/bin'), { recursive: true });
  copyFileSync(path.join(repo, 'plugins/runlist/bin/runlist'), path.join(tree, 'plugins/runlist/bin/runlist'));
  git('add', '.'); git('commit', '-qm', 'before any copy');
  const files = ['package.json', 'bin/runlist.mjs', 'src/gone.mjs'];
  const make = names => stagePluginCli(tree, bundlePluginCli(tree, { list: () => names }));

  assert.deepEqual(make(files).sort(), files.map(file => `${PLUGIN_CLI}/${file}`).sort());
  restorePluginCli(tree);
  assert.equal(git('status', '--porcelain'), '', 'a first copy rolls back to nothing');

  make(files); git('commit', '-qm', 'first copy');
  write('bin/runlist.mjs', '// two\n');
  assert.deepEqual(make(files.slice(0, 2)).sort(), [`${PLUGIN_CLI}/bin/runlist.mjs`, `${PLUGIN_CLI}/src/gone.mjs`]);
  restorePluginCli(tree);
  assert.equal(readFileSync(path.join(tree, PLUGIN_CLI, 'bin/runlist.mjs'), 'utf8').trim(), '// one');
  assert.equal(git('status', '--porcelain').trim(), 'M bin/runlist.mjs', 'only the source edit is left');

  write('.gitignore', 'gone.mjs\n');
  rmSync(path.join(tree, PLUGIN_CLI), { recursive: true }); git('rm', '-rq', '--cached', PLUGIN_CLI);
  assert.throws(() => make(files), /Git left out part of the plugin's copy: plugins\/runlist\/cli\/src\/gone\.mjs/);
});
