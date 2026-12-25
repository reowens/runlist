// A folder of repositories. A session opened in a folder that is not itself a
// repository finds `.runlist/workspace.mjs` there or above it, and each command
// runs in the member repository that owns it, with that member's own config,
// root and containment. Reads with no owner run in every member and print each
// member's output under its name. Nothing here widens a member's containment:
// a member's command is the ordinary CLI started in that member's folder.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILENAMES, STATE_DIR } from './naming.mjs';
import { findGitRoot } from './util.mjs';
import { canonicalCommand, commandPolicy } from './commands.mjs';
import { STORE_NAME, findWorkspaceFile, isDir, readWorkspaceFile } from './workspace-config.mjs';

export { findWorkspaceFile };

// Handoffs saved from the workspace folder itself live in its `.runlist/`,
// which is its own small prompt store with a config runlist writes.
const STORE_CONFIG = `// Handoffs saved from this workspace folder. Written by runlist.
export const root = 'prompts';
export const promptTracking = 'local';
`;
const DEFAULT_MAX_LINES = 40;
// Where a bare document name is looked for in each member, so `runlist use
// <name>` from the workspace folder reaches the member that holds it.
const SLUG = /^[a-z0-9][\w.-]*$/i;
const SLUG_FOLDERS = ['docs/plans', 'docs/prompts', 'plans', 'prompts', 'docs'];
const BIN = fileURLToPath(new URL('../bin/runlist.mjs', import.meta.url));

// Commands whose aggregate view includes the workspace's own prompt store.
const STORE_READS = new Set(['prompts', 'hud', 'briefing', 'agent-context']);

function configIn(dir) {
  for (const name of CONFIG_FILENAMES) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// The workspace that applies at `cwd`: only when no repository config was
// found and `cwd` is not inside a repository below the workspace folder, so a
// session inside any repository behaves exactly as it did.
export function workspaceAt(cwd, env = process.env) {
  const file = findWorkspaceFile(cwd, { home: env.HOME || os.homedir() });
  if (!file) return null;
  const dir = path.dirname(path.dirname(file));
  const gitRoot = findGitRoot(cwd, env);
  if (gitRoot && inside(dir, gitRoot) && path.resolve(gitRoot) !== path.resolve(dir)) return null;
  return file;
}

export async function loadWorkspace(file) {
  const read = await readWorkspaceFile(file);
  const members = read.members.map(({ name, dir }) => {
    const configPath = isDir(dir) ? configIn(dir) : null;
    const problem = !isDir(dir) ? 'not checked out' : !configPath ? 'no runlist config' : null;
    return { name, dir, configPath, problem };
  });
  const maxLines = Number.isInteger(read.maxLines) && read.maxLines > 0 ? read.maxLines : DEFAULT_MAX_LINES;
  const storeDir = path.join(read.dir, STATE_DIR);
  const store = { name: STORE_NAME, dir: storeDir, configPath: configIn(storeDir), problem: null, store: true };
  return { file, dir: read.dir, members, store, maxLines };
}

function inside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function ensureStore(ws) {
  if (ws.store.configPath) return ws.store;
  mkdirSync(path.join(ws.store.dir, 'prompts'), { recursive: true });
  const configPath = path.join(ws.store.dir, 'runlist.config.mjs');
  if (!existsSync(configPath)) writeFileSync(configPath, STORE_CONFIG, { flag: 'wx' });
  ws.store.configPath = configPath;
  return ws.store;
}

function usable(ws) {
  return ws.members.filter(m => !m.problem);
}

function byName(ws, name) {
  if (name === STORE_NAME) return ws.store;
  return ws.members.find(m => m.name === name) ?? null;
}

function memberList(ws) {
  return ws.members.map(m => `${m.name} (${path.relative(ws.dir, m.dir) || '.'}${m.problem ? `, ${m.problem}` : ''})`).join(', ');
}

// Which member a path names: lexically inside a member's folder, or the
// workspace's own `.runlist/`; failing that, a relative path that exists in
// exactly one member.
function ownerOfPath(ws, cwd, arg) {
  const raw = arg.startsWith('@') ? arg.slice(1) : arg;
  if (!raw || raw.startsWith('-')) return null;
  const absolute = path.resolve(cwd, raw);
  for (const m of [...ws.members, ws.store]) {
    if (inside(m.dir, absolute) && path.resolve(m.dir) !== path.resolve(ws.dir)) {
      return { member: m, arg: arg.startsWith('@') ? `@${absolute}` : absolute };
    }
  }
  if (path.isAbsolute(raw)) return null;
  const candidates = raw.includes('/') ? [raw] : SLUG.test(raw) ? SLUG_FOLDERS.map(folder => path.join(folder, raw.endsWith('.md') ? raw : `${raw}.md`)) : [];
  const hits = [...usable(ws), ...(ws.store.configPath ? [ws.store] : [])].filter(m => candidates.some(c => existsSync(path.join(m.dir, c))));
  if (hits.length === 1) return { member: hits[0], arg };
  if (hits.length > 1) return { ambiguous: hits.map(m => m.name), raw };
  return null;
}

function splitRepo(args) {
  const rest = [];
  let repo = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repo' && args[i + 1] != null) { repo = args[++i]; continue; }
    if (args[i].startsWith('--repo=')) { repo = args[i].slice(7); continue; }
    rest.push(args[i]);
  }
  return { repo, rest };
}

function runIn(member, args, { input, env } = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd: member.dir,
    env,
    stdio: input == null ? 'inherit' : ['pipe', 'inherit', 'inherit'],
    input,
  });
  return result.status ?? 1;
}

function capture(member, args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: member.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolve({ member, code: code ?? 1, stdout, stderr }));
    child.on('error', err => resolve({ member, code: 1, stdout, stderr: String(err.message) }));
  });
}

// The member's name lets a command it prints be run again from the workspace.
function childEnv(ws, member = null) {
  return { ...process.env, RUNLIST_WORKSPACE: ws.dir, RUNLIST_WORKSPACE_MEMBER: member?.name ?? '' };
}

async function aggregate(ws, command, args, { json, includeStore, selected }) {
  const targets = selected ?? [...usable(ws), ...(includeStore && ws.store.configPath ? [ws.store] : [])];
  const env = childEnv(ws);
  const results = await Promise.all(targets.map(m => capture(m, [command, ...args], env)));
  let failed = false;
  if (json) {
    const members = {};
    for (const r of results) {
      if (r.code !== 0) failed = true;
      try { members[r.member.name] = JSON.parse(r.stdout); }
      catch { members[r.member.name] = { error: (r.stderr || r.stdout).trim() || `exit ${r.code}` }; }
    }
    const skipped = Object.fromEntries(ws.members.filter(m => m.problem).map(m => [m.name, m.problem]));
    process.stdout.write(`${JSON.stringify({ workspace: ws.dir, members, skipped }, null, 2)}\n`);
    return failed ? 1 : 0;
  }
  const quiet = command === 'hud';
  // The prompt hook runs on every message: a hint every member repeats is shown once.
  const once = quiet && args.includes('--prompt-submit');
  const seen = new Set();
  const cap = targets.length > 1 ? ws.maxLines : Infinity;
  if (quiet && !once && !args.includes('--subagent')) {
    const absent = ws.members.filter(m => m.problem).map(m => `${m.name} (${m.problem})`);
    process.stdout.write(`[runlist] Workspace ${ws.dir}: members ${usable(ws).map(m => m.name).join(', ')}${absent.length ? `; skipped ${absent.join(', ')}` : ''}. A command here runs in the member that owns its path; \`--repo <name>\` picks one, and a handoff saved here stays in this folder's .runlist/.\n`);
  }
  for (const r of results) {
    if (r.code !== 0) failed = true;
    let lines = r.stdout.replace(/^\n+|\n+$/g, '').split('\n');
    if (lines.length === 1 && lines[0] === '') lines = [];
    if (once) lines = lines.filter(line => line === '' || (seen.has(line) ? false : (seen.add(line), true)));
    if (r.stderr.trim() && !quiet) process.stderr.write(r.stderr.split('\n').filter(Boolean).map(l => `[${r.member.name}] ${l}`).join('\n') + '\n');
    if (!lines.length) continue;
    process.stdout.write(`\n── ${r.member.name} ──\n`);
    const shown = lines.slice(0, cap);
    process.stdout.write(`${shown.join('\n')}\n`);
    if (lines.length > shown.length) {
      process.stdout.write(`… ${lines.length - shown.length} more lines from ${r.member.name}; \`runlist ${command} --repo ${r.member.name}\` shows all.\n`);
    }
  }
  const skipped = ws.members.filter(m => m.problem);
  if (skipped.length && !quiet) process.stderr.write(`[runlist] workspace skipped: ${skipped.map(m => `${m.name} (${m.problem})`).join(', ')}\n`);
  return failed ? 1 : 0;
}

async function counts(ws, member) {
  const r = await capture(member, ['stats', '--json'], childEnv(ws));
  try {
    const stats = JSON.parse(r.stdout);
    const live = (type) => Object.entries(stats.countsByType?.[type] ?? {}).filter(([s]) => s !== 'archived').reduce((n, [, c]) => n + c, 0);
    return { plans: live('plan'), prompts: live('prompt') };
  } catch {
    return null;
  }
}

export async function runWorkspaceSummary(ws, { json = false } = {}) {
  const rows = await Promise.all([...ws.members, ...(ws.store.configPath ? [ws.store] : [])].map(async m => ({
    name: m.name,
    dir: m.dir,
    config: m.configPath,
    problem: m.problem,
    ...(m.problem ? {} : await counts(ws, m) ?? {}),
  })));
  if (json) {
    process.stdout.write(`${JSON.stringify({ workspace: ws.dir, config: ws.file, members: rows }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`Workspace ${ws.dir} (${path.relative(ws.dir, ws.file)})\n`);
  for (const row of rows) {
    const where = row.config ? path.relative(ws.dir, row.config) : path.relative(ws.dir, row.dir) || '.';
    const tally = row.problem ? row.problem : `${row.plans ?? "?"} plans · ${row.prompts ?? "?"} prompts, archived left out`;
    process.stdout.write(`  ${row.name.padEnd(12)} ${where.padEnd(36)} ${tally}\n`);
  }
  return 0;
}

// The tool call the hook guard was given (`input`, read by the dispatcher) is
// checked by the member that owns the file the tool touches, and allowed when no
// member does. The member is told its own folder: with this one, its guard would
// answer for the workspace again.
function runGuard(ws, cwd, args, input) {
  let target = null;
  try {
    const payload = JSON.parse(input || '{}');
    const tool = payload.tool_input ?? {};
    const file = tool.file_path ?? tool.path ?? tool.notebook_path ?? null;
    if (typeof file === 'string') target = ownerOfPath(ws, payload.cwd || cwd, file)?.member ?? null;
    if (target) input = JSON.stringify({ ...payload, cwd: target.dir });
  } catch { /* unreadable payload: allow */ }
  if (!target || target.problem || !target.configPath) {
    process.stdout.write('{}\n');
    return 0;
  }
  return runIn(target, ['guard', ...args], { input, env: childEnv(ws) });
}

function refuse(ws, command, why) {
  process.stderr.write(`runlist ${command}: ${why}\nWorkspace members: ${memberList(ws)}. Name one with --repo <name>, pass a path inside one, or run from inside it.\n`);
  return 2;
}

// Runs `command` for the workspace at `file`. Returns the exit code.
export async function runWorkspace(file, command, rawArgs, { cwd = process.cwd(), input = '' } = {}) {
  const ws = await loadWorkspace(file);
  const name = canonicalCommand(command) ?? command;
  const { repo, rest } = splitRepo(rawArgs);
  const json = rest.includes('--json');

  if (name === 'workspace') return runWorkspaceSummary(ws, { json });
  if (name === 'guard') return runGuard(ws, cwd, rest, input);

  if (repo) {
    const member = byName(ws, repo);
    if (!member) return refuse(ws, command, `no member is named "${repo}".`);
    if (member.store) ensureStore(ws);
    else if (member.problem) return refuse(ws, command, `${repo} is ${member.problem}.`);
    const args = rest.map(arg => ownerOfPath(ws, cwd, arg)?.member === member ? ownerOfPath(ws, cwd, arg).arg : arg);
    return runIn(member, [command, ...args], { env: childEnv(ws, member) });
  }

  let owner = null;
  const args = [...rest];
  for (let i = 0; i < args.length; i++) {
    const found = ownerOfPath(ws, cwd, args[i]);
    if (!found) continue;
    if (found.ambiguous) return refuse(ws, command, `${found.raw} exists in ${found.ambiguous.join(' and ')}.`);
    if (owner && owner !== found.member) return refuse(ws, command, `its paths are in ${owner.name} and ${found.member.name}; one command runs in one repository.`);
    owner = found.member;
    args[i] = found.arg;
  }
  if (owner) {
    if (owner.problem) return refuse(ws, command, `${owner.name} is ${owner.problem}.`);
    return runIn(owner, [command, ...args], { env: childEnv(ws, owner) });
  }

  if (name === 'baton' || (name === 'new' && args[0] === 'prompt')) {
    return runIn(ensureStore(ws), [command, ...args], { env: childEnv(ws, ws.store) });
  }

  const policy = commandPolicy(name);
  if (policy?.mutation === 'none' || name === 'prompts' && args.every(a => a.startsWith('-')) || ['hub', 'lists', 'roadmap'].includes(name) && args.every(a => a.startsWith('-'))) {
    return aggregate(ws, command, args, { json, includeStore: STORE_READS.has(name) });
  }
  return refuse(ws, command, 'it changes one repository, and none was named.');
}
