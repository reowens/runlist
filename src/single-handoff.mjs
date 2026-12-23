import { mkdirStateSync } from './state-directory.mjs';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mutateFileSet, processOwnerLiveness, withPathLocks } from './atomic-mutation.mjs';
import { commitRename } from './durable-rename.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { renderLifecycleMutation, runArchive } from './lifecycle.mjs';
import { authorizeManagedSource } from './managed-path.mjs';
import { stateDir } from './naming.mjs';
import { preparePromptDocument, promptDirectory } from './new.mjs';
import { availableSessionId, sessionProcessOwner } from './pickup.mjs';
import { asString, die, isArchivedPath, nowIso, relTime, toRepoPath, warn } from './util.mjs';

// `handoffs: 'single'`: a handoffs-only project that keeps one saved handoff.
// Saving archives the one before it, so there is never a list to choose from.
// Only a pending handoff of the session itself counts. A subagent's handoff
// belongs to its parent's, a held prompt was set aside on purpose, and neither
// is replaced. Projects that use plans keep the list, one handoff per plan.

export function keepsOneHandoff(config) {
  return config?.mode === 'handoffs' && config.handoffs === 'single';
}

/** A pending handoff of a session itself, by file name and text. */
export function isWaitingHandoff(fileName, source) {
  if (!fileName.endsWith('.md') || fileName.startsWith('subagent-')) return false;
  const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter ?? '');
  return asString(fm.type) === 'prompt' && asString(fm.status) === 'pending' && !asString(fm.parent_prompt);
}

/** The pending handoffs a save would replace: normally none or one. */
export function pendingSingleHandoffs(config) {
  const folder = promptDirectory(config);
  if (!existsSync(folder)) return [];
  const found = [];
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const repoPath = toRepoPath(file, config.repoRoot);
    if (isArchivedPath(repoPath, config)) continue;
    const source = readFileSync(file, 'utf8');
    if (!isWaitingHandoff(entry.name, source)) continue;
    const { frontmatter, body } = extractFrontmatter(source);
    const fm = parseSimpleFrontmatter(frontmatter ?? '');
    found.push({ file, repoPath, name: path.basename(file, '.md'), created: asString(fm.created) || null, source, body });
  }
  return found.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

export function severalHandoffsMessage(pending, nothing = 'Nothing saved', why = 'this project keeps one saved handoff') {
  return `${nothing}: ${why}, and ${pending.length} are waiting:\n${pending.map(item => `  ${item.repoPath}`).join('\n')}\nRead them with \`runlist prompts show <name>\`, ask the user which one to keep, and archive the others with \`runlist prompts archive <name>\`. Then rerun. \`runlist doctor\` lists them too.`;
}

/** `runlist doctor` in a handoffs-only project: what is waiting, and what to do about several. */
export function savedHandoffsReport(config) {
  const pending = pendingSingleHandoffs(config);
  if (!pending.length) return 'None waiting.\n';
  const lines = pending.map(item => `  ${item.repoPath}${item.created ? `  (saved ${relTime(item.created)})` : ''}`);
  if (pending.length === 1) return `1 waiting:\n${lines[0]}\n`;
  const keep = 'read them with `runlist prompts show <name>`, ask the user which one to keep, and archive the others with `runlist prompts archive <name>`.';
  return `${pending.length} waiting:\n${lines.join('\n')}\n${keepsOneHandoff(config)
    ? `This project keeps one saved handoff, so the next save is refused until one is left: ${keep}`
    : `To keep only one here: ${keep} Then run \`runlist config set handoffs single\`.`}\n`;
}

// Which session saved the handoff that is waiting. Local state: it says
// something only about sessions on this machine.
function saverFile(config) {
  return path.join(stateDir(config.repoRoot), 'saved-handoff.json');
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
function savedByOpenSession(config, repoPath) {
  let record;
  try { record = JSON.parse(readFileSync(saverFile(config), 'utf8')); } catch { return false; }
  if (record?.handoff !== repoPath || !record.sessionId || record.sessionId === availableSessionId()) return false;
  const here = sessionProcessOwner();
  if (here && record.sessionOwner?.pid === here.pid && record.sessionOwner.hostname === here.hostname) return false;
  return processOwnerLiveness(record.sessionOwner) === 'live';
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
export function saveSingleHandoff({ name, body, parentPrompt = null, sameContent = () => false }, config, { replace = false, dryRun = false, testHooks } = {}) {
  const save = () => {
    const pending = pendingSingleHandoffs(config);
    if (pending.length > 1) die(severalHandoffsMessage(pending));
    const old = pending[0] ?? null;
    const target = preparePromptDocument(name, body, config, { parentPrompt, dryRun: true });
    const samePath = old && path.resolve(old.file) === path.resolve(target.filePath);
    if (!samePath && existsSync(target.filePath)) {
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
    const first = !old && !existsSync(saverFile(config));
    testHooks?.beforeSingleHandoffWrite?.();
    const { content } = preparePromptDocument(name, body, config, { parentPrompt });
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
  return withPathLocks([path.join(stateDir(config.repoRoot), 'single-handoff')], { repoRoot: config.repoRoot }, save);
}
