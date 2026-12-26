import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertSnapshotCurrent, replaceSnapshot, snapshotFile } from './atomic-mutation.mjs';
import { assertSettingValue, renderSetting, SETTINGS } from './config-setting.mjs';
import { EARLIER_MAX_PROMPTS_COMMENT, HANDOFFS_LINE, MAX_PROMPTS_COMMENT } from './handoffs-mode.mjs';
import { promptDirectory, promptRouting } from './new.mjs';

const TRACKING = 'promptTracking';
const EDITABLE = Object.freeze(Object.keys(SETTINGS));
const READABLE = Object.freeze([...EDITABLE, 'mode', 'root', 'docsRoots', 'index.path', 'archiveDir', 'promptDirectory']);
const USAGE = 'Usage: runlist config show [--json] | get <key> [--json] | set promptTracking <untracked|tracked|local> [--json] | set maxPrompts <number|none> [--archive] [--json]';

function inspectSettings(config) {
  const source = key => config.settingSources?.[key] ?? 'unknown';
  return {
    promptTracking: { value: config.promptTracking, source: config.promptTrackingSource },
    maxPrompts: { value: config.maxPrompts, source: source('maxPrompts') },
    mode: { value: config.mode ?? 'plans', source: source('mode') },
    root: { value: config.raw?.root ?? '.', source: source('root') },
    docsRoots: { value: config.docsRoots ?? [config.docsRoot], source: 'derived' },
    'index.path': { value: config.indexPath ?? null, source: source('index.path') },
    archiveDir: { value: config.archiveDir, source: source('archiveDir') },
    // Markdown template overrides change content, not routing. Inspect only
    // layout so a broken content template cannot prevent settings inspection.
    promptDirectory: { value: promptDirectory(config, promptRouting(config)), source: 'derived' },
  };
}

function manualSetting(key, configPath) {
  const file = configPath ?? 'runlist.config.mjs (create it with runlist setup)';
  if (key === 'mode') return `A handoffs-only project turns planning on with runlist setup, which previews the change to ${file} first.`;
  if (key === 'root' || key === 'docsRoots') return `Edit the root export in ${file}, review dependent index/template paths, then run runlist init --dry-run and runlist check. A new project can choose --docs-root during setup. Existing files are not moved automatically.`;
  if (key === 'promptDirectory') return `Edit templates.prompt.dir or templates.prompt.targetRoot and the root export in ${file}, then inspect runlist config get promptDirectory. Existing prompts are not moved automatically.`;
  return `Edit ${key === 'index.path' ? 'the index.path property (or legacy readme.path)' : 'the archiveDir export'} in ${file}, then run runlist init --dry-run and runlist check. Existing files are not moved automatically.`;
}

// The setting's earlier name, for a command written down before it changed.
const EARLIER = { single: '1', list: 'none' };
function currentName([action, key, value]) {
  if (key !== 'handoffs' || action === 'show') return [action, key, value];
  if (action === 'set' && !Object.hasOwn(EARLIER, value)) throw new Error('handoffs is now maxPrompts: a whole number from 1 up, or none for no limit.');
  return [action, 'maxPrompts', EARLIER[value]];
}

// A lower limit than what is waiting archives some of it. Which ones is shown
// first, and only `--archive` does it.
async function promptsPastLimit(value, config, archive) {
  const limit = value === 'none' ? null : Number(value);
  const { overLimit, overLimitMessage } = await import('./prompt-limit.mjs');
  const found = overLimit(config, limit);
  if (found.leave.length && !archive) throw new Error(overLimitMessage(found, limit, config));
  return found.leave;
}

function checkSyntax(content, key) {
  try {
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: content, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    throw new Error("Config is not a supported JavaScript module. Edit " + key + " manually in your config; no changes were made.");
  }
}

// In a worktree that shares its main checkout's handoffs, the config that
// applies can still be the worktree's own.
function configBoundary(config) {
  const worktree = config.checkout?.worktree;
  return worktree && path.resolve(config.configPath).startsWith(path.resolve(worktree) + path.sep) ? worktree : config.repoRoot;
}

function assertRegularConfig(configPath, repoRoot) {
  const resolved = path.resolve(configPath);
  // Replacing a symlink would sever it. Refuse symlinked parent paths as well
  // so the loaded source and the publication path cannot silently diverge.
  const boundary = path.resolve(repoRoot);
  for (let cursor = resolved; ; cursor = path.dirname(cursor)) {
    if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Config path uses a symlink: ${cursor}. Edit the config manually; no changes were made.`);
    if (cursor === boundary || path.dirname(cursor) === cursor) break;
  }
  if (!lstatSync(resolved).isFile()) throw new Error(`Config path is not a regular file: ${resolved}`);
  return realpathSync(resolved);
}

export async function runConfig(argv, config, { dryRun = false, out = process.stdout, testHooks } = {}) {
  if (argv.filter(arg => arg === '--json').length > 1 || argv.some(arg => arg.startsWith('-') && !['--json', '--archive'].includes(arg))) throw new Error(USAGE);
  const json = argv.includes('--json');
  const archive = argv.includes('--archive');
  const args = argv.filter(arg => !['--json', '--archive'].includes(arg));
  const [action, key, value] = currentName(args);
  if (archive && (action !== 'set' || key !== 'maxPrompts')) throw new Error(USAGE);
  if (!['show', 'get', 'set'].includes(action) || args.length !== ({ show: 1, get: 2, set: 3 })[action]) throw new Error(USAGE);
  if (action !== 'show' && !READABLE.includes(key)) throw new Error(`Unsupported config key '${key}'. Readable settings: ${READABLE.join(', ')}. Editable settings: ${EDITABLE.join(', ')}. Edit other exports manually in ${config.configPath ?? 'runlist.config.mjs (create it with runlist setup)'}.`);
  const configPath = config.configPath ?? null;
  if (action === 'set' && !EDITABLE.includes(key)) throw new Error(`${key} is read-only in the CLI. ${manualSetting(key, configPath)} No changes were made.`);
  const settings = action === 'set'
    ? { [key]: { value: config[key] } }
    : inspectSettings(config);
  const setting = { key: key ?? TRACKING, ...settings[key ?? TRACKING], configPath };
  let result;
  if (action === 'show') {
    result = { supportedSettings: EDITABLE, readableSettings: READABLE, editableSettings: EDITABLE, settings, configPath };
  } else if (action === 'get') {
    result = { supportedSettings: EDITABLE, readableSettings: READABLE, editableSettings: EDITABLE, ...setting };
  } else {
    assertSettingValue(key, value);
    if (!configPath || !config.configFound || !existsSync(configPath)) throw new Error('No project config found. Run runlist setup before config set.');
    const leaving = key === 'maxPrompts' ? await promptsPastLimit(value, config, archive) : [];
    const file = assertRegularConfig(configPath, configBoundary(config));
    const snapshot = snapshotFile(file);
    checkSyntax(snapshot.content, key);
    const edit = renderSetting(key === 'maxPrompts' ? snapshot.content.replace(HANDOFFS_LINE, '').replace(EARLIER_MAX_PROMPTS_COMMENT, MAX_PROMPTS_COMMENT) : snapshot.content, key, value);
    if (key === 'maxPrompts') edit.previousValue = config.maxPrompts === null ? 'none' : String(config.maxPrompts);
    checkSyntax(edit.content, key);
    const changed = edit.content !== snapshot.content;
    result = { action, supportedSettings: EDITABLE, key, previousValue: edit.previousValue, value, source: 'config', configPath, changed, dryRun, ...(key === 'maxPrompts' ? { archived: leaving.map(item => ({ from: item.repoPath, to: null })) } : {}) };
    // Archived first: a stop before the setting is written leaves the old limit and nothing lost.
    if (!dryRun && leaving.length) result.archived = (await import('./prompt-limit.mjs')).archivePrompts(leaving, config, { testHooks });
    if (!dryRun && changed) {
      replaceSnapshot(snapshot, edit.content, {
        repoRoot: config.repoRoot,
        testHooks: {
          ...testHooks,
          beforeReplacePublish(info) {
            testHooks?.beforeReplacePublish?.(info);
            assertRegularConfig(configPath, configBoundary(config));
            assertSnapshotCurrent(snapshot);
          },
        },
      });
    }
  }
  if (json) out.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    out.write(`Editable settings: ${EDITABLE.join(', ')}\n`);
    out.write(`Config path: ${configPath ?? '(none; run runlist setup to create one)'}\n`);
    if (action === 'show') {
      for (const [name, entry] of Object.entries(settings)) out.write(`${name}: ${JSON.stringify(entry.value)} (source: ${entry.source}${EDITABLE.includes(name) ? '; editable' : '; read-only'})\n`);
    } else {
      if (action === 'set') out.write(`${dryRun ? '[dry-run] Would set' : changedLabel(result.changed)} ${key} = ${value}\n${(result.archived ?? []).map(item => (dryRun ? `[dry-run] Would archive: ${item.from}\n` : `Archived: ${item.from} → ${item.to}\n`)).join('')}`);
      out.write(`Effective value${action === 'set' && dryRun ? ' after proposed change' : ''}: ${action === 'set' ? value : JSON.stringify(setting.value)}\n`);
      out.write(`Source: ${action === 'set' ? 'config' : setting.source}\n`);
    }
    if ((action === 'show' || key === TRACKING) && (action === 'set' ? value : settings.promptTracking.value) === 'untracked') out.write('Leave pending prompts untracked to reduce commit churn. git add -A can still stage them.\n');
  }
  return result;
}

function changedLabel(changed) { return changed ? 'Set' : 'Already set'; }
