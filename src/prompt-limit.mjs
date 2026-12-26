import { mkdirStateSync } from './state-directory.mjs';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withPathLocks } from './atomic-mutation.mjs';
import { commitRename } from './durable-rename.mjs';
import { runArchive } from './lifecycle.mjs';
import { stateDir } from './naming.mjs';
import { availableSessionId, sessionProcessOwner } from './pickup.mjs';
import { isOtherOpenSession, pendingSingleHandoffs } from './single-handoff.mjs';
import { nowIso, warn } from './util.mjs';

// `maxPrompts`: how many saved prompts can wait at once, with planning on or
// off. With 1, a save replaces the last: the save comes first and the oldest is
// archived after it, so a stop in between leaves one too many and never one too
// few, and it archives at most one. With a higher number the waiting prompts are
// separate work, so a save archives none of them: it says how many wait and
// names the oldest, and the user decides. Clearing many is the user's own step
// too (`runlist config set maxPrompts <n> --archive`), which lists them first.
// Held prompts and subagents' handoffs do not count.
// A handoffs-only project that keeps exactly one replaces it in one step
// instead (src/single-handoff.mjs).

const oldestFirst = (a, b) => (a.savedAt ?? '').localeCompare(b.savedAt ?? '') || a.repoPath.localeCompare(b.repoPath);

// Which session saved each waiting prompt: local state, one small file each.
const saversDir = config => path.join(stateDir(config.repoRoot), 'prompt-savers');
const saverFile = (config, name) => path.join(saversDir(config), `${name}.json`);

function recordSaver(config, repoPath) {
  mkdirStateSync(saversDir(config), { recursive: true });
  const file = saverFile(config, path.basename(repoPath, '.md'));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ prompt: repoPath, sessionId: availableSessionId(), sessionOwner: sessionProcessOwner(), savedAt: nowIso() }, null, 2)}\n`);
  commitRename(temp, file);
}

function dropFinishedSavers(config, waiting) {
  const names = new Set(waiting.map(item => `${item.name}.json`));
  let entries = [];
  try { entries = readdirSync(saversDir(config)); } catch { return; }
  for (const entry of entries) if (entry.endsWith('.json') && !names.has(entry)) rmSync(path.join(saversDir(config), entry), { force: true });
}

function savedByOpenSession(config, item) {
  let record;
  try { record = JSON.parse(readFileSync(saverFile(config, item.name), 'utf8')); } catch { return false; }
  return record?.prompt === item.repoPath && isOtherOpenSession(record);
}

/** With a limit of 1, what a save of `saved` moves out: at most one, never `saved`, never another open session's. */
function choose(config, saved, added) {
  const waiting = pendingSingleHandoffs(config).filter(item => item.own);
  const others = waiting.filter(item => item.repoPath !== saved).sort(oldestFirst);
  const over = others.length + 1 - config.maxPrompts;
  if (config.maxPrompts > 1) {
    const first = over > 0 ? others[0] : null;
    return { waiting, oldest: null, over: Math.max(0, over), count: others.length + 1,
      next: first ? { name: first.name, path: first.repoPath, savedByOpenSession: savedByOpenSession(config, first) } : null };
  }
  const oldest = over > 0 && added ? others.find(item => !savedByOpenSession(config, item)) ?? null : null;
  return { waiting, oldest, over: Math.max(0, over - (oldest ? 1 : 0)) };
}

/**
 * After a prompt was saved. A limit of 1 archives the one before it; `added` is
 * false for a refreshed prompt, which takes no new place. A higher limit
 * archives nothing and reports `waiting` and the `oldest`. Returns null where the
 * project has no limit.
 */
export function keepWithinLimit(saved, config, { added = true, dryRun = false, testHooks } = {}) {
  if (!config.maxPrompts) return null;
  const result = ({ oldest, over, count, next }, to = null) => ({ limit: config.maxPrompts, archived: oldest ? { from: oldest.repoPath, to } : null, over,
    ...(config.maxPrompts > 1 ? { waiting: count, oldest: next } : {}) });
  if (dryRun) return result(choose(config, saved, added));
  try {
    return withPathLocks([path.join(stateDir(config.repoRoot), 'single-handoff')], { repoRoot: config.repoRoot }, () => {
      const choice = choose(config, saved, added);
      const moved = choice.oldest
        ? runArchive([choice.oldest.file], config, { out: { write() {} }, deferIndex: true, skipInboundRefs: true, testHooks }) : null;
      try {
        recordSaver(config, saved);
        dropFinishedSavers(config, choice.waiting.filter(item => item !== choice.oldest));
      } catch (err) { warn(`Could not record which session saved this prompt (${err.message}).`); }
      return result(choice, moved?.newRepoPath ?? null);
    });
  } catch (err) {
    // The prompt is saved. One too many waits until the next save.
    if (config.maxPrompts > 1) {
      warn(`The prompt is saved, but which session saved it could not be recorded (${err.message}).`);
      return result(choose(config, saved, added));
    }
    warn(`The prompt is saved, but the oldest one waiting could not be archived (${err.message}).`);
    return { limit: config.maxPrompts, archived: null, over: 0 };
  }
}

/** What to say about it, or nothing. */
export function limitLines(result, { dryRun = false } = {}) {
  if (!result) return [];
  const { limit, archived, over, waiting, oldest } = result;
  if (limit > 1) {
    if (!over) return [];
    return [
      `${waiting} saved prompts ${dryRun ? 'would be' : 'are'} waiting, and this project's limit is ${limit}. Nothing ${dryRun ? 'would be' : 'was'} archived.`,
      `The oldest is ${oldest.path}${oldest.savedByOpenSession ? ', saved by another session that is still open' : ''}. If the user agrees to archive it: runlist prompts archive ${oldest.name}`,
    ];
  }
  const keeps = `This project keeps ${limit} saved prompt${limit === 1 ? '' : 's'}`;
  const lines = [];
  if (archived) lines.push(dryRun ? `${keeps}, so the oldest would be archived: ${archived.from}` : `${keeps}, so the oldest was archived: ${archived.to}`);
  if (over) lines.push(`${archived ? `${over} more ${over === 1 ? 'is' : 'are'} waiting than that` : `${keeps}, and ${over} more ${over === 1 ? 'is' : 'are'} waiting`}. To see which would be archived: runlist config set maxPrompts ${limit}`);
  return lines;
}

/** What lowering the limit to `limit` moves out, oldest first, for each checkout that shares the folder. */
export function overLimit(config, limit) {
  if (limit === null) return { stay: [], leave: [] };
  const groups = new Map();
  for (const item of pendingSingleHandoffs(config).sort(oldestFirst)) groups.set(item.origin.id, [...(groups.get(item.origin.id) ?? []), item]);
  const stay = [], leave = [];
  for (const items of groups.values()) {
    leave.push(...items.slice(0, Math.max(0, items.length - limit)));
    stay.push(...items.slice(Math.max(0, items.length - limit)));
  }
  return { stay: stay.sort(oldestFirst).reverse(), leave };
}

const listed = (items, config) => items.map(item => `${item.line}${savedByOpenSession(config, item) ? '  (saved by another session that is still open)' : ''}`).join('\n');

export function overLimitMessage({ stay, leave }, limit, config) {
  return `Nothing changed: ${stay.length + leave.length} saved prompts are waiting, and the limit would be ${limit}.\n`
    + `These stay, the newest:\n${listed(stay, config)}\n`
    + `These would be archived, not deleted:\n${listed(leave, config)}\n`
    + `Show the user both lists. If they agree, run \`runlist config set maxPrompts ${limit} --archive\`. To keep a different one, archive others first with \`runlist prompts archive <name>\`.`;
}

export function archivePrompts(items, config, { testHooks } = {}) {
  return withPathLocks([path.join(stateDir(config.repoRoot), 'single-handoff')], { repoRoot: config.repoRoot }, () => items.map(item => (
    { from: item.repoPath, to: runArchive([item.file], config, { out: { write() {} }, deferIndex: true, skipInboundRefs: true, testHooks }).newRepoPath })));
}
