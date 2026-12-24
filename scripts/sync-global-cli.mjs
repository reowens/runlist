#!/usr/bin/env node

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isPluginBin } from '../src/util.mjs';

const PACKAGE = 'runlist';
const LEGACY_PACKAGE = 'dotmd-cli';
const BIN_NAMES = ['dotmd', 'runlist', 'rl'];

export function parseExecutablePaths(output) {
  return [...new Set(String(output ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean))];
}

export function buildSyncPlan(entries, targetVersion) {
  return entries.map(entry => ({
    ...entry,
    needsInstall: entry.packageName === LEGACY_PACKAGE || entry.version !== targetVersion
      || entry.runlistVersion !== targetVersion
      || entry.rlVersion !== targetVersion,
    canInstall: entry.managed !== false && Boolean(entry.npmPath && entry.prefix),
  }));
}

export function discoverExecutables(names, pathValue = process.env.PATH ?? '', exists = existsSync) {
  const paths = [];
  for (const dir of new Set(String(pathValue).split(delimiter).filter(Boolean))) {
    if (isPluginBin(dir, exists)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) paths.push(candidate);
    }
  }
  return [...new Set(paths)];
}

function discoverDotmdPaths() {
  const names = process.platform === 'win32' ? ['dotmd.cmd', 'dotmd.exe', 'dotmd'] : ['dotmd'];
  return discoverExecutables(names, process.env.PATH ?? '');
}

function readVersion(dotmdPath) {
  const result = spawnSync(dotmdPath, ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function siblingExecutable(dotmdPath, name) {
  const ext = process.platform === 'win32' ? path.extname(dotmdPath) : '';
  const candidate = path.join(path.dirname(dotmdPath), `${name}${ext}`);
  return existsSync(candidate) ? candidate : null;
}

function siblingNpm(dotmdPath) {
  const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const candidate = path.join(path.dirname(dotmdPath), npmName);
  return existsSync(candidate) ? candidate : null;
}

// This script runs from `npm version`'s postversion lifecycle, and npm exports
// its own resolved config into the environment as npm_config_* (plus
// npm_lifecycle_*/npm_package_*). A child npm INHERITS those and lets them win
// over its own npmrc — so asking a sibling npm "what is your global prefix?"
// answered with the RELEASE SHELL's prefix instead. With two Node installs
// (NVM + Homebrew), the second npm claimed the first's prefix, failed
// isNpmManagedGlobalPath, was skipped as "tool-managed", and then failed the
// release as stale. `npm run release:resume` inherits the same variables, so it
// could not recover either. Strip them before spawning any sibling npm.
export function cleanNpmEnv(binDir, sourceEnv = process.env) {
  const env = { ...sourceEnv };
  for (const key of Object.keys(env)) {
    if (/^npm_(config|lifecycle|package)_/i.test(key) || key.toLowerCase() === 'npm_config_prefix') delete env[key];
  }
  env.PATH = [binDir, sourceEnv.PATH ?? ''].filter(Boolean).join(delimiter);
  return env;
}

function npmGlobalPrefix(npmPath) {
  if (!npmPath) return null;
  const env = cleanNpmEnv(path.dirname(npmPath));
  const result = spawnSync(npmPath, ['prefix', '-g'], { env, encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() ? path.resolve(result.stdout.trim()) : null;
}

function npmGlobalRoot(npmPath) {
  if (!npmPath) return null;
  const env = cleanNpmEnv(path.dirname(npmPath));
  const result = spawnSync(npmPath, ['root', '-g'], { env, encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() ? path.resolve(result.stdout.trim()) : null;
}

export function npmManagedPackageForPath(dotmdPath, prefix, globalRoot, opts = {}) {
  if (!prefix || !globalRoot) return null;
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const actual = normalize(path.resolve(dotmdPath));
  const candidates = process.platform === 'win32'
    ? BIN_NAMES.flatMap(bin => [bin, `${bin}.cmd`, `${bin}.ps1`]).map(name => normalize(path.resolve(prefix, name)))
    : BIN_NAMES.map(bin => path.resolve(prefix, 'bin', bin));
  if (!candidates.includes(actual)) return null;

  const packages = [PACKAGE, LEGACY_PACKAGE];
  if (process.platform === 'win32') {
    try {
      const wrapper = normalize(readFileSync(dotmdPath, 'utf8'));
      return packages.find(name => wrapper.includes(normalize(path.join('node_modules', name)))) ?? null;
    } catch {
      return null;
    }
  }

  try {
    const resolveRealpath = opts.realpath ?? realpathSync;
    const target = normalize(resolveRealpath(dotmdPath));
    return packages.find(name => {
      const rel = path.relative(normalize(path.resolve(globalRoot, name)), target);
      return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    }) ?? null;
  } catch {
    return null;
  }
}

export function isNpmManagedGlobalPath(dotmdPath, prefix, globalRoot, opts = {}) {
  return npmManagedPackageForPath(dotmdPath, prefix, globalRoot, opts) !== null;
}

export function prefixForDotmd(dotmdPath) {
  const binDir = path.dirname(dotmdPath);
  return path.basename(binDir).toLowerCase() === 'bin' ? path.dirname(binDir) : binDir;
}

export function inspectGlobalCliCopies() {
  return discoverDotmdPaths().map(dotmdPath => {
    const npmPath = siblingNpm(dotmdPath);
    const runlistPath = siblingExecutable(dotmdPath, 'runlist');
    const rlPath = siblingExecutable(dotmdPath, 'rl');
    const prefix = npmGlobalPrefix(npmPath);
    const globalRoot = npmGlobalRoot(npmPath);
    const packageName = npmManagedPackageForPath(dotmdPath, prefix, globalRoot);
    return {
      dotmdPath,
      version: readVersion(dotmdPath),
      runlistPath,
      runlistVersion: runlistPath ? readVersion(runlistPath) : null,
      rlPath,
      rlVersion: rlPath ? readVersion(rlPath) : null,
      npmPath,
      prefix,
      globalRoot,
      managed: packageName !== null,
      packageName,
    };
  });
}

export function installWithSiblingNpm(entry, targetVersion, run = spawnSync) {
  // Same inheritance problem as the probes above: npm_config_prefix from the
  // release lifecycle would redirect this install back to the release shell's
  // prefix, silently "installing" into the copy that was already current.
  const env = cleanNpmEnv(path.dirname(entry.npmPath));
  if (entry.packageName === LEGACY_PACKAGE) {
    const removed = run(entry.npmPath, ['uninstall', '-g', '--prefix', entry.prefix, LEGACY_PACKAGE], {
      env, stdio: 'inherit',
    });
    if (removed.status !== 0) return removed;
  }
  return run(entry.npmPath, ['install', '-g', '--prefix', entry.prefix, `${PACKAGE}@${targetVersion}`], {
    env,
    stdio: 'inherit',
  });
}

export function syncGlobalCliCopies(targetVersion, deps = {}) {
  const inspect = deps.inspect ?? inspectGlobalCliCopies;
  const install = deps.install ?? installWithSiblingNpm;
  const write = deps.write ?? (text => process.stdout.write(text));
  const initial = buildSyncPlan(inspect(), targetVersion);
  const managed = initial.filter(entry => entry.managed !== false);
  if (managed.length === 0) {
    throw new Error('No npm-managed global `dotmd` executable is visible on PATH after global install.');
  }

  for (const entry of initial) {
    if (entry.managed === false) {
      write(`⚠ skipping non-global or tool-managed executable ${entry.dotmdPath}\n`);
      continue;
    }
    if (!entry.needsInstall) {
      write(`  ${entry.dotmdPath} + ${entry.runlistPath} + ${entry.rlPath}: ${targetVersion}\n`);
      continue;
    }
    if (!entry.canInstall) {
      throw new Error(
        `${entry.dotmdPath} reports ${entry.version ?? 'unknown'}, but no sibling npm was found to update it.`,
      );
    }

    write(`→ synchronizing shadowed CLI ${entry.dotmdPath} (dotmd ${entry.version ?? 'unknown'}, runlist ${entry.runlistVersion ?? 'missing'}, rl ${entry.rlVersion ?? 'missing'} → ${targetVersion})\n`);
    const result = install(entry, targetVersion);
    if (result.status !== 0) {
      throw new Error(`Failed to update ${entry.dotmdPath} with ${entry.npmPath}.`);
    }
  }

  const final = inspect();
  const mismatches = final.filter(entry => entry.packageName === LEGACY_PACKAGE || entry.version !== targetVersion
    || entry.runlistVersion !== targetVersion
    || entry.rlVersion !== targetVersion);
  if (mismatches.length > 0) {
    throw new Error(`PATH still contains stale or incomplete runlist bridge installations:\n${mismatches
      .map(entry => `  ${entry.dotmdPath}: dotmd=${entry.version ?? 'unknown'} runlist=${entry.runlistVersion ?? 'missing'} rl=${entry.rlVersion ?? 'missing'} (wanted ${targetVersion})`)
      .join('\n')}`);
  }

  write(`✓ all ${final.length} PATH-visible runlist CLI installation set${final.length === 1 ? '' : 's'} report ${targetVersion}\n`);
  return final;
}

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? '')) {
  const targetVersion = process.argv[2];
  if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(targetVersion ?? '')) {
    process.stderr.write('Usage: node scripts/sync-global-cli.mjs <version>\n');
    process.exit(2);
  }
  try {
    syncGlobalCliCopies(targetVersion);
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    process.exit(1);
  }
}
