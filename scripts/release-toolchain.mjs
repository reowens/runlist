// Chooses the Git a release runs on. `npm version` makes its own commit and tag
// with the PATH it was started with, and npm runs `preversion`, `version` and
// `postversion` as separate processes, so nothing chosen inside one of them
// reaches the rest. `npm run release` therefore chooses before it starts npm and
// everything after it inherits the PATH; a direct `npm version` is only checked.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { commitPlatformQualified, commitVersionQualified } from '../src/git-commit-support.mjs';

// The versions commitVersionQualified accepts, for messages only.
export const QUALIFIED_GIT = { darwin: '2.54.0, 2.55.0 or 2.56.x', linux: '2.47.3' };
const HOMEBREW_CELLARS = ['/opt/homebrew/Cellar', '/usr/local/Cellar'];

const gitIn = directory => path.join(directory, 'git');
const pathDirectories = env => (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute);

function runnable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export const firstGit = env => pathDirectories(env).map(gitIn).find(runnable) ?? null;

function read(file, args, env) {
  const result = spawnSync(file, args, { env, encoding: 'utf8', timeout: 10_000 });
  return result.status === 0 ? result.stdout.trim() : '';
}

function real(file) {
  // No answer is no install: realpath reads '' as the current folder.
  if (!file) return null;
  try { return realpathSync(file); } catch { return null; }
}

// A version alone is not enough. A Git that Homebrew left behind after an
// upgrade still reports its old version but runs the new one's helpers, so the
// helpers must sit in the same install and report the same version.
function inspectGit(file, env, { platform, arch, systemGit = '/usr/bin/git', xcrun = '/usr/bin/xcrun' }) {
  const version = read(file, ['--version'], env);
  if (!commitVersionQualified(version, platform, arch)) return { version, problem: 'not a qualified version' };
  // On macOS /usr/bin/git only starts the Git of the active developer tools.
  const shim = platform === 'darwin' && real(file) === real(systemGit);
  const installed = real(shim ? read(xcrun, ['--find', 'git'], env) : file);
  const helpers = real(read(file, ['--exec-path'], env));
  if (!installed || !helpers || !helpers.startsWith(path.dirname(path.dirname(installed)) + path.sep)) {
    return { version, problem: `its helpers are in another install: ${helpers ?? 'not found'}` };
  }
  const helperVersion = read(gitIn(helpers), ['--version'], env);
  return { version, problem: helperVersion === version ? null : `its helpers report ${helperVersion || 'no version'}` };
}

const describe = ({ file, version, problem }) => `${file}: ${version || 'no version'}${problem ? ` (${problem})` : ''}`;

function cellarGits(cellars) {
  return cellars.flatMap(cellar => {
    let versions;
    try { versions = readdirSync(path.join(cellar, 'git')); } catch { return []; }
    return versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(version => gitIn(path.join(cellar, 'git', version, 'bin')));
  });
}

function findGit(env, options) {
  const { platform, arch, cellars = HOMEBREW_CELLARS, systemGit = '/usr/bin/git' } = options;
  const rejected = [], seen = new Set();
  for (const file of [...pathDirectories(env).map(gitIn), ...cellarGits(cellars), systemGit]) {
    if (!runnable(file) || seen.has(real(file))) continue;
    seen.add(real(file));
    const found = { file, ...inspectGit(file, env, options) };
    if (!found.problem) return found;
    rejected.push(found);
  }
  throw new Error(`the release needs Git ${QUALIFIED_GIT[platform]} on ${platform}/${arch}, with its own helpers, and found none. Install one, then run the same command again; nothing was changed. Found:\n${
    rejected.map(found => `  ${describe(found)}`).join('\n') || '  no Git at all'}`);
}

function withoutExecPath(env) {
  const { GIT_EXEC_PATH: _dropped, ...rest } = env;
  return rest;
}

// Runs `action` with an environment whose first Git is a qualified one. A Git
// that is not already first is put there through a folder holding only a link to
// it, because its own folder can hold another node, npm or gh.
export function withReleaseGit(env, options, action) {
  const { platform, arch, say = () => {} } = options;
  if (!commitPlatformQualified(platform, arch)) {
    say(`→ no Git version is qualified on ${platform}/${arch}; the release uses the one on PATH`);
    return action(env);
  }
  const clean = withoutExecPath(env);
  const found = findGit(clean, options);
  say(`✓ the release uses ${describe(found)}`);
  if (found.file === firstGit(clean)) return action(clean);
  const directory = mkdtempSync(path.join(tmpdir(), 'runlist-release-git-'));
  try {
    symlinkSync(found.file, gitIn(directory));
    const chosen = { ...clean, PATH: [directory, clean.PATH].filter(Boolean).join(path.delimiter) };
    const { problem } = inspectGit(gitIn(directory), chosen, options);
    if (problem) throw new Error(`${found.file} does not work through a link (${problem}); put its folder first on PATH, then run the same command again; nothing was changed`);
    return action(chosen);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// For the preflight inside npm, which can no longer change npm's own Git.
export function assertReleaseGit(env, options) {
  if (!commitPlatformQualified(options.platform, options.arch)) return;
  const file = firstGit(env);
  const current = file && { file, ...inspectGit(file, env, options) };
  if (current && !current.problem) return;
  const found = findGit(withoutExecPath(env), options);
  throw new Error(`npm was started with ${current ? describe(current) : 'no Git on PATH'} and commits and tags with it. ${describe(found)} qualifies: start the release with \`npm run release -- <patch|minor|major>\`, which uses it`);
}
