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
const bin = name => path.join(plugin, 'scripts', name);
const pathOf = (...dirs) => [...dirs, ...system].join(path.delimiter);

function run(file, args, PATH, { input, env = {} } = {}) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (/^path$/i.test(key) || /^npm_/i.test(key) || key === 'CLAUDE_PLUGIN_ROOT') delete base[key];
  return spawnSync(file, args, { cwd: project, encoding: 'utf8', input, timeout: 30_000,
    env: { ...base, HOME: home, USERPROFILE: home, NO_COLOR: '1', PATH, ...env } });
}
// Forward slashes after the plugin folder, as hooks.json writes them.
const script = name => `${plugin}/scripts/${name}`;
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

// Claude Code runs what session start leaves in CLAUDE_ENV_FILE before each command.
const envFile = () => path.join(mkdtempSync(path.join(root, 'env-')), 'hook.sh');
const typed = (file, command, PATH) => run(sh, ['-c', `${existsSync(file) ? readFileSync(file, 'utf8') : ''}\n${command}`], PATH);

test('session start makes the plugin\'s copy a command, whatever its folder is called', needsShell, () => {
  const odd = path.join(root, windows ? "it's $HOME here" : 'it\'s "$HOME" `here`', 'runlist');
  cpSync(plugin, odd, { recursive: true });
  const file = envFile();
  writeFileSync(file, 'export OTHER="a  b\\\\c"');
  // A resumed session keeps the file, and an update moves the plugin's folder.
  for (const dir of [plugin, plugin, odd]) assert.equal(run(sh, [`${dir}/scripts/runlist-hook`, '--path', '--hint', 'hud'], pathOf(nodeDir()), { env: { CLAUDE_ENV_FILE: file } }).status, 0);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'only the newest folder is left');
  assert.equal(lines[0], 'export OTHER="a  b\\\\c"', 'another plugin\'s line is kept');
  rmSync(path.join(odd, 'scripts/runlist.cmd'));
  assert.match(typed(file, 'command -v runlist', pathOf(nodeDir())).stdout, /here.*\/runlist\/scripts\/runlist\n$/);
  const result = typed(file, 'runlist --version', pathOf(nodeDir()));
  assert.equal(result.stdout.trim(), version, result.stderr);
});

test('the command is there when only the hook lacks Node.js', posixOnly, () => {
  const file = envFile();
  hook(['--path', '--hint', 'hud'], path.join(bins, 'none'), { env: { CLAUDE_ENV_FILE: file } });
  assert.equal(typed(file, 'runlist --version', path.join(bins, 'node')).stdout.trim(), version);
  assert.match(typed(file, 'runlist --version', path.join(bins, 'none')).stderr, /^runlist needs Node\.js 22/);
});

test('only the hooks that ask write the file, and a separate runlist leaves it alone', posixOnly, () => {
  const file = envFile(), env = { CLAUDE_ENV_FILE: file };
  hook(['hud', '--subagent'], path.join(bins, 'node'), { env });
  hook(['guard'], path.join(bins, 'node'), { env, input: '{}' });
  hook(['--path', 'hud'], [path.join(bins, 'global'), path.join(bins, 'node')].join(':'), { env });
  assert.equal(existsSync(file), false);
  const { hooks } = JSON.parse(readFileSync(path.join(plugin, 'hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(hooks).filter(name => hooks[name][0].hooks[0].command.includes(' --path ')), ['SessionStart', 'CwdChanged']);
});

// https://claude.com/docs/plugins: what the directory refuses or warns about.
test('the plugin meets the directory\'s rules', () => {
  const at = file => path.join(repo, 'plugins/runlist', file);
  assert.equal(existsSync(at('bin')), false, 'claude.ai and Cowork refuse a top-level bin/');
  assert.ok(existsSync(at('scripts/runlist')), 'the version commit looks for the launcher here');
  assert.ok(readFileSync(at('README.md'), 'utf8').split(/\s+/).length >= 40);
  const icon = readFileSync(at('.claude-plugin/icon.png'));
  assert.equal(icon.subarray(1, 4).toString(), 'PNG');
  const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
  assert.ok(width === height && width >= 512 && width <= 2048, `${width}x${height}`);
  const texts = [...['baton', 'docs', 'pickup', 'plans', 'prompts'].map(name => `commands/${name}.md`), ...['runlist', 'runlist-setup'].map(name => `skills/${name}/SKILL.md`)];
  for (const file of texts) assert.match(readFileSync(at(file), 'utf8'), /\n(?:.*)`sh "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/runlist"`/, `${file} says what to do when the command is missing`);
});

// Without Git Bash, Claude Code on Windows runs hooks in PowerShell, where `sh`
// is missing, and lets a failed PreToolUse hook stop the tool it was checking:
// https://code.claude.com/docs/en/hooks#failed-hooks-on-windows-without-git-bash
test('a guard that cannot run never stops Claude', () => {
  const { hooks } = JSON.parse(readFileSync(path.join(plugin, 'hooks.json'), 'utf8'));
  const guard = hooks.PreToolUse[0].hooks[0];
  assert.equal(guard.onFailure, 'continue');
  if (!windows) return;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = run(powershell, ['-NoProfile', '-Command', guard.command], path.dirname(powershell), { input: '{}' });
  assert.ok(![0, 2].includes(result.status), `expected a plain failure, got ${result.status}: ${result.stdout}${result.stderr}`);
});

test('update from the plugin\'s copy points at the plugin instead of refusing', needsShell, () => {
  const result = launch(['update', '--dry-run'], pathOf(nodeDir()));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /this runlist came with the Claude Code plugin; updating the plugin updates it/);
  assert.doesNotMatch(result.stdout, /Refused/);
});

test('a plugin\'s command folder is not an installed CLI to updates or to the release check', () => {
  const PATH = path.join(plugin, 'scripts');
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
  mkdirSync(path.join(tree, 'plugins/runlist/scripts'), { recursive: true });
  copyFileSync(path.join(repo, 'plugins/runlist/scripts/runlist'), path.join(tree, 'plugins/runlist/scripts/runlist'));
  git('add', '.'); git('commit', '-qm', 'before any copy');
  const files = ['package.json', 'bin/runlist.mjs', 'src/gone.mjs'];
  const make = names => stagePluginCli(tree, bundlePluginCli(tree, { list: () => names }));

  assert.deepEqual(make(files).sort(), files.map(file => `${PLUGIN_CLI}/${file}`).sort());
  restorePluginCli(tree);
  assert.equal(git('status', '--porcelain'), '', 'a first copy rolls back to nothing');

  make(files); git('commit', '-qm', 'first copy');
  const launcher = path.join(tree, 'plugins/runlist/scripts/runlist');
  rmSync(launcher);
  assert.throws(() => bundlePluginCli(tree), /scripts\/runlist is missing/, 'a release never keeps the last copy silently');
  git('checkout', '-q', '--', 'plugins/runlist/scripts');
  write('bin/runlist.mjs', '// two\n');
  assert.deepEqual(make(files.slice(0, 2)).sort(), [`${PLUGIN_CLI}/bin/runlist.mjs`, `${PLUGIN_CLI}/src/gone.mjs`]);
  restorePluginCli(tree);
  assert.equal(readFileSync(path.join(tree, PLUGIN_CLI, 'bin/runlist.mjs'), 'utf8').trim(), '// one');
  assert.equal(git('status', '--porcelain').trim(), 'M bin/runlist.mjs', 'only the source edit is left');

  write('.gitignore', 'gone.mjs\n');
  rmSync(path.join(tree, PLUGIN_CLI), { recursive: true }); git('rm', '-rq', '--cached', PLUGIN_CLI);
  assert.throws(() => make(files), /Git left out part of the plugin's copy: plugins\/runlist\/cli\/src\/gone\.mjs/);
});
