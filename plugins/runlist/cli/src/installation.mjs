import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopLaunch } from './desktop.mjs';
import { codexStatus } from './codex-integration.mjs';
import { opencodeStatus } from './host-integration.mjs';
import { sourceFingerprint } from './agent-hosts.mjs';
import { LEGACY_PRODUCT_NAME, PRODUCT_NAME } from './naming.mjs';
import { isPluginBin } from './util.mjs';
export { sourceFingerprint } from './agent-hosts.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function json(file) { try { return JSON.parse(readFileSync(file,'utf8')); } catch { return null; } }
function resolved(file) { try { return realpathSync(file); } catch { return null; } }
function executable(name, env, { cwd = process.cwd(), runnable = false, accept = () => true } = {}) {
  const suffixes = process.platform === 'win32' ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')] : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) for (const suffix of suffixes) {
    const file = path.resolve(cwd, dir, name + suffix);
    try {
      if (!accept(file)) continue;
      if (runnable) {
        if (!statSync(file).isFile()) continue;
        accessSync(file, constants.X_OK);
        return file;
      }
      if (lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) return file;
    } catch {}
  }
  return null;
}

// This process is the copy the Claude Code plugin carries (plugins/runlist/cli).
export const runsFromClaudePlugin = path.basename(packageRoot) === 'cli' && isPluginBin(packageRoot);

export const PERSISTENT_CLI_WARNING = 'Codex and OpenCode need a globally installed `runlist` on PATH; their hooks will not run without one. A temporary npx/one-shot copy does not count; run `npm install -g runlist@latest`, then restart/reload the host.';

export function isOneShotCliPath(file) {
  const value = file.replace(/\\/g, '/');
  return /(?:^|\/)_npx\/[^/]+\/node_modules(?:\/|$)/.test(value)
    || /(?:^|\/)dlx\/(?:[a-z2-7]{26}|[a-f0-9]{32,64})\/[^/]+\/node_modules(?:\/|$)/i.test(value)
    || /(?:^|\/)tmp\/dlx-[0-9]+\/node_modules(?:\/|$)/.test(value)
    || /(?:^|\/)bunx-[0-9]+-[^/]+\/node_modules(?:\/|$)/.test(value)
    || /(?:^|\/)\.bunx-[0-9]+\/[^/]+\/node_modules(?:\/|$)/.test(value);
}

export function persistentCliOnPath({ env = process.env, cwd = process.cwd() } = {}) {
  const normalize = file => {
    const value = path.resolve(cwd, file).replace(/\\/g, '/');
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  const injectedBins = new Set();
  const excludeBin = bin => {
    injectedBins.add(normalize(bin));
    injectedBins.add(normalize(resolved(bin) || bin));
  };
  // Evidence: npm 11.20.0, offline npx --package <local tarball> <probe>,
  // exported npm_command=exec, npm_lifecycle_event=npx and prepended
  // <cache>/_npx/<hash>/node_modules/.bin, then project/ancestor bins.
  // libnpmexec/lib/index.js and @npmcli/run-script/lib/set-path.js confirm
  // those shapes. Also observed with pnpm 11.17.0 and a local probe tarball:
  // $XDG_CACHE_HOME/pnpm/dlx/<hash>/<id>/node_modules/.bin on PATH.
  // pnpm v11.17.0 pnpm11/exec/commands/src/dlx.ts builds that shape under
  // any configured cacheDir, using a 32-hex key (v10.11.0 uses 64).
  // Its config/reader/src/dirs.ts defaults to pnpm-cache on Windows.
  // v9.15.9 uses the same layout with a 26-character base32 cache key,
  // also observed with a local runlist tarball in an isolated HOME/cache.
  // pnpm v8.15.9 exec/plugin-commands-script-runners/src/dlx.ts instead
  // prepends <storeDir>/tmp/dlx-<pid>/node_modules/.bin. Source-verified:
  // https://github.com/pnpm/pnpm/blob/v11.17.0/pnpm11/exec/commands/src/dlx.ts
  // https://github.com/pnpm/pnpm/blob/v9.15.9/exec/plugin-commands-script-runners/src/dlx.ts
  // https://github.com/pnpm/pnpm/blob/v8.15.9/exec/plugin-commands-script-runners/src/dlx.ts
  // Source-inferred (not runtime-tested here): Bun bun-v1.3.3's
  // src/cli/bunx_command.zig uses <tmp>/bunx-<uid>-<package>/node_modules/.bin;
  // current src/runtime/cli/bunx_command.rs also uses
  // <cache-or-tmp>/.bunx-<uid>/<package>/node_modules/.bin on Unix.
  // Match whole path segments under these roots, including resolved links.
  // These are one-shot launchers regardless of npm env markers.
  // npm also injects project/ancestor bins,
  // even for local devDependencies; exclude those while under npm.
  // Do not infer persistence from the launcher.
  if (env.npm_command || env.npm_execpath || env.npm_lifecycle_event) {
    for (const start of [cwd, env.INIT_CWD, env.npm_config_local_prefix, env.npm_package_json && path.dirname(env.npm_package_json)].filter(Boolean)) {
      let dir = path.resolve(cwd, start);
      for (;;) {
        const bin = path.join(dir, 'node_modules', '.bin');
        excludeBin(bin);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }
  // Yarn 4.9.2 scriptUtils.ts: executePackageAccessibleBinary and
  // makeScriptEnv create a separate <tmp>/xfs-<id> wrapper folder, prepend
  // it to PATH and export BERRY_BIN_FOLDER. run/exec use it too. The wrappers
  // are regular files; their realpaths do not reveal the dlx package folder.
  // Observed with a local probe tarball and source-verified at
  // a9edb7777f04ba16f51503ef6775325b353b67cc:
  // https://github.com/yarnpkg/berry/blob/a9edb7777f04ba16f51503ef6775325b353b67cc/packages/yarnpkg-core/sources/scriptUtils.ts
  // Nested Yarn calls retain outer wrapper folders on PATH while replacing
  // BERRY_BIN_FOLDER (observed with a devDependency via `yarn run ybin`, whose
  // script calls `yarn runlist`). xfs.ts creates xfs-<8 hex> under os.tmpdir():
  // https://github.com/yarnpkg/berry/blob/a9edb7777f04ba16f51503ef6775325b353b67cc/packages/yarnpkg-fslib/sources/xfs.ts
  // Exclude all xfs wrapper folders under the real temp root
  // only while Yarn's marker is set; an ordinary shell may use such a folder.
  if (env.BERRY_BIN_FOLDER) {
    excludeBin(env.BERRY_BIN_FOLDER);
    const tmp = normalize(resolved(os.tmpdir()) || os.tmpdir());
    for (const bin of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      const realBin = resolved(path.resolve(cwd, bin)) || path.resolve(cwd, bin);
      if (normalize(path.dirname(realBin)) === tmp && /^xfs-[0-9a-f]{8}$/.test(path.basename(realBin))) excludeBin(bin);
    }
  }
  const inCache = file => isOneShotCliPath(normalize(file));
  const accept = file => {
    const dir = path.dirname(file), realDir = resolved(dir) || dir;
    const realFile = resolved(file) || file;
    return !injectedBins.has(normalize(dir)) && !injectedBins.has(normalize(realDir))
      && !injectedBins.has(normalize(path.dirname(realFile)))
      && !isPluginBin(dir) && !isPluginBin(realDir)
      && !inCache(dir) && !inCache(realDir) && !inCache(realFile);
  };
  for (const name of [PRODUCT_NAME, LEGACY_PRODUCT_NAME]) {
    const file = executable(name, env, { cwd, runnable: true, accept });
    if (file) return { available: true, path: file };
  }
  return { available: false, path: null };
}

function identity(root) {
  const realRoot=resolved(root),pkg=realRoot&&json(path.join(realRoot,'package.json'));
  if(!pkg||typeof pkg!=='object'||Array.isArray(pkg))return {path:root,resolvedPath:realRoot,state:existsSync(root)?'unreadable':'missing'};
  return {path:root,resolvedPath:realRoot,state:'readable',version:pkg.version??null,
    kind:existsSync(path.join(realRoot,'.git'))?'checkout':'package',fingerprint:sourceFingerprint(realRoot)};
}

// Shared with update; reading a host registry does not activate or modify it.
export function readInstalledPluginRecords({home=os.homedir(),configDir=path.join(home,'.claude'),id}={}) {
  const plugins=json(path.join(configDir,'plugins/installed_plugins.json'))?.plugins??{};
  id ??= plugins['runlist@runlist']?'runlist@runlist':plugins['dotmd@dotmd']?'dotmd@dotmd':Object.keys(plugins).find(k=>/^(?:runlist|dotmd)@/.test(k));
  if(!id||!plugins[id])return null;
  return {id,entries:(Array.isArray(plugins[id])?plugins[id]:[plugins[id]]).filter(Boolean)};
}

export function installationReport(config={}, {root=packageRoot,home=os.homedir(),env=process.env,node=process.execPath,entry=process.argv[1],platform=process.platform,app}={}) {
  config ??= {};
  const cli=identity(root),nodeDirectory=path.dirname(node);
  cli.launcher=entry?{path:path.resolve(entry),resolvedPath:resolved(path.resolve(entry))}:null;
  const nodePrefix=path.basename(nodeDirectory)==='bin'?path.dirname(nodeDirectory):nodeDirectory;
  const projectRoot=config.repoRoot??process.cwd(),projectPackage=json(path.join(projectRoot,'package.json'));
  const dependency=projectPackage?.dependencies?.runlist??projectPackage?.devDependencies?.runlist??null;
  let project={declaration:dependency,state:'not-resolved'};
  try {
    if(projectPackage?.name!=='runlist') {
      let dir=path.dirname(createRequire(path.join(projectRoot,'package.json')).resolve('runlist'));
      for(let n=0;n<8;n++,dir=path.dirname(dir))if(json(path.join(dir,'package.json'))?.name==='runlist'){project={...identity(dir),declaration:dependency};break;}
    }
  } catch {}
  const appPath=app??desktopLaunch([],{platform,home,env}).app;
  const desktop=appPath ? platform==='darwin'?{...identity(path.join(appPath,'Contents/Resources/engine')),application:appPath}: {application:appPath,state:'unverified'} : {state:'not-installed'};
  desktop.sameEngineSource=cli.fingerprint?.sha256&&desktop.fingerprint?.sha256?cli.fingerprint.sha256===desktop.fingerprint.sha256:null;
  const claude=readInstalledPluginRecords({home});
  const codex=codexStatus({homedir:home,version:cli.version,env});
  const market=json(codex.marketplace)?.name??'personal';
  const cache=path.join(home,'.codex/plugins/cache',market,'runlist-codex');
  let cached=[];
  try {cached=readdirSync(cache).slice(0,20).map(version=>({path:path.join(cache,version),version,role:'cached copy; active host copy unverified'}));}catch{}
  const pluginFiles=['skills','commands','hooks','hooks.json','bin','scripts','.claude-plugin','.codex-plugin'];
  const pluginCopy = (file,version,role,source) => {
    const fingerprint=file?sourceFingerprint(file,pluginFiles):{state:'unavailable'},expected=sourceFingerprint(source,pluginFiles);
    return {path:file,version:version??null,role,fingerprint,sameSource:fingerprint.sha256&&expected.sha256?fingerprint.sha256===expected.sha256:null};
  };
  const warnings=[];
  const claudeRegistry=path.join(home,'.claude/plugins/installed_plugins.json');
  if(existsSync(claudeRegistry)&&!json(claudeRegistry))warnings.push('Claude registry unreadable; installed copies are unknown.');
  if(codex.foreign)warnings.push('Codex marketplace directory is unmanaged; its active installed copy is unverified.');
  const integrations={
    claude:(claude?.entries??[]).map(e=>pluginCopy(e.installPath,e.version,`${e.scope??'unknown'} registry entry`,path.join(root,'plugins/runlist'))),
    codex:[...(codex.exists?[pluginCopy(codex.plugin,codex.version,'marketplace source; not proof of active host copy',path.join(root,'plugins/runlist-codex'))]:[]),...cached.map(e=>pluginCopy(e.path,e.version,e.role,path.join(root,'plugins/runlist-codex')))],
    opencode:opencodeStatus({env,homedir:home,version:cli.version}),
  };
  return {cli,warnings,node:{path:node,version:process.version,prefix:nodePrefix,npm:executable('npm',env)},project,desktop,integrations,
    updateEffect:'update follows the persistent CLI on PATH. It refreshes a pinned package or matching writable npm global installation and reports checkout links for manual pull. It does not edit checkout sources or a project dependency. Desktop and managed host copies are separate update steps.'};
}

export function formatInstallationReport(report) {
  const id = copy => `${copy.state}${copy.version?` ${copy.version}`:''}${copy.fingerprint?.sha256?` · source ${copy.fingerprint.sha256.slice(0,12)}`:''}`;
  const lines=[`CLI: ${id(report.cli)} · ${report.cli.kind??'unknown'} · ${report.cli.resolvedPath??report.cli.path}`,
    `Launcher: ${report.cli.launcher?.path??'unknown'} → ${report.cli.launcher?.resolvedPath??'unknown'}`,
    `Node: ${report.node.version} · ${report.node.path} · prefix ${report.node.prefix}`,
    `npm on PATH: ${report.node.npm??'not found'}`,
    `Project dependency: ${report.project.declaration??'not declared'} · ${id(report.project)}${report.project.resolvedPath?` · ${report.project.resolvedPath}`:''}`,
    `Desktop: ${id(report.desktop)}${report.desktop.application?` · ${report.desktop.application}`:''} · engine source ${report.desktop.sameEngineSource===null?'unverified':report.desktop.sameEngineSource?'matches CLI':'differs from CLI'}`];
  for(const warning of report.warnings??[])lines.push(warning);
  for(const host of ['claude','codex']) {
    const copies=report.integrations[host];
    if(!copies.length)lines.push(`${host}: no registered/cached copies found`);
    for(const copy of copies)lines.push(`${host}: ${copy.version??'unknown'} · ${copy.role} · ${copy.path??'path unknown'} · source ${copy.sameSource===null?'unverified':copy.sameSource?'matches checkout':'differs from checkout'}`);
  }
  const oc=report.integrations.opencode;
  lines.push(`opencode: ${oc.exists?`${oc.foreign?'unmanaged':oc.version??'unknown'} · ${oc.path}`:'not installed'}`,`Update effect: ${report.updateEffect}`);
  return lines.join('\n')+'\n';
}
