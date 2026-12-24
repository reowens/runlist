#!/usr/bin/env node
// Copies the npm package into the Claude Code plugin, so installing the plugin
// is enough to run runlist: plugins/runlist/scripts/runlist starts it with Node.js.
// The version commit runs this after every version file is written, so the copy
// is the package npm publishes from the same commit, file for file. Between
// releases it stays at the last one, because Claude Code installs the plugin
// from main. Git stores each file once, so the copy adds no history.
//
//   node scripts/bundle-plugin-cli.mjs    rebuild it from this tree
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packagePaths } from './check-public.mjs';

export const PLUGIN_CLI = 'plugins/runlist/cli';
const LAUNCHER = 'plugins/runlist/scripts/runlist';

function git(projectRoot, args) {
  return spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function packedFiles(projectRoot) {
  // Scripts stay off: prepack runs the public check over the whole tree.
  // npm is a .cmd on Windows, which only a shell can start.
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: projectRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) throw new Error(`cannot list the npm package: ${result.error?.message ?? String(result.stderr).trim()}`);
  return packagePaths(JSON.parse(result.stdout));
}

// Returns the copied files' repository paths. A tree without the launcher has
// no plugin to fill, which is not an error unless it already holds a copy: the
// release would then quietly keep the old one.
export function bundlePluginCli(projectRoot, { list = packedFiles, into = path.join(projectRoot, PLUGIN_CLI) } = {}) {
  if (!existsSync(path.join(projectRoot, LAUNCHER))) {
    if (existsSync(path.join(projectRoot, PLUGIN_CLI))) throw new Error(`${LAUNCHER} is missing, so ${PLUGIN_CLI} would stay at the last release`);
    return [];
  }
  const files = list(projectRoot);
  if (!files.includes('bin/runlist.mjs') || !files.includes('package.json')) throw new Error('the npm package has no bin/runlist.mjs or package.json');
  rmSync(into, { recursive: true, force: true });
  for (const file of files) {
    const target = path.join(into, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(projectRoot, file), target);
  }
  return files.map(file => `${PLUGIN_CLI}/${file}`);
}

// Stages the copy and returns the paths whose content changed. An ignore rule
// can drop a file from `git add` without a word, so the index is read back.
export function stagePluginCli(projectRoot, files) {
  if (!files.length) return [];
  const add = git(projectRoot, ['add', '-A', '--', PLUGIN_CLI]);
  if (add.status !== 0) throw new Error(add.stderr.trim() || 'git add failed');
  const tracked = new Set(git(projectRoot, ['ls-files', '-z', '--', PLUGIN_CLI]).stdout.split('\0'));
  const missing = files.filter(file => !tracked.has(file));
  if (missing.length) throw new Error(`Git left out part of the plugin's copy: ${missing.slice(0, 5).join(', ')}`);
  return git(projectRoot, ['diff', '--cached', '--name-only', '--no-renames', '-z', '--', PLUGIN_CLI]).stdout.split('\0').filter(Boolean);
}

// Puts back what HEAD holds. HEAD has no copy before the first release that
// makes one, and `git restore` refuses a path it cannot match.
export function restorePluginCli(projectRoot) {
  const reset = git(projectRoot, ['reset', '-q', '--', PLUGIN_CLI]);
  if (reset.status !== 0) throw new Error(`cannot unstage ${PLUGIN_CLI}: ${reset.stderr.trim()}`);
  rmSync(path.join(projectRoot, PLUGIN_CLI), { recursive: true, force: true });
  if (!git(projectRoot, ['ls-tree', '--name-only', 'HEAD', '--', PLUGIN_CLI]).stdout.trim()) return;
  const restore = git(projectRoot, ['restore', '--worktree', '--', PLUGIN_CLI]);
  if (restore.status !== 0) throw new Error(`cannot restore ${PLUGIN_CLI}: ${restore.stderr.trim()}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = bundlePluginCli(path.resolve(import.meta.dirname, '..'));
  console.log(`Copied ${files.length} package files into ${PLUGIN_CLI}`);
}
