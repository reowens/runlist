import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { LEGACY_PRODUCT_NAME } from './naming.mjs';
import { persistentCliOnPath } from './installation.mjs';
import { isPluginBin } from './util.mjs';
import { isLocalCLIReceipt, preparePublishedCLI, selectLocalCLI, validateLocalCLI } from './local-cli.mjs';

const windows = process.platform === 'win32';

function metadata(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function classifyCli(env) {
  const { path: launcher } = persistentCliOnPath({ env });
  if (!launcher) throw new Error('No persistent Runlist CLI found on PATH');
  let entry = realpathSync(launcher);
  // npm on Windows writes sh/cmd/PowerShell launchers alongside node_modules.
  if (windows && /^(?:runlist|dotmd)(?:\.cmd)?$/i.test(path.basename(entry)) && /node_modules[\\/]runlist[\\/]bin[\\/](?:runlist|dotmd)\.mjs/i.test(readFileSync(entry, 'utf8'))) {
    entry = realpathSync(path.join(path.dirname(launcher), 'node_modules/runlist/bin/runlist.mjs'));
  }
  const root = path.dirname(path.dirname(entry));
  const pkg = metadata(path.join(root, 'package.json'));
  if (pkg?.name === 'runlist' && ['bin/runlist.mjs', `bin/${LEGACY_PRODUCT_NAME}.mjs`].includes(path.relative(root, entry).split(path.sep).join('/'))) {
    const common = { entry, launcher, version: pkg.version, root };
    if (existsSync(path.join(root, '.git'))) return { ...common, kind: 'checkout' };
    const directory = path.dirname(root);
    const receipt = metadata(path.join(directory, 'receipt.json'));
    if (path.basename(root) === 'package' && isLocalCLIReceipt(receipt) && receipt.version === pkg.version) {
      return { ...common, kind: 'pinned', receipt, directory, artifacts: path.dirname(directory), previous: readlinkSync(launcher) };
    }
    const suffix = windows ? 'node_modules/runlist' : 'lib/node_modules/runlist';
    const prefix = path.resolve(root, ...suffix.split('/').map(() => '..'));
    if (root === path.join(prefix, suffix)) return { ...common, kind: 'global', prefix };
  }
  throw new Error(`Unrecognized Runlist installation: ${launcher} → ${entry}`);
}

function output(run, command, args, env, options = {}) {
  const settings = { encoding: 'utf8', env, timeout: 120000, ...options };
  let result;
  if (windows && /\.cmd$/i.test(command)) {
    // cmd launchers need cmd.exe. Expand each argument inside quotes so a
    // PATH directory containing spaces or an ampersand stays one argument.
    const variables = [command, ...args];
    settings.env = { ...env };
    const quoted = variables.map((value, index) => {
      const key = 'RUNLIST_UPDATE_ARG_' + index;
      settings.env[key] = value;
      return '"%' + key + '%"';
    });
    settings.windowsVerbatimArguments = true;
    result = run(env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', '"' + quoted.join(' ') + '"'], settings);
  } else {
    result = run(command, args, settings);
  }
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.error?.message || result.stderr || result.status}`);
  return String(result.stdout ?? '').trim();
}

// `rl` and the legacy name sit beside a pinned `runlist` as links of their own.
// They follow it when they too point into the prepared artifacts; anything else
// there belongs to the user.
function moveSiblingLinks(target, artifact) {
  const artifacts = realpathSync(target.artifacts);
  for (const name of ['runlist', 'rl', LEGACY_PRODUCT_NAME]) {
    const link = path.join(path.dirname(target.launcher), name);
    if (link === target.launcher) continue;
    try {
      if (!lstatSync(link).isSymbolicLink()) continue;
      const relative = path.relative(artifacts, realpathSync(link));
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    } catch { continue; }
    const previous = readlinkSync(link);
    if (previous !== path.join(artifact.directory, 'package/bin/runlist.mjs')) selectLocalCLI({ ...artifact, link, previous });
  }
}

// npm can be told to wait before it installs a new version. Its own error says
// only that no such version exists.
function waitingPeriod(error, version, invoke) {
  if (!/ETARGET|notarget/.test(error.message) || !/with a date before/.test(error.message)) return error;
  let days = null;
  try { days = Number(invoke(['config', 'get', 'min-release-age'])); } catch { /* the sentence works without it */ }
  const wait = days > 0 ? `${days} day${days === 1 ? '' : 's'}` : 'a while';
  return new Error(`${version} is out, but your npm waits ${wait} before installing a new version (min-release-age).\nRun this again later, or skip the wait once${windows ? ' by setting npm_config_min_release_age=0' : ': npm_config_min_release_age=0 runlist update'}`);
}

export function updatePathCli(target, env, run, doing = () => {}) {
  const npm = windows ? 'npm.cmd' : 'npm';
  const invoke = args => output(run, npm, args, env);
  if (target.kind === 'global') {
    const prefix = target.prefix;
    for (const dir of [prefix, path.dirname(target.root), target.root, path.dirname(target.launcher)]) {
      try { accessSync(dir, constants.W_OK); } catch { throw new Error(`Cannot update npm prefix ${prefix}: ${dir} is not writable`); }
    }
    const npmPrefix = invoke(['prefix', '-g']);
    if (!npmPrefix || realpathSync(npmPrefix) !== prefix) throw new Error(`npm prefix ${npmPrefix} differs from PATH installation prefix ${prefix}`);
  }
  doing('asking npm for the newest version');
  // npm 12 answers with a list of one; earlier versions with the object itself.
  const info = [JSON.parse(invoke(['view', 'runlist@latest', 'version', 'dist.integrity', '--json']))].flat()[0];
  const version = info?.version;
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version ?? '')) throw new Error('npm did not say which Runlist version is newest');
  if (target.kind === 'global') {
    doing(`installing ${version}`);
    try { invoke(['i', '-g', `runlist@${version}`]); } catch (error) {
      const waiting = waitingPeriod(error, version, invoke);
      if (waiting === error || target.version !== version) throw waiting;
    }
  } else {
    let artifact;
    const integrity = info['dist.integrity'] ?? info.dist?.integrity;
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new Error('Missing published SHA-512 integrity');
    if (target.receipt.source?.integrity === integrity && target.version === version) {
      const bytes = readFileSync(path.join(target.directory, 'receipt.json'));
      artifact = { directory: target.directory, manifestSha256: createHash('sha256').update(bytes).digest('hex') };
      validateLocalCLI(artifact);
    } else {
      const candidate = preparePublishedCLI({ artifacts: target.artifacts, version, integrity, pack(directory) {
        doing(`downloading ${version}`);
        let answer;
        try { answer = invoke(['pack', `runlist@${version}`, '--ignore-scripts', '--json', '--pack-destination', directory]); } catch (error) { throw waitingPeriod(error, version, invoke); }
        doing(`checking ${version}`);
        const packed = JSON.parse(answer);
        const entries = Object.values(packed);
        if (entries.length !== 1 || !/^[\w.-]+\.tgz$/.test(entries[0]?.filename ?? '')) throw new Error('Unexpected npm pack output');
        return entries[0].filename;
      } });
      selectLocalCLI({ ...candidate, link: target.launcher, previous: target.previous });
      artifact = candidate;
    }
    moveSiblingLinks(target, artifact);
  }
  const selected = classifyCli(env);
  const actual = launcherVersion(selected.launcher, env, run);
  if (selected.launcher !== target.launcher || selected.version !== version || actual !== version) throw new Error(`PATH CLI ${selected.launcher} reports ${actual}; expected ${version}`);
  return selected;
}

function launcherVersion(file, env, run) {
  if (windows && !path.extname(file)) file += '.cmd';
  return output(run, file, ['--version'], env, { timeout: 5000 });
}

export function warnOtherVersions(selected, env, run, warn = text => process.stderr.write(`Warning: ${text}\n`)) {
  const seen = new Set([realpathSync(selected.launcher)]);
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (isPluginBin(dir)) continue;
    for (const name of ['runlist', 'rl', LEGACY_PRODUCT_NAME]) {
      const file = path.resolve(dir, windows ? name + '.cmd' : name);
      try {
        accessSync(file, constants.X_OK);
        const real = realpathSync(file);
        if (seen.has(real)) continue;
        seen.add(real);
        const version = launcherVersion(file, env, run);
        if (version !== selected.version) warn(`Another copy, ${file}, is on ${version}`);
      } catch { /* PATH entries may be missing or unavailable. */ }
    }
  }
}
