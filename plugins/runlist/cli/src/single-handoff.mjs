import { mkdirStateSync } from './state-directory.mjs';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mutateFileSet, processOwnerLiveness, withPathLocks } from './atomic-mutation.mjs';
import { commitRename } from './durable-rename.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { isWaitingHandoff, keepsOneHandoff } from './handoffs-scope.mjs';
import { renderLifecycleMutation, runArchive } from './lifecycle.mjs';
import { authorizeManagedSource } from './managed-path.mjs';
import { stateDir } from './naming.mjs';
import { preparePromptDocument, promptDirectory } from './new.mjs';
import { availableSessionId, sessionProcessOwner } from './pickup.mjs';
import { promptSavedAt } from './status-metadata.mjs';
import { originFields, originLabel, promptOrigin, savedHere } from './worktree-handoffs.mjs';
import { asString, die, isArchivedPath, nowIso, relTime, toRepoPath, warn } from './util.mjs';

// `maxPrompts: 1` in a handoffs-only project: it keeps one saved handoff.
// Saving archives the one before it, so there is never a list to choose from.
// Only a pending handoff of the session itself counts. A subagent's handoff
// belongs to its parent's, a held prompt was set aside on purpose, and neither
// is replaced. Any other limit, and every one beside plans: src/prompt-limit.mjs.
// Each worktree of the project keeps one of its own (src/worktree-handoffs.mjs).

export { isWaitingHandoff, keepsOneHandoff };

// A handoff saved while planning was on can outlive its plan's work.
function planNote(plan, config) {
  try {
    const status = asString(parseSimpleFrontmatter(extractFrontmatter(readFileSync(path.resolve(config.repoRoot, plan), 'utf8')).frontmatter ?? '').status);
    return `its plan ${plan} is ${status || 'without a status'}`;
  } catch { return `its plan ${plan} is no longer there`; }
}

function* livePromptFiles(config) {
  const folder = promptDirectory(config);
  if (!existsSync(folder)) return;
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const repoPath = toRepoPath(file, config.repoRoot);
    if (isArchivedPath(repoPath, config)) continue;
    yield { file, repoPath, fileName: entry.name, source: readFileSync(file, 'utf8') };
  }
}

function pendingChildren(config) {
  let count = 0;
  for (const { fileName, source } of livePromptFiles(config)) {
    const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '');
    if (asString(fm.type) === 'prompt' && asString(fm.status) === 'pending' && !isWaitingHandoff(fileName, source)) count++;
  }
  return count;
}

/**
 * The pending handoffs: normally none or one, and one more for each other
 * worktree of the project. A save replaces only this checkout's (`own`).
 */
export function pendingSingleHandoffs(config) {
  const found = [];
  for (const { file, repoPath, fileName, source } of livePromptFiles(config)) {
    if (!isWaitingHandoff(fileName, source)) continue;
    const { frontmatter, body } = extractFrontmatter(source);
    const fm = parseSimpleFrontmatter(frontmatter ?? '');
    const plan = asString(fm.plan) || null;
    const origin = promptOrigin(source);
    const own = savedHere(origin, config);
    const savedAt = promptSavedAt({ created: asString(fm.created), updated: asString(fm.updated) });
    const about = [own ? null : originLabel(origin, config), savedAt ? `saved ${relTime(savedAt)}` : null, plan ? planNote(plan, config) : null].filter(Boolean).join('; ');
    found.push({ file, repoPath, name: path.basename(file, '.md'), line: `  ${repoPath}${about ? `  (${about})` : ''}`, source, body, origin, own, savedAt, created: asString(fm.created) || null });
  }
  return found.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** The pending handoffs of one checkout that has several, or null: only that needs settling. */
export function severalFromOneCheckout(pending) {
  const groups = new Map();
  for (const item of pending) groups.set(item.origin.id, [...(groups.get(item.origin.id) ?? []), item]);
  return [...groups.values()].find(group => group.length > 1) ?? null;
}

/** Nothing of this checkout's waits, and several others do: the user says which. */
export function severalElsewhereMessage(pending, nothing = 'Nothing resumed') {
  return `${nothing}: ${pending.length} handoffs are waiting, saved in other checkouts of this project:\n${pending.map(item => item.line).join('\n')}\nAsk the user which one to resume, then run \`runlist use <name>\`.`;
}

/** This folder's own waits, and a newer one from a worktree does too: the user says which. */
export function newerElsewhereMessage(own, other, config) {
  return `Nothing resumed: ${own.name} was saved here, and ${other.name} (${originLabel(other.origin, config)}) is newer.\nAsk the user which one to resume, then run \`runlist use <name>\`.`;
}

const SETTLE = 'read them with `runlist prompts show <name>`, ask the user which one to keep, and archive the others with `runlist prompts archive <name>`.';

export function severalHandoffsMessage(pending, nothing = 'Nothing saved', why = 'this project keeps one saved handoff') {
  return `${nothing}: ${why}, and ${pending.length} are waiting:\n${pending.map(item => item.line).join('\n')}\nTo settle it, ${SETTLE} Then rerun.`;
}

/** `runlist doctor` in a handoffs-only project: what is waiting, and what to do about several. */
export function savedHandoffsReport(config) {
  const children = pendingChildren(config);
  return report(config) + (children ? `${children} subagent handoff${children === 1 ? '' : 's'} also pending; \`runlist prompts\` lists ${children === 1 ? 'it' : 'them'}.\n` : '');
}

function report(config) {
  const pending = pendingSingleHandoffs(config);
  if (!pending.length) return 'None waiting.\n';
  const lines = pending.map(item => item.line);
  if (!severalFromOneCheckout(pending)) return `${pending.length} waiting:\n${lines.join('\n')}\n`;
  return `${pending.length} waiting:\n${lines.join('\n')}\n${keepsOneHandoff(config)
    ? `This project keeps one saved handoff, so the next save is refused until one is left: ${SETTLE}`
    : `To keep only one here: ${SETTLE} Then run \`runlist config set maxPrompts 1\`.`}\n`;
}

// Which session saved the handoff that is waiting. Local state: it says
// something only about sessions on this machine.
function saverFile(config, id = config.checkout?.id) {
  return path.join(stateDir(config.repoRoot), id ? `saved-handoff-${id}.json` : 'saved-handoff.json');
}

function recordSaver(config, repoPath) {
  mkdirStateSync(stateDir(config.repoRoot), { recursive: true });
  const file = saverFile(config);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ handoff: repoPath, sessionId: availableSessionId(), sessionOwner: sessionProcessOwner(), savedAt: nowIso() }, null, 2)}\n`);
  commitRename(temp, file);
}

// Only proof counts, as for plan claims: another session, on this machine,
// whose process is still running. A process hosting this session too (a
// conversation cleared and started again) is not another one.
export function isOtherOpenSession(record) {
  if (!record?.sessionId || record.sessionId === availableSessionId()) return false;
  const here = sessionProcessOwner();
  if (here && record.sessionOwner?.pid === here.pid && record.sessionOwner.hostname === here.hostname) return false;
  return processOwnerLiveness(record.sessionOwner) === 'live';
}

function savedByOpenSession(config, repoPath) {
  let record;
  try { record = JSON.parse(readFileSync(saverFile(config), 'utf8')); } catch { return false; }
  return record?.handoff === repoPath && isOtherOpenSession(record);
}

function freeArchivePath(file, config) {
  const folder = path.join(path.dirname(file), config.archiveDir);
  const stem = path.basename(file, '.md');
  let candidate = path.join(folder, `${stem}.md`);
  for (let n = 2; existsSync(candidate); n++) candidate = path.join(folder, `${stem}-${n}.md`);
  return candidate;
}

/**
 * Save `body` as the project's one handoff. The list is read, the old handoff
 * archived and the new one created under one lock that every such save takes,
 * so two sessions saving at once leave one pending and the other archived.
 */
export function saveSingleHandoff({ name, body, parentPrompt = null, sameContent = () => false }, config, { replace = false, separate = false, dryRun = false, testHooks } = {}) {
  const save = () => {
    const waiting = pendingSingleHandoffs(config);
    const pending = waiting.filter(item => item.own);
    if (pending.length > 1) die(severalHandoffsMessage(pending));
    const old = pending[0] ?? null;
    if (old && separate) {
      die(`Nothing saved: \`--separate\` saves a second handoff beside ${old.name}, which is waiting, and this project keeps one.\nTo keep both, run \`runlist config set maxPrompts 2\` (or none, for no limit), then save again. To archive ${old.name} and save this one, rerun without \`--separate\`.`);
    }
    const target = preparePromptDocument(name, body, config, { parentPrompt, dryRun: true });
    const samePath = old && path.resolve(old.file) === path.resolve(target.filePath);
    if (!samePath && existsSync(target.filePath)) {
      const other = waiting.find(item => path.resolve(item.file) === path.resolve(target.filePath));
      if (other) die(`Nothing saved: a handoff named ${other.name} is waiting from another checkout of this project (${originLabel(other.origin, config)}). Choose another name.`);
      die(`Nothing saved: ${target.repoPath} exists and is not a waiting handoff. Choose another name.`);
    }
    if (samePath && sameContent(old)) return { path: old.repoPath, replaced: null, alreadyCurrent: true };
    if (old && !replace && savedByOpenSession(config, old.repoPath)) {
      die(`Nothing saved: ${old.repoPath} was saved by another session that is still open, and this project keeps one handoff.\nRead it with \`runlist prompts show ${old.name}\`. To archive it and save this one, rerun with \`--replace\`.`);
    }
    if (dryRun) {
      return { path: target.repoPath, alreadyCurrent: false, replaced: old ? { from: old.repoPath, to: toRepoPath(freeArchivePath(old.file, config), config.repoRoot) } : null };
    }
    // Nothing was saved here before on this machine: baton says how it works.
    const first = !old && !existsSync(saverFile(config)) && !existsSync(saverFile(config, null));
    testHooks?.beforeSingleHandoffWrite?.();
    const { content } = preparePromptDocument(name, body, config, { parentPrompt, created: samePath ? old.created : null });
    const creation = { path: target.filePath, content };
    let replaced = null;
    if (!old) {
      mutateFileSet({ creations: [creation] }, { repoRoot: config.repoRoot, testHooks });
    } else {
      const source = authorizeManagedSource(old.file, config, { kind: 'Handoff to archive' }).path;
      if (samePath) {
        const archived = freeArchivePath(source, config);
        const copy = renderLifecycleMutation(old.source, { status: 'archived', updated: nowIso() }, () => 'Archived.');
        mutateFileSet({ updates: [{ path: source, expectedContent: old.source, content }], creations: [{ path: archived, content: copy }] }, { repoRoot: config.repoRoot, testHooks });
        replaced = { from: old.repoPath, to: toRepoPath(archived, config.repoRoot) };
        try { config.hooks.onArchive?.({ path: replaced.to, oldStatus: 'pending' }, { oldPath: replaced.from, newPath: replaced.to }); }
        catch (err) { warn(`Hook 'onArchive' threw: ${err.message}`); }
      } else {
        const moved = runArchive([source], config, { out: { write() {} }, creations: [creation], deferIndex: true, skipInboundRefs: true, testHooks });
        replaced = { from: old.repoPath, to: moved.newRepoPath };
      }
    }
    try { recordSaver(config, target.repoPath); }
    catch (err) { warn(`Could not record which session saved this handoff (${err.message}).`); }
    return { path: target.repoPath, replaced, first, alreadyCurrent: false };
  };
  if (dryRun) return save();
  // Before the lock, so a second first save from this worktree knows the first one's as its own.
  originFields(config);
  return withPathLocks([path.join(stateDir(config.repoRoot), 'single-handoff')], { repoRoot: config.repoRoot }, save);
}
