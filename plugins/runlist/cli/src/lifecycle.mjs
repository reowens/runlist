import { BLOCKED_RE } from './validate.mjs';
import { gateLines } from './gates.mjs';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, parseSimpleFrontmatter, normalizeEol, replaceFrontmatter } from './frontmatter.mjs';
import { replaceFrontmatterField } from './frontmatter-fix.mjs';
import { asString, toRepoPath, die, warn, resolveDocPath, resolveRefPath, escapeRegex, nowIso, suggestCandidates, emitFilesFooter, isArchivedPath, currentSessionId } from './util.mjs';
import { readJournalEntries } from './journal.mjs';
import { captureGitIndexGeneration, getGitLastModifiedBatch, getGitLastSubstantiveModifiedBatch, isTracked } from './git.mjs';
import { buildIndex, collectDocFiles, resolveDocArg } from './index.mjs';
import { writeRenderedIndex } from './index-file.mjs';
import { green, dim } from './color.mjs';
import { isInteractive, promptChoice } from './prompt.mjs';
import { buildCard, renderCard } from './pickup-card.mjs';
import { walkSections, findSection, walkChecklist, inspectCloseout } from './section.mjs';
import { CLOSEOUT_SKELETON, describeCloseoutSource, projectCloseout } from './closeout.mjs';
import { authorizeManagedDestination, authorizeManagedSource, authorizeManagedSweep } from './managed-path.mjs';
import { withPathLocks, snapshotFile, replaceSnapshot, moveFileAtomic, mutateFile, mutateFileSet, MutationConflictError, MutationLockError } from './atomic-mutation.mjs';
import { configuredReferenceFields, createReferenceIdentitySet, registerIdentity, rewriteDocumentReferences } from './reference-planner.mjs';
import { fileStamp } from './parse-cache.mjs';
import { reportMovedCodeRefs } from './code-refs.mjs';
import { filesWithRecords, recordDirsOf, rewriteRecordHeader } from './record-dirs.mjs';
import { reportLeftoverLinks } from './leftover-links.mjs';
import {
  assertPlanMutationAuthorized,
  assertHookDeliveryTakeoverSafe,
  abandonClaimHookDelivery,
  authoritativeSessionId,
  availableSessionId,
  beginClaimHookDelivery,
  classifyPlanPickup,
  commitPlanClaim,
  finishClaimHookDelivery,
  listOwnedPlans,
  ownershipLiveness,
  ownershipPathFor,
  pickupFactsForDoc,
  prepareOwnershipRelease,
  readPlanOwnership,
  skipClaimHookDelivery,
  updateOwnershipOperation,
  validatedClaimOperation,
  adoptsUnclaimedPlan,
  unclaimedAdoptionNotice,
} from './pickup.mjs';
import { assertInsideHandoffs } from './handoffs-scope.mjs';
import { LEGACY_PROMPT_DIR, PROMPT_DIR, rootIsWorkingFolder, stateDir } from './naming.mjs';

export function renderLifecycleMutation(raw, updates, historyEntry, { createSection = false, bodyTransform = null } = {}) {
  raw = normalizeEol(raw);
  if (!raw.startsWith('---\n')) throw new Error('Document has no frontmatter block. Retrofit it with `runlist bulk-tag` first.');
  const endMarker = raw.indexOf('\n---\n', 4);
  if (endMarker === -1) throw new Error('Document has an unclosed frontmatter block.');
  let frontmatter = raw.slice(4, endMarker);
  let body = raw.slice(endMarker + 5);
  if (bodyTransform) body = bodyTransform(body);
  for (const [key, value] of Object.entries(updates)) {
    const regex = new RegExp(`^${escapeRegex(key)}:.*$`, 'm');
    frontmatter = regex.test(frontmatter)
      ? frontmatter.replace(regex, `${key}: ${value}`)
      : `${frontmatter}\n${key}: ${value}`;
  }
  if (historyEntry) {
    const bullet = `- **${updates.updated ?? nowIso()}** ${historyEntry}`;
    const vh = findSection(walkSections(body), 'Version History');
    if (vh) {
      const lines = body.split('\n');
      let insertAt = vh.lineStart;
      while (insertAt < lines.length && lines[insertAt].trim() === '') insertAt++;
      lines.splice(insertAt, 0, bullet, ...(insertAt >= lines.length || lines[insertAt]?.startsWith('#') ? [''] : []));
      body = lines.join('\n');
    } else if (createSection) {
      body = `${body.replace(/\n+$/, '')}\n\n## Version History\n\n${bullet}\n`;
    }
  }
  return `---\n${frontmatter}\n---\n${body}`;
}

// next_step and current_state as `runlist set` and `runlist baton --done`
// write them: one line each, within the caps `runlist check` reports
// (src/validate.mjs).
export const PLAN_FIELD_FLAGS = Object.freeze({ '--next-step': 'next_step', '--current-state': 'current_state' });
const PLAN_FIELD_CAPS = Object.freeze({ next_step: 800, current_state: 1500 });

// Whitespace runs collapse to one space: that is what the folded scalar the
// writer emits reads back as.
export function normalizeFieldValue(value) {
  return value.replace(/\s+/g, ' ').trim();
}

// A newline is refused rather than folded away: the writer emits a folded
// scalar, which would silently join the lines, and a value that needs several
// lines belongs in the plan body.
export function checkedFieldValue(flag, value) {
  if (typeof value !== 'string' || !value.trim()) die(`${flag} needs a nonempty value, e.g. ${flag} "<text>".`);
  if (/[\r\n]/.test(value)) die(`${flag} takes one line; put anything longer in the plan body.`);
  const normalized = normalizeFieldValue(value);
  const cap = PLAN_FIELD_CAPS[PLAN_FIELD_FLAGS[flag]];
  if (cap && normalized.length > cap) {
    die(`${flag} is ${normalized.length} characters (cap ${cap}). Keep it a short pointer and put the detail in the plan body.`);
  }
  return normalized;
}

// Writes each field as a folded scalar, replacing a multi-line value whole.
export function applyFieldUpdates(raw, fields) {
  const { frontmatter } = extractFrontmatter(raw);
  if (!frontmatter) throw new Error('the document has no frontmatter block');
  let next = frontmatter;
  for (const [key, value] of Object.entries(fields)) next = replaceFrontmatterField(next, key, value);
  return replaceFrontmatter(raw, next);
}

// What a move may have to repoint: every document the index reads, and the
// records it skips (src/record-dirs.mjs), in their header only.
function referenceSources(config) {
  const docs = collectDocFiles(config);
  if (!recordDirsOf(config).some(dir => config.excludeDirs?.has(dir))) return { docs, records: [] };
  const indexed = new Set(docs);
  return { docs, records: filesWithRecords(config).filter(file => !indexed.has(file)) };
}

// What a file holds from its creation to its first content (atomic-mutation.mjs).
const RESERVATION = '{"runlistReservation":true';
const vanished = err => ['ENOENT', 'ENOTDIR'].includes(err?.code);

/**
 * Which documents a move of `oldPath` to `newPath` has to change, worked out
 * before any lock is taken, so that only those are locked. Reads only.
 *
 * Nothing keeps the other documents still while it reads, or after. The move
 * therefore asks again under its locks (`recheck`), and once more after it has
 * committed (`lateReferrers`). Each document is stamped before it is read, so a
 * change in between shows up as a changed stamp then.
 *
 * `inbound: false` plans the links in the moving document only.
 */
export function planMovedReferences(oldPath, newPath, config, { skip = [], inbound = true, kind = 'Reference rewrite source' } = {}) {
  const skipped = new Set([oldPath, newPath, ...skip].map(file => path.resolve(file)));
  const name = path.basename(oldPath).toLowerCase();
  const isRecord = new Set();
  const identities = createReferenceIdentitySet([oldPath]);
  const context = {
    repoRoot: config.repoRoot, identities, oldPath, newPath,
    referenceFields: configuredReferenceFields(config), dependencyField: config.dependencyField,
  };
  let sources = null;
  const rewrite = (file, content) => {
    const repoint = text => rewriteDocumentReferences(text, { ...context, sourcePath: file, withoutFrontmatter: isRecord.has(file) });
    return isRecord.has(file) ? rewriteRecordHeader(content, repoint) : repoint(content);
  };
  // The stamp each file had when it was last looked at.
  const stamps = new Map();
  const named = new Set();
  const list = () => {
    const { docs, records } = inbound ? referenceSources(config) : { docs: collectDocFiles(config), records: [] };
    sources = inbound ? { docs, records } : null;
    for (const record of records) isRecord.add(record);
    for (const doc of docs) if (!named.has(doc)) { named.add(doc); registerIdentity(identities, doc); }
    return [...docs, ...records];
  };
  // Reads what is new or changed since the last look. `onError` takes what is
  // wrong with one file, where the others still have to be looked at.
  const look = (files, onError = null) => {
    const changed = [];
    if (!inbound) return changed;
    for (const file of files) {
      if (skipped.has(path.resolve(file))) continue;
      const stamp = fileStamp(file);
      if (stamp === null || stamp === stamps.get(file)) continue;
      let content;
      try { content = readFileSync(file, 'utf8'); }
      catch (err) {
        if (vanished(err)) continue;
        if (onError) onError(file, err);
        else if (!isRecord.has(file)) throw err;
        continue;
      }
      // A file another command is still creating is looked at again each time.
      if (!content.startsWith(RESERVATION)) stamps.set(file, stamp);
      if (isRecord.has(file)) {
        // As loose as the rewriter's own prefilter.
        if (!content.includes('%') && !content.includes('\\') && !content.toLowerCase().includes(name)) continue;
        registerIdentity(identities, file);
      }
      changed.push({ file, content });
    }
    return changed;
  };
  const referrersIn = changed => changed.filter(({ file, content }) => rewrite(file, content) !== content).map(item => item.file);

  const held = new Set(referrersIn(look(list())));
  // Every file the move will write, and no other: nothing is done to the rest.
  for (const file of held) {
    try { authorizeManagedSource(file, config, { kind }); }
    catch (err) { if (lstatSync(file, { throwIfNoEntry: false })) throw err; }
  }

  return {
    files: [...held],
    records: [...held].filter(file => isRecord.has(file)),
    rewrite,
    // What the last look listed, for what else has to go through all of it.
    get sources() { return sources; },
    // The moving document itself, with every relative link rebased.
    rebase: content => rewriteDocumentReferences(content, { ...context, sourcePath: oldPath, outputPath: newPath, rebaseAll: true }),
    // Under the locks. A held file is rewritten from what it holds now, however
    // it changed since. Any other that needs a rewrite is not locked, and a lock
    // is never added to a set that is already held, so the move starts again.
    recheck() {
      const now = list();
      const present = new Set(now);
      const missed = referrersIn(look(now)).filter(file => !held.has(file));
      if (missed.length || [...held].some(file => !present.has(file))) throw new StaleReferencePlanError(oldPath, config);
    },
    // After the commit: who has come to name the old path since, and for each
    // file that cannot be told, why. `again` is looked at even if unchanged.
    lateReferrers(again = []) {
      for (const file of again) stamps.delete(file);
      const failed = new Map();
      const referrers = [];
      for (const item of look(list(), (file, err) => failed.set(file, err))) {
        try {
          // Its lock says when a file that is still being created is whole.
          if (item.content.startsWith(RESERVATION)) {
            withPathLocks([item.file], { repoRoot: config.repoRoot, config }, () => { item.content = existsSync(item.file) ? readFileSync(item.file, 'utf8') : ''; });
          }
          if (rewrite(item.file, item.content) !== item.content) referrers.push(item.file);
        } catch (err) { failed.set(item.file, err); }
      }
      return { referrers, failed };
    },
  };
}

class StaleReferencePlanError extends MutationConflictError {
  constructor(oldPath, config) {
    super(`The documents that link ${toRepoPath(oldPath, config.repoRoot)} kept changing while it was being moved. Nothing was changed; run the command again.`);
  }
}

// The first plan and three more.
const REFERENCE_PLAN_ATTEMPTS = 4;

/**
 * Move a document and repoint what links it: the one way archive, status moves
 * and rename do it. `render(content, rebase)` returns the moved document;
 * `rebase` repoints its own links. The rest of `options` is for moveFileAtomic.
 */
export function moveRepointingReferences(oldPath, newPath, config, { render, inbound = true, kind, updates = [], creations = [], ...options }) {
  const companions = [...updates, ...creations].map(item => item.path);
  let plan;
  const move = () => {
    plan = planMovedReferences(oldPath, newPath, config, { skip: companions, inbound, kind });
    return moveFileAtomic(oldPath, newPath, content => render(content, plan.rebase), {
      ...options,
      repoRoot: config.repoRoot,
      config,
      updates: [
        ...plan.files.map(file => ({ path: file, render: content => plan.rewrite(file, content) })),
        ...updates.map(item => (inbound && typeof item.content === 'string' ? { ...item, content: plan.rewrite(item.path, item.content) } : item)),
      ],
      creations,
      verifyPlan: () => plan.recheck(),
    });
  };
  let moved;
  for (let attempt = 1; !moved; attempt++) {
    try { moved = attempt === 1 ? move() : inReplanTurn(config, move); }
    catch (err) {
      if (!(err instanceof StaleReferencePlanError) || attempt >= REFERENCE_PLAN_ATTEMPTS) throw err;
    }
  }
  const repaired = inbound ? repairLateReferrers(plan, oldPath, newPath, config, options.testHooks) : [];
  return { ...moved, updatedPaths: [...new Set([...moved.updatedPaths, ...repaired])], sources: plan.sources };
}

const REPLAN_TURN_TIMEOUT_MS = 60_000;

// Moves of documents that link each other make each other's plans stale. From
// the second plan on they go one at a time, from planning to the end of the
// move, so that each needs one more plan however many there are. The turn holds
// no document. A move that cannot get it goes on without.
function inReplanTurn(config, move) {
  let entered = false;
  try {
    return withPathLocks([path.join(stateDir(config.repoRoot), 'replan')], {
      repoRoot: config.repoRoot, settle: false, timeoutMs: REPLAN_TURN_TIMEOUT_MS, queueTimeoutMs: REPLAN_TURN_TIMEOUT_MS,
    }, () => { entered = true; return move(); });
  } catch (err) {
    if (entered || !(err instanceof MutationLockError)) throw err;
    return move();
  }
}

// A document found in one look can itself be moved before it is repaired, and
// is then under a name only the next look knows.
const LATE_REFERRER_LOOKS = 4;

// The move is done by now, so nothing here may fail it. What cannot be repaired
// is said, because no later part of the command looks at these files.
function repairLateReferrers(plan, oldPath, newPath, config, testHooks) {
  const repaired = new Set();
  let left = new Map();
  // Another document at the old path is what those links mean from then on. A
  // name that differs in case alone can still be the moved one.
  const taken = () => {
    const now = lstatSync(oldPath, { throwIfNoEntry: false });
    const moved = now && lstatSync(newPath, { throwIfNoEntry: false });
    return Boolean(now) && !(moved && moved.dev === now.dev && moved.ino === now.ino);
  };
  const repair = file => withPathLocks([file, oldPath], { repoRoot: config.repoRoot, config }, () => {
    if (taken()) return;
    authorizeManagedSource(file, config, { kind: 'Reference rewrite source' });
    const snapshot = snapshotFile(file);
    const content = plan.rewrite(file, snapshot.content);
    if (content === snapshot.content) return;
    replaceSnapshot(snapshot, content, { repoRoot: config.repoRoot, locked: true });
    repaired.add(file);
  });
  try {
    testHooks?.beforeLateReferrers?.();
    for (let looks = 1; looks <= LATE_REFERRER_LOOKS && !taken(); looks++) {
      const late = plan.lateReferrers(left.keys());
      left = late.failed;
      for (const file of late.referrers) {
        try { repair(file); }
        catch (err) { left.set(file, lstatSync(file, { throwIfNoEntry: false }) ? err : new Error('it was moved or deleted meanwhile')); }
      }
      // Only what another command holds or has moved can come out otherwise.
      if (![...left].some(([file, err]) => err instanceof MutationLockError || !lstatSync(file, { throwIfNoEntry: false }))) break;
    }
  } catch (err) { left.set(null, err); }
  if (left.size) {
    const names = [...left].map(([file, err]) => `${file ? toRepoPath(file, config.repoRoot) : 'documents that changed meanwhile'} (${err.message.split('\n')[0]})`);
    warn(`Links to ${toRepoPath(oldPath, config.repoRoot)} were not repointed in ${names.join(', ')}. Run \`runlist fix-refs\`.`);
  }
  return [...repaired];
}

/** What a move says when the claim on its plan is not the one it was planned with. */
export const claimConflict = repoPath => `${repoPath} was claimed or released by another session while it was being moved. Nothing was changed; look at it and run the command again.`;

/**
 * A claim another session takes on a plan while it is being moved would be left
 * on a path that is gone, so the move is made only while the record of that
 * claim is as it was. Nothing to add where the move writes the record itself.
 */
export function claimGuards(filePath, config, { updates = [], deletions = [], guards = [], archiving = false } = {}) {
  if (asString(parseSimpleFrontmatter(extractFrontmatter(readFileSync(filePath, 'utf8')).frontmatter).type) !== 'plan') return [];
  const repoPath = toRepoPath(filePath, config.repoRoot);
  const record = ownershipPathFor(repoPath, config);
  if ([...updates, ...deletions, ...guards].some(item => path.resolve(item.path) === path.resolve(record))) return [];
  const conflict = claimConflict(repoPath);
  const claim = assertPlanMutationAuthorized(repoPath, config, { sessionId: availableSessionId() });
  // An archive ends a claim it knows of, so this one came after it looked.
  if (archiving && claim?.state === 'owned') throw new MutationConflictError(conflict);
  return [claim ? { path: record, expectedContent: claim.raw, conflict } : { path: record, absent: true, conflict }];
}

function commitLifecycleMutation(filePath, targetPath, config, updates, historyForOldStatus, options = {}) {
  const render = (sourceContent, rebase = null) => {
    const { frontmatter, body } = extractFrontmatter(sourceContent);
    const currentFm = parseSimpleFrontmatter(frontmatter);
    // Recheck the snapshot being committed. The source may have changed since preview.
    if (options.archiving) assertPlanArchivable(currentFm, body, toRepoPath(filePath, config.repoRoot), config);
    const currentOldStatus = asString(currentFm.status) ?? 'unknown';
    let content = renderLifecycleMutation(options.sourceTransform ? options.sourceTransform(sourceContent) : sourceContent,
      updates, historyForOldStatus(currentOldStatus), options);
    const beforeSelfRefs = content;
    if (rebase) content = rebase(content);
    return {
      oldStatus: currentOldStatus,
      content,
      selfRefsFixed: content !== beforeSelfRefs,
    };
  };
  if (targetPath) {
    // A companion prompt created or refreshed by baton links this plan before
    // its status transition decides whether to file it elsewhere. Stamp the
    // destination into that companion before publishing any transaction path.
    const newRepoPath = toRepoPath(targetPath, config.repoRoot);
    const retargetPrompt = item => {
      if (typeof item.content !== 'string') return item;
      const { frontmatter, body } = extractFrontmatter(item.content);
      if (!frontmatter) return item;
      const fm = parseSimpleFrontmatter(frontmatter);
      const linked = asString(fm.plan);
      const resolved = linked ? resolveRefPath(linked, path.dirname(item.path), config.repoRoot) : null;
      if (asString(fm.type) !== 'prompt' || !resolved || path.resolve(resolved) !== path.resolve(filePath)) return item;
      const rewritten = frontmatter.replace(/^plan:[ \t]*\S.*$/m, `plan: ${newRepoPath}`);
      return { ...item, content: `---\n${rewritten}\n---\n${body}` };
    };
    let result;
    const tracked = isTracked(filePath, config.repoRoot);
    const moveResult = moveRepointingReferences(filePath, targetPath, config, {
      render: (sourceContent, rebase) => {
        result = render(sourceContent, rebase);
        return result.content;
      },
      inbound: !options.skipInboundRefs,
      updates: (options.additionalUpdates ?? []).map(retargetPrompt),
      creations: (options.creations ?? []).map(retargetPrompt),
      guards: [...(options.guards ?? []), ...claimGuards(filePath, config, { updates: options.additionalUpdates, guards: options.guards, archiving: options.archiving })],
      gitMove: tracked,
      gitIndex: tracked ? captureGitIndexGeneration(config.repoRoot) : null,
      operation: 'lifecycle-move',
      sessionId: availableSessionId(),
      testHooks: options.testHooks,
    });
    return { ...result, sourceContent: moveResult.source.content, updatedPaths: moveResult.updatedPaths, sources: moveResult.sources };
  }
  if ((options.additionalUpdates?.length ?? 0) > 0 || (options.creations?.length ?? 0) > 0 || (options.guards?.length ?? 0) > 0) {
    const sourceContent = readFileSync(filePath, 'utf8');
    const result = render(sourceContent);
    mutateFileSet({
      updates: [{ path: filePath, expectedContent: sourceContent, content: result.content }, ...(options.additionalUpdates ?? [])],
      creations: options.creations ?? [],
      guards: options.guards ?? [],
    }, { repoRoot: config.repoRoot, config, testHooks: options.testHooks });
    return { ...result, sourceContent, updatedPaths: [] };
  }
  return withPathLocks([filePath], { repoRoot: config.repoRoot, config }, () => {
    const sourceSnapshot = snapshotFile(filePath);
    const result = render(sourceSnapshot.content);
    replaceSnapshot(sourceSnapshot, result.content, { repoRoot: config.repoRoot, locked: true });
    return { ...result, sourceContent: sourceSnapshot.content, updatedPaths: [] };
  });
}

export function updateFrontmatterAtomic(filePath, updates, config, options = {}) {
  return mutateFile(filePath, { repoRoot: config.repoRoot, config }, raw => {
    if (options.expected) {
      const current = parseSimpleFrontmatter(extractFrontmatter(raw).frontmatter);
      for (const [key, value] of Object.entries(options.expected)) {
        if (asString(current[key]) !== value) throw new Error(`${key} changed while the mutation was being prepared.`);
      }
    }
    return renderLifecycleMutation(raw, updates, null);
  });
}

// Before any config the root is the working folder, so prompts sit two levels
// down in docs/prompts/; one an older build saved in a root prompts/ still files
// beside itself until it is carried over (src/naming.mjs).
function defaultTypeDirs(docType, config) {
  if (docType === 'plan') return ['plans'];
  if (docType === 'prompt') return rootIsWorkingFolder(config) ? [PROMPT_DIR, LEGACY_PROMPT_DIR] : ['prompts'];
  const templateDir = config.raw?.templates?.[docType]?.dir;
  return typeof templateDir === 'string' && templateDir ? [templateDir] : [];
}

function findFilingRoot(filePath, fileRoot, docType, config) {
  const relSegments = path.relative(fileRoot, filePath).split(path.sep);
  for (const dirName of defaultTypeDirs(docType, config)) {
    // A template's own dir is one folder name, as it always was.
    const segments = dirName === PROMPT_DIR ? dirName.split('/') : [dirName];
    if (fileRoot.split(path.sep).slice(-segments.length).join('/') === dirName) return fileRoot;
    if (segments.every((segment, i) => relSegments[i] === segment)) return path.join(fileRoot, ...segments);
  }
  return fileRoot;
}

// Base directory a doc archives under. Types in lifecycle.archiveNestedTypes
// (default: prompt) archive into their own <typeDir>/ — yielding
// <typeDir>/<archiveDir> (e.g. docs/prompts/archived/) — so session-local
// prompt churn doesn't bury plans/docs in the shared <root>/<archiveDir>.
// Everything else archives under fileRoot. Used by both runStatus (set
// archived) and runArchive so the two paths stay in lockstep.
export function archiveBaseFor(filePath, fileRoot, docType, config) {
  const nest = config.lifecycle?.archiveNestedTypes?.has(docType) ?? false;
  return nest ? findFilingRoot(filePath, fileRoot, docType, config) : fileRoot;
}

// Best-effort index regen for any doc-set or doc-status mutation. The
// generated block groups by status and embeds per-doc snapshots, so any
// change that affects what would render leaves the index stale. Wrapped
// in try/catch — a regen failure shouldn't undo the successful mutation,
// only warn with the recovery command.
export function regenIndex(config, options = {}) {
  if (!config.indexPath) return false;
  try {
    // Fast path: skip validation/git-staleness/ref-checking — the rendered
    // index file only consumes status/title/snapshot/etc. Validation runs on
    // explicit `runlist check` / `runlist index`. This keeps lifecycle commands
    // snappy on repos with huge git history or heavy `validate` hooks.
    options.testHooks?.beforeClaimIndex?.();
    writeRenderedIndex(() => buildIndex(config, { fast: true }), config, { testHooks: options.testHooks });
    return true;
  } catch (err) {
    if (options.throwOnError) throw err;
    warn(`Could not regenerate index (run \`runlist index\`): ${err.message}`);
    return false;
  }
}

function reconcileClaimOperation(repoPath, config, opts = {}) {
  let current = validatedClaimOperation(repoPath, config);
  if (!current) return { indexRegenerated: false, ownershipChanged: false, hook: 'none', pending: false };
  let indexRegenerated = false;
  let ownershipChanged = false;
  const binding = current.binding;
  if (current.operation.index === 'pending') {
    regenIndex(config, { throwOnError: true, testHooks: opts.testHooks });
    indexRegenerated = true;
    updateOwnershipOperation(repoPath, config, binding, op => { op.index = 'done'; });
    ownershipChanged = true;
    current = validatedClaimOperation(repoPath, config, binding);
    if (!current) throw new Error(`Claim completion was superseded for ${repoPath}.`);
  }
  if (['pending', 'delivering'].includes(current.operation.hook)) {
    if (current.operation.hook === 'pending' && !config.hooks.onPickup) {
      updateOwnershipOperation(repoPath, config, binding, op => {
        op.hook = 'skipped';
        delete op.hookDeliveryToken;
        delete op.hookDeliveryStartedAt;
        delete op.hookDeliveryOwner;
      });
      return { indexRegenerated, ownershipChanged: true, hook: 'skipped', pending: false };
    }
    // Durable outbox contract: retries reuse operationId until the hook returns.
    // Hooks that perform external side effects must deduplicate by operationId.
    // No local protocol can distinguish a crash after the external side effect
    // from a crash before the completion marker is persisted.
    opts.testHooks?.beforeClaimHookInvoke?.({ repoPath, binding });
    const lease = beginClaimHookDelivery(repoPath, config, binding, {
      now: opts.hookLeaseNow,
      leaseMs: opts.hookLeaseMs,
      ownerLiveness: opts.hookOwnerLiveness,
    });
    if (!lease) return { indexRegenerated, ownershipChanged, hook: current.operation.hook, pending: true };
    if (lease.busy) throw new Error(`Claim hook delivery is already in progress for ${repoPath}.`);
    if (!config.hooks.onPickup) {
      skipClaimHookDelivery(repoPath, config, binding, lease.token);
      return { indexRegenerated, ownershipChanged: true, hook: 'skipped', pending: false };
    }
    try {
      const operation = lease.operation;
      const event = { path: repoPath, oldStatus: operation.oldStatus, newStatus: 'in-session', operationId: operation.id };
      config.hooks.onPickup(event);
    } catch (err) {
      abandonClaimHookDelivery(repoPath, config, binding, lease.token);
      throw err;
    }
    finishClaimHookDelivery(repoPath, config, binding, lease.token);
    ownershipChanged = true;
  }
  const after = validatedClaimOperation(repoPath, config, binding);
  return { indexRegenerated, ownershipChanged, hook: after?.operation?.hook ?? 'done', pending: Boolean(after && (after.operation.index === 'pending' || ['pending', 'delivering'].includes(after.operation.hook))) };
}

export function completePlanClaim(repoPath, config, opts = {}) {
  const current = validatedClaimOperation(repoPath, config);
  let skipped = false;
  if (opts.noIndex && current) {
    updateOwnershipOperation(repoPath, config, current.binding, op => { op.index = 'skipped'; });
    skipped = true;
  }
  const result = reconcileClaimOperation(repoPath, config, opts);
  if (skipped) result.ownershipChanged = true;
  return result;
}

export function ensurePlanCompletionBeforeRelease(repoPath, config, opts = {}) {
  const before = validatedClaimOperation(repoPath, config);
  if (!before) return;
  reconcileClaimOperation(repoPath, config, opts);
  const after = validatedClaimOperation(repoPath, config, before.binding);
  if (after && (after.operation.index === 'pending' || ['pending', 'delivering'].includes(after.operation.hook))) {
    throw new Error(`Cannot release ${repoPath}; claim completion is still pending.`);
  }
}

export function planHasPendingCompletion(repoPath, config) {
  const current = validatedClaimOperation(repoPath, config);
  return Boolean(current && (current.operation.index === 'pending' || ['pending', 'delivering'].includes(current.operation.hook)));
}

export function pickupCandidates(index, config, sessionId) {
  return index.docs.filter(doc => pickupFactsForDoc(doc, config, { sessionId }).pickupable);
}

// This is a synchronous read, including during preview and again on the
// source snapshot. An unavailable reader cannot establish that a plan is clear.
export function assertPlanArchivable(fm, body, repoPath, config) {
  if (asString(fm.type) !== 'plan') return;
  const refusal = `Cannot archive ${repoPath}.`;
  if (!inspectCloseout(body).complete) {
    die(`${refusal} Complete \`## Closeout\` with what shipped or why the plan was closed, then retry.`);
  }
  const blocked = walkChecklist(body).find(box => box.mark === '!' && box.text.match(BLOCKED_RE)?.[1] === 'deploy');
  if (blocked) die(`${refusal} Resolve the deploy blocker first: ${blocked.text}`);

  const status = asString(fm.status);
  const read = config.hooks?.owedDeploys;
  if (!read) {
    if (status === 'ready-to-deploy') die(`${refusal} The plan is still ready-to-deploy. Confirm deployment and update its status first.`);
    return;
  }
  let owed;
  try {
    owed = read({ path: repoPath, status });
    if (!Array.isArray(owed) || !owed.every(item => asString(item))) {
      throw new Error('owedDeploys must return an array of nonempty strings.');
    }
  } catch (error) {
    die(`${refusal} Could not verify owed deploys: ${error.message}`);
  }
  if (owed.length) {
    const count = owed.length === 1 ? 'a deploy' : `${owed.length} deploys`;
    die(`${refusal} This plan still owes ${count}: ${owed.join(', ')}. Clear the outstanding work and retry.`);
  }
}

// Plans where to inject the closeout skeleton without writing anything. Returns:
//   { action: 'skip' }                          — section already present
//   { action: 'inject', placement, newBody }    — built body with skeleton inserted
// Placement: just before `## Version History` (so the closeout reads as work
// content, not appendix); falls back to end-of-body if VH is absent.
export function planCloseoutInjection(body, closeout = CLOSEOUT_SKELETON) {
  const { present, historyLine } = inspectCloseout(body);
  if (present) return { action: 'skip' };
  if (historyLine !== null) {
    const lines = body.split('\n');
    const before = lines.slice(0, historyLine).join('\n').trimEnd();
    const rest = lines.slice(historyLine).join('\n');
    return {
      action: 'inject',
      placement: 'before `## Version History`',
      newBody: `${before}\n\n${closeout}\n${rest}`,
    };
  }
  const trimmed = body.replace(/\s+$/, '');
  return {
    action: 'inject',
    placement: 'end of body',
    newBody: `${trimmed}\n\n${closeout}`,
  };
}

// Pick an archive destination that won't clobber an existing record. If
// `<dir>/<basename>` is free, returns it unchanged; otherwise appends a
// numeric suffix (`-2`, `-3`, …) so the slug → path mapping stays readable
// across re-archives (issue #10 finding #6). The pre-0.39.5 behavior used a
// UTC timestamp on collision, which made the second archive's path
// non-deterministic and harder to cross-reference against the original.
function uniqueArchiveTarget(targetDir, basename) {
  const base = path.join(targetDir, basename);
  if (!existsSync(base)) return base;

  const ext = path.extname(basename);
  const stem = basename.slice(0, -ext.length);

  let n = 2;
  let target = path.join(targetDir, `${stem}-${n}${ext}`);
  while (existsSync(target)) {
    n++;
    target = path.join(targetDir, `${stem}-${n}${ext}`);
  }
  return target;
}

/** Where archiving the prompt `file` puts it. */
export function promptArchiveTarget(file, config) {
  return uniqueArchiveTarget(path.join(archiveBaseFor(file, config.docsRoot, 'prompt', config), config.archiveDir), path.basename(file));
}

export async function runStatus(argv, config, opts = {}) {
  const { dryRun } = opts;
  const noIndex = argv.includes('--no-index') || opts.noIndex;
  const showFiles = argv.includes('--show-files') || opts.showFiles;
  argv = argv.filter(a => a !== '--no-index' && a !== '--show-files');
  let note = opts.note ?? null;
  const noteIdx = argv.indexOf('--note');
  if (noteIdx !== -1) {
    note = note ?? argv[noteIdx + 1] ?? null;
    if (!note || note.startsWith('--')) die('--note requires a value: --note "what changed and why"');
    argv = argv.filter((_, i) => i !== noteIdx && i !== noteIdx + 1);
  }
  const input = argv[0];
  let newStatus = argv[1];

  if (!opts.suppressDeprecation) {
    process.stderr.write(dim(config.mode === 'handoffs'
      ? '`runlist status <file> <status>` is deprecated; prefer `runlist set <status> <prompt>` (note: <status> first). Removed in a future major.\n'
      : '`runlist status <file> <status>` is deprecated; prefer `runlist set <status> [<file>]` (note: <status> first; <file> optional when a plan is in-session). Removed in a future major.\n'));
  }

  if (!input) { die('Usage: runlist status <file> <new-status>'); }

  let filePath = resolveDocArg(input, config);
  const sourceAuthorization = authorizeManagedSource(filePath, config, { kind: 'Status source' });
  filePath = sourceAuthorization.path;

  // Determine type-specific or root-specific valid statuses
  const raw = readFileSync(filePath, 'utf8');
  const { frontmatter: fmRaw, body } = extractFrontmatter(raw);
  const parsedFm = parseSimpleFrontmatter(fmRaw);
  const docType = asString(parsedFm.type) ?? null;
  const fileRoot = sourceAuthorization.root.lexicalPath;
  const rootLabel = path.relative(config.repoRoot, fileRoot).split(path.sep).join('/');

  // Build effective valid status set: type > root > global
  let effectiveValid;
  let effectiveOrder;
  if (docType && config.typeStatuses?.has(docType)) {
    effectiveValid = config.typeStatuses.get(docType);
    effectiveOrder = [...effectiveValid];
  } else {
    const rootSet = config.rootValidStatuses?.get(rootLabel);
    effectiveValid = rootSet ?? config.validStatuses;
    effectiveOrder = config.statusOrder;
  }

  if (!newStatus) {
    if (isInteractive()) {
      newStatus = await promptChoice('Which status?', effectiveOrder);
      if (!newStatus) die('No status selected.');
    } else {
      die('Usage: runlist status <file> <new-status>');
    }
  }

  if (!effectiveValid.has(newStatus)) {
    const suggestions = suggestCandidates(newStatus, [...effectiveValid]);
    const hint = suggestions.length ? `\nDid you mean: ${suggestions.join(', ')}?` : '';
    die(`Invalid status: ${newStatus}\nValid: ${[...effectiveValid].join(', ')}${hint}`);
  }

  if (!opts.suppressDeprecation) {
    const delegated = [newStatus, input];
    if (note) delegated.push('--note', note);
    if (noIndex) delegated.push('--no-index');
    if (showFiles) delegated.push('--show-files');
    if (argv.includes('--force')) delegated.push('--force');
    return runSet(delegated, config, { ...opts, suppressDeprecation: true });
  }

  const oldStatus = asString(parsedFm.status);

  if (oldStatus === newStatus) {
    if (!dryRun && (opts.additionalUpdates?.length || opts.creations?.length || opts.guards?.length)) {
      // Guards belong here as much as on the mutating paths below: a caller that
      // asked for the status it already has (baton's prompt-only handoff) decided
      // that from this file's status and then writes only its creations, so the
      // read and the write need something holding the gap.
      mutateFileSet({
        updates: opts.additionalUpdates ?? [],
        creations: opts.creations ?? [],
        guards: opts.guards ?? [],
      }, {
        repoRoot: config.repoRoot,
        config,
        testHooks: opts.testHooks,
      });
    }
    process.stdout.write(`${toRepoPath(filePath, config.repoRoot)}: already ${newStatus}, no changes made.\n`);
    return;
  }

  const today = nowIso();
  const filingRoot = findFilingRoot(filePath, fileRoot, docType, config);
  // Type-aware archive base (prompts nest under their type dir by default);
  // unarchive reuses archiveBase so a prompt restores to its type dir.
  const archiveBase = archiveBaseFor(filePath, fileRoot, docType, config);
  const archiveDir = path.join(archiveBase, config.archiveDir);
  const relFromFilingRoot = path.relative(filingRoot, filePath);
  const relSegments = relFromFilingRoot.split(path.sep);
  const inArchive = isArchivedPath(toRepoPath(filePath, config.repoRoot), config);
  const archiveStatus = config.lifecycle.archiveStatuses.has(newStatus);
  if (archiveStatus) assertPlanArchivable(parsedFm, body, toRepoPath(filePath, config.repoRoot), config);
  const isArchiving = archiveStatus && !inArchive;
  const isUnarchiving = !config.lifecycle.archiveStatuses.has(newStatus) && inArchive;

  // F15 filing: a status with `filed: true` lives in `<root>/<dirName>/`. The
  // current parent dir under root tells us whether the file is in some
  // "bucket" right now. Archiving keeps its own path; filing is a separate
  // primitive that fires only when the new status is filed (and isn't an
  // archive transition — archive wins by being earlier in the conditional).
  const filedStatuses = config.lifecycle.filedStatuses ?? new Map();
  const newFiledDir = filedStatuses.get(newStatus) ?? null;
  const oldFiledDir = oldStatus ? (filedStatuses.get(oldStatus) ?? null) : null;
  const currentBucket = relSegments.length > 1 ? relSegments[0] : null;
  const isFiling = !isArchiving && !isUnarchiving && newFiledDir && currentBucket !== newFiledDir;
  const isUnfiling = !isArchiving && !isUnarchiving && !newFiledDir && oldFiledDir && currentBucket === oldFiledDir;
  const authorizeTarget = targetPath => authorizeManagedDestination(targetPath, config, {
    root: sourceAuthorization.root,
    kind: 'Status move destination',
  }).path;
  let targetDir = null;
  let targetPath = null;
  if (isArchiving) {
    targetDir = archiveDir;
    targetPath = authorizeTarget(uniqueArchiveTarget(targetDir, path.basename(filePath)));
  } else if (isUnarchiving) {
    targetPath = authorizeTarget(path.join(archiveBase, path.basename(filePath)));
  } else if (isFiling) {
    targetDir = path.join(filingRoot, newFiledDir);
    targetPath = authorizeTarget(path.join(targetDir, path.basename(filePath)));
  } else if (isUnfiling) {
    targetPath = authorizeTarget(path.join(filingRoot, path.basename(filePath)));
  }
  if (targetPath && !isArchiving && existsSync(targetPath)) {
    die(`Target already exists: ${toRepoPath(targetPath, config.repoRoot)}`);
  }
  let finalPath = targetPath ?? filePath;
  if(opts.expectedDestination && path.resolve(opts.expectedDestination)!==path.resolve(finalPath))die('Lifecycle destination changed since review; reload before applying.');

  if (dryRun) {
    const prefix = dim('[dry-run]');
    process.stdout.write(`${prefix} Would update frontmatter: status: ${oldStatus ?? 'unknown'} → ${newStatus}, updated: ${today}\n`);
    if (isArchiving) {
      process.stdout.write(`${prefix} Would move: ${toRepoPath(filePath, config.repoRoot)} → ${toRepoPath(targetPath, config.repoRoot)}\n`);
    }
    if (isUnarchiving) {
      process.stdout.write(`${prefix} Would move: ${toRepoPath(filePath, config.repoRoot)} → ${toRepoPath(targetPath, config.repoRoot)}\n`);
    }
    if (isFiling) {
      process.stdout.write(`${prefix} Would file: ${toRepoPath(filePath, config.repoRoot)} → ${toRepoPath(targetPath, config.repoRoot)}\n`);
    }
    if (isUnfiling) {
      process.stdout.write(`${prefix} Would unfile: ${toRepoPath(filePath, config.repoRoot)} → ${toRepoPath(targetPath, config.repoRoot)}\n`);
    }
    if (finalPath !== filePath) {
      const references = planMovedReferences(filePath, finalPath, config);
      if (references.files.length > 0) process.stdout.write(`${prefix} Would update references in ${references.files.length} file(s)\n`);
      for (const record of references.records) process.stdout.write(`${prefix} Would repoint links in record ${toRepoPath(record, config.repoRoot)}\n`);
      reportLeftoverLinks(config, toRepoPath(filePath, config.repoRoot), toRepoPath(finalPath, config.repoRoot), { dryRun: true, prefix: `${prefix} `, sources: references.sources });
    }
    if ((isArchiving || isUnarchiving || isFiling || isUnfiling) && config.indexPath) {
      process.stdout.write(`${prefix} Would regenerate index\n`);
    }
    if (note) {
      process.stdout.write(`${prefix} Would append Version History: - **${today}** Status: ${oldStatus ?? 'unknown'} → ${newStatus} — ${note}\n`);
    }
    process.stdout.write(`${prefix} ${toRepoPath(finalPath, config.repoRoot)}: ${oldStatus ?? 'unknown'} → ${newStatus}\n`);
    return { dryRun: true, oldRepoPath: toRepoPath(filePath, config.repoRoot), newRepoPath: toRepoPath(finalPath, config.repoRoot), touched: [] };
  }

  const mutationResult = commitLifecycleMutation(filePath, targetPath, config, { status: newStatus, updated: today }, currentOld => {
    const currentTransition = `Status: ${currentOld} → ${newStatus}`;
    return note ? `${currentTransition} — ${note}` : `${currentTransition}.`;
  }, {
    archiving: archiveStatus,
    createSection: Boolean(note),
    sourceTransform: opts.sourceTransform,
    additionalUpdates: opts.additionalUpdates,
    creations: opts.creations,
    guards: opts.guards,
    testHooks: opts.testHooks,
  });

  // Any of the four moves above shifts the file's directory, which breaks
  // relative refs in both directions — links FROM the moved file and inbound
  // refs TO it from other docs. runArchive repairs both; mirror that here so
  // the deprecated `runlist status <file> archived` path and the `runlist set`
  // unarchive/file/unfile transitions (which route through runStatus, not
  // runArchive) don't silently leave dangling links.
  const selfRefsFixed = Boolean(mutationResult.selfRefsFixed);
  const inboundRefPaths = mutationResult.updatedPaths ?? [];
  const inboundRefCount = inboundRefPaths.length;

  // Regen the index on every status change — `active → planned` etc. drift
  // the per-status sections just as much as archive crossings. Archive paths
  // also benefit (replaces the previously-gated regen). `--no-index` skips
  // this so concurrent agents can do path-limited commits without pulling
  // each other's uncommitted index changes into the staging area.
  if (noIndex) {
    process.stderr.write(dim('(index not regenerated — run `runlist index` to refresh)\n'));
  } else if (!opts.deferIndex) {
    regenIndex(config);
  }

  process.stdout.write(`${green(toRepoPath(finalPath, config.repoRoot))}: ${oldStatus ?? 'unknown'} → ${newStatus}\n`);
  if (selfRefsFixed) process.stdout.write('Updated references in moved file.\n');
  if (inboundRefCount > 0) process.stdout.write(`Updated references in ${inboundRefCount} file(s).\n`);
  if (finalPath !== filePath) reportLeftoverLinks(config, toRepoPath(filePath, config.repoRoot), toRepoPath(finalPath, config.repoRoot), { sources: mutationResult.sources });

  if (showFiles) {
    const touched = [filePath];
    if (finalPath !== filePath) touched.push(finalPath);
    touched.push(...inboundRefPaths);
    if (config.indexPath && !noIndex && !opts.deferIndex) touched.push(config.indexPath);
    emitFilesFooter(touched, config);
  }

  try { config.hooks.onStatusChange?.({ path: toRepoPath(finalPath, config.repoRoot), oldStatus, newStatus }, {
    oldPath: toRepoPath(filePath, config.repoRoot),
    newPath: toRepoPath(finalPath, config.repoRoot),
  }); } catch (err) { warn(`Hook 'onStatusChange' threw: ${err.message}`); }
  return {
    action: 'status-changed',
    oldRepoPath: toRepoPath(filePath, config.repoRoot),
    newRepoPath: toRepoPath(finalPath, config.repoRoot),
    touched: [toRepoPath(filePath, config.repoRoot), ...(finalPath !== filePath ? [toRepoPath(finalPath, config.repoRoot)] : []), ...inboundRefPaths.map(item => toRepoPath(item, config.repoRoot))],
  };
}

// Atomically claim a plan for this session, then reconcile its generated index
// and pickup hook before printing the card. Backs direct use and next selectors.
export async function startPlan(argv, config, opts = {}) {
  const { dryRun } = opts;
  const json = argv.includes('--json');
  const fullBody = argv.includes('--full');
  const noIndex = argv.includes('--no-index') || opts.noIndex;
  const showFiles = argv.includes('--show-files') || opts.showFiles;
  const force = argv.includes('--force') || opts.force;
  let input = argv.find(a => !a.startsWith('-'));

  // Interactive: pick from active/planned plans
  if (!input) {
    if (!isInteractive()) die('Usage: runlist use <plan>');
    const index = buildIndex(config);
    const sessionId = authoritativeSessionId();
    const candidates = pickupCandidates(index, config, sessionId);
    if (candidates.length === 0) die('No pickup-able plans.');
    const labelFor = (d) => `${d.title} (${d.status}) — ${d.path}`;
    const choice = await promptChoice('Pick a plan:', candidates.map(labelFor));
    if (!choice) die('No plan selected.');
    const idx = candidates.findIndex(d => choice === labelFor(d));
    if (idx === -1) die('No plan selected.');
    input = candidates[idx].path;
  }

  let filePath = resolveDocArg(input, config);
  filePath = authorizeManagedSource(filePath, config, { kind: 'Plan start source' }).path;

  let raw = readFileSync(filePath, 'utf8');
  let fmRaw, body, parsedFm;
  try {
    ({ frontmatter: fmRaw, body } = extractFrontmatter(raw));
    if (!fmRaw) throw new Error('missing frontmatter');
    parsedFm = parseSimpleFrontmatter(fmRaw);
  } catch {
    die(`Malformed plan document: ${toRepoPath(filePath, config.repoRoot)}`);
  }
  const docType = asString(parsedFm.type) ?? null;
  const oldStatus = asString(parsedFm.status);
  const title = asString(parsedFm.title) ?? path.basename(filePath, '.md');
  const repoPath = toRepoPath(filePath, config.repoRoot);

  const sessionId = dryRun ? (availableSessionId() ?? '__dry-run-no-session__') : authoritativeSessionId();
  const ownership = readPlanOwnership(repoPath, config);
  if (force) assertHookDeliveryTakeoverSafe(ownership, {
    now: opts.hookLeaseNow,
    leaseMs: opts.hookLeaseMs,
    ownerLiveness: opts.hookOwnerLiveness,
  });
  let disposition = classifyPlanPickup({
    type: docType,
    status: oldStatus,
    ownerLiveness: ownershipLiveness(ownership),
    validStatuses: config.typeStatuses?.get('plan') ?? config.validStatuses,
    startableStatuses: config.lifecycle.startableStatuses,
    terminalStatuses: config.lifecycle.terminalStatuses,
    archiveStatuses: config.lifecycle.archiveStatuses,
    physicallyArchived: isArchivedPath(repoPath, config),
    ownership,
    sessionId,
    malformed: false,
  });
  if (force && ['busy', 'ownership-corrupt'].includes(disposition.kind)) {
    disposition = classifyPlanPickup({
      type: docType, status: oldStatus,
      validStatuses: config.typeStatuses?.get('plan') ?? config.validStatuses,
      startableStatuses: config.lifecycle.startableStatuses,
      terminalStatuses: config.lifecycle.terminalStatuses,
      archiveStatuses: config.lifecycle.archiveStatuses,
      physicallyArchived: isArchivedPath(repoPath, config), ownership: null, sessionId, malformed: false,
    });
  }
  if (!disposition.pickupable) {
    const detail = disposition.kind === 'busy' ? ` (owned by ${disposition.owner})` : '';
    die(`Plan cannot be picked up: ${disposition.kind}${detail}\n  ${repoPath}`);
  }
  const today = nowIso();
  const adopted = !dryRun && adoptsUnclaimedPlan(disposition, ownership);
  if (dryRun) {
    if (disposition.kind === 'resume') {
      process.stderr.write(`${dim('[dry-run]')} Already in-session: ${repoPath}\n`);
    } else if (disposition.kind === 'adopt') {
      process.stderr.write(`${dim('[dry-run]')} Would adopt unowned in-session plan: ${repoPath}\n`);
    } else {
      process.stderr.write(`${dim('[dry-run]')} Would update: status: ${oldStatus} → in-session, updated: ${today}\n`);
    }
  } else if (disposition.kind !== 'resume') {
    const history = opts.note
      ? `Started (${oldStatus} → in-session) — ${opts.note}`
      : `Started (${oldStatus} → in-session).`;
    const rendered = disposition.kind === 'start'
      ? renderLifecycleMutation(raw, { status: 'in-session', updated: today }, history, { createSection: true })
      : null;
    commitPlanClaim({ filePath, repoPath, sourceContent: raw, renderedContent: rendered,
      ownership, sessionId, now: today, config, testHooks: opts.testHooks });
    // Written as soon as the claim commits: an index or hook failure below ends
    // the command, and the retry reads as a resume, so this is the only chance.
    if (adopted) process.stderr.write(unclaimedAdoptionNotice(repoPath));
  }

  if (!dryRun) {
    if (noIndex) {
      const current = validatedClaimOperation(repoPath, config);
      if (current) updateOwnershipOperation(repoPath, config, current.binding, op => { op.index = 'skipped'; });
    }
    reconcileClaimOperation(repoPath, config, { ...opts, oldStatus });
    raw = readFileSync(filePath, 'utf8');
    ({ body } = extractFrontmatter(raw));
  }

  if (opts.quiet) {
    // Prompt consume owns the user-facing output; the transition is identical.
  } else if (json) {
    const card = buildCard(filePath, raw, config);
    process.stdout.write(JSON.stringify({
      path: repoPath, oldStatus, newStatus: 'in-session', title,
      body: body?.trim() ?? '',
      card,
      adopted,
      ...(opts.gates ? {gates:opts.gates} : {}),
    }, null, 2) + '\n');
  } else {
    // A session re-reading its own plan started nothing, and printing a status
    // change would suggest it had.
    if (disposition.kind === 'resume') process.stderr.write(`${green('▶ Already yours')}: ${repoPath} (in-session)\n\n`);
    else process.stderr.write(`${green('▶ Started')}: ${repoPath} (${oldStatus ?? 'unset'} → in-session)\n\n`);
    if (fullBody) {
      const header = `[runlist] in-session: ${repoPath} — close with: runlist set <status> ${repoPath}\n---\n`;
      process.stdout.write(header);
      const content = (body ?? '').trim();
      if (content) process.stdout.write(content + '\n');
    } else {
      const card = buildCard(filePath, raw, config);
      process.stdout.write(renderCard(card));
    }
  }

  if (!json && !opts.quiet && opts.gates) {
    process.stdout.write(gateLines(opts.gates).join('\n') + '\n');
    if(opts.gates.omitted) process.stdout.write(`  +${opts.gates.omitted} gates omitted; runlist deps ${repoPath} --json\n`);
  }

  if (showFiles && disposition.kind === 'start') {
    const touched = [filePath];
    if (config.indexPath && !noIndex && !opts.deferIndex) touched.push(config.indexPath);
    emitFilesFooter(touched, config);
  }

  return { path: repoPath, oldStatus, disposition: disposition.kind };
}

function linksNotSearched(oldRepoPath, newRepoPath) {
  return `Archiving a prompt does not look for links to it. To repoint them, run \`runlist fix-refs\` for documents and \`runlist refs ${oldRepoPath} ${newRepoPath} --fix\` for other files.\n`;
}

export function runArchive(argv, config, opts = {}) {
  const { dryRun, out = process.stdout } = opts;
  const force = argv.includes('--force') || opts.force;
  const noIndex = argv.includes('--no-index') || opts.noIndex;
  const showFiles = argv.includes('--show-files') || opts.showFiles;
  const closeoutTemplate = argv.includes('--closeout-template');
  const fixCodeRefs = argv.includes('--fix-refs') || opts.fixRefs;
  const codeRefStrings = argv.includes('--strings');
  argv = argv.filter(a => a !== '--no-index' && a !== '--show-files' && a !== '--closeout-template' && a !== '--force'
    && a !== '--fix-refs' && a !== '--strings');
  let note = opts.note ?? null;
  const noteIdx = argv.indexOf('--note');
  if (noteIdx !== -1) {
    note = note ?? argv[noteIdx + 1] ?? null;
    if (!note || note.startsWith('--')) die('--note requires a value: --note "what shipped / why closed"');
    argv = argv.filter((_, i) => i !== noteIdx && i !== noteIdx + 1);
  }
  const input = argv[0];

  if (!input) { die('Usage: runlist archive <file>'); }

  let filePath = resolveDocArg(input, config);
  const sourceAuthorization = authorizeManagedSource(filePath, config, { kind: 'Archive source' });
  filePath = sourceAuthorization.path;

  const archiveFileRoot = sourceAuthorization.root.lexicalPath;
  const relFromRoot = path.relative(archiveFileRoot, filePath);
  // Segment-membership covers both single-root (`<root>/archived/foo.md`) and
  // multi-root (`<type-root>/archived/foo.md`) layouts. The older
  // startsWith-only check missed nested cases where archived/ wasn't the first
  // segment under the resolved root.
  const inArchiveDir = relFromRoot.split(path.sep).includes(config.archiveDir);

  const raw = readFileSync(filePath, 'utf8');
  const { frontmatter, body } = extractFrontmatter(raw);
  const parsed = parseSimpleFrontmatter(frontmatter);
  const oldStatus = asString(parsed.status) ?? 'unknown';
  // A prompt is session-local, so whatever archives one leaves links to it as
  // they are: finding them reads, and the move then locks, every document.
  const skipInboundRefs = opts.skipInboundRefs || asString(parsed.type) === 'prompt';
  const archiveRepoPath = toRepoPath(filePath, config.repoRoot);
  const archiveOwnership = asString(parsed.type) === 'plan' ? readPlanOwnership(archiveRepoPath, config) : null;
  const releasingOwnership = asString(parsed.type) === 'plan'
    && (oldStatus === 'in-session' || archiveOwnership?.state === 'owned' || archiveOwnership?.corrupt);
  const releaseSessionId = releasingOwnership ? authoritativeSessionId() : null;
  if (releasingOwnership) assertPlanMutationAuthorized(archiveRepoPath, config, { sessionId: releaseSessionId, force });
  // Preserve a configured custom archive status (e.g. `done` with archive:true)
  // when one is threaded through from `runlist set <archive-status>`. Fall back to
  // the canonical `archived`, or — if the config has no `archived` at all — its
  // first declared archive status, so we never write a status the config can't
  // validate.
  const archiveStatuses = config.lifecycle.archiveStatuses;
  const defaultArchiveStatus = archiveStatuses.has('archived')
    ? 'archived'
    : (archiveStatuses.values().next().value ?? 'archived');
  const targetStatus = opts.archiveStatus ?? defaultArchiveStatus;

  if (inArchiveDir && oldStatus === targetStatus) die(`Already archived: ${archiveRepoPath}`);

  const closeoutAction = closeoutTemplate ? planCloseoutInjection(body) : null;
  if (asString(parsed.type) === 'plan' && closeoutAction?.action === 'inject') {
    // Scaffolding is a separate edit. Keep the status, claim and references intact.
    if (!dryRun) {
      const closeout = projectCloseout({ frontmatter: parsed, body, filePath }, config);
      const { newBody } = planCloseoutInjection(body, closeout);
      mutateFile(filePath, { repoRoot: config.repoRoot, config }, current => {
        if (current !== raw) throw new Error(`${archiveRepoPath} changed while preparing the closeout. Retry.`);
        return renderLifecycleMutation(current, {}, null, { bodyTransform: () => newBody });
      });
    }
    out.write(`${dryRun ? '[dry-run] Would inject' : 'Injected'} \`## Closeout\` template in ${archiveRepoPath} (${closeoutAction.placement}). Plan remains in place. Fill it in and rerun archive.\n`);
    const source = dryRun ? describeCloseoutSource(config) : null;
    if (source) out.write(`${dim('[dry-run]')} The closeout would come ${source}.\n`);
    if (!dryRun && showFiles) emitFilesFooter([archiveRepoPath], config);
    return { action: 'template', dryRun, touched: dryRun ? [] : [archiveRepoPath] };
  }
  assertPlanArchivable(parsed, body, archiveRepoPath, config);
  if (releasingOwnership && !dryRun) ensurePlanCompletionBeforeRelease(archiveRepoPath, config, { testHooks: opts.testHooks });
  if (releasingOwnership && dryRun && planHasPendingCompletion(archiveRepoPath, config)) {
    out.write(`${dim('[dry-run]')} Pending claim completion would block this release.\n`);
  }
  const releaseUpdate = releasingOwnership
    ? prepareOwnershipRelease(archiveRepoPath, config, { sessionId: releaseSessionId, force })
    : null;

  // Heal stuck frontmatter in place when the file is already under archiveDir/.
  if (inArchiveDir) {
    const today = nowIso();
    const repoPathHeal = toRepoPath(filePath, config.repoRoot);
    if (dryRun) {
      const prefix = dim('[dry-run]');
      out.write(`${prefix} Would heal frontmatter in place: status: ${oldStatus} → ${targetStatus}, updated: ${today}\n`);
      out.write(`${prefix} Would skip git mv (file already under \`${config.archiveDir}/\`)\n`);
      return;
    }
    commitLifecycleMutation(filePath, null, config, { status: targetStatus, updated: today },
      currentOld => `Archived (frontmatter healed in place from \`${currentOld}\`)${note ? ` — ${note}` : '.'}`,
      {
        archiving: true,
        createSection: Boolean(note),
        additionalUpdates: [...(opts.additionalUpdates ?? []), ...(releaseUpdate ? [releaseUpdate] : [])],
        creations: opts.creations,
        guards: opts.guards,
        testHooks: opts.testHooks,
        sourceTransform: opts.sourceTransform,
      });
    if (!noIndex && !opts.deferIndex) regenIndex(config);
    out.write(`${green('✓ Healed')}: ${repoPathHeal} (${oldStatus} → ${targetStatus}; file already under \`${config.archiveDir}/\`)\n`);
    const touched = [repoPathHeal];
    if (config.indexPath && !noIndex && !opts.deferIndex) touched.push(config.indexPath);
    if (showFiles) emitFilesFooter(touched, config);
    return {
      action: 'healed',
      oldRepoPath: repoPathHeal,
      newRepoPath: repoPathHeal,
      touched,
    };
  }

  let committedCloseoutAction = closeoutAction;

  const today = nowIso();
  // Type-aware: prompts archive under docs/prompts/archived/ by default (see
  // archiveBaseFor); plans/docs keep the shared <root>/archived/.
  const targetDir = path.join(archiveBaseFor(filePath, archiveFileRoot, asString(parsed.type), config), config.archiveDir);
  const targetPath = authorizeManagedDestination(uniqueArchiveTarget(targetDir, path.basename(filePath)), config, {
    root: sourceAuthorization.root,
    kind: 'Archive destination',
  }).path;
  const oldRepoPath = toRepoPath(filePath, config.repoRoot);
  const newRepoPath = toRepoPath(targetPath, config.repoRoot);
  if(opts.expectedDestination && path.resolve(opts.expectedDestination)!==path.resolve(targetPath))die('Lifecycle destination changed since review; reload before applying.');

  if (dryRun) {
    const prefix = dim('[dry-run]');
    if (closeoutAction?.action === 'inject') {
      out.write(`${prefix} Would inject \`## Closeout\` template (${closeoutAction.placement})\n`);
    } else if (closeoutAction?.action === 'skip') {
      out.write(`${prefix} \`## Closeout\` section already present — no injection\n`);
    }
    out.write(`${prefix} Would update frontmatter: status: ${oldStatus} → ${targetStatus}, updated: ${today}\n`);
    if (note) {
      out.write(`${prefix} Would append Version History: - **${today}** Archived — ${note}\n`);
    }
    out.write(`${prefix} Would move: ${oldRepoPath} → ${newRepoPath}\n`);
    if (config.indexPath && !noIndex && !opts.deferIndex) out.write(`${prefix} Would regenerate index\n`);
    if (config.indexPath && noIndex) out.write(`${prefix} Would skip index regen (--no-index)\n`);

    let sources = null;
    if (!skipInboundRefs) {
      const references = planMovedReferences(filePath, targetPath, config);
      sources = references.sources;
      if (references.files.length > 0) {
        out.write(`${prefix} Would update references in ${references.files.length} file(s)\n`);
      }
      for (const record of references.records) out.write(`${prefix} Would repoint links in record ${toRepoPath(record, config.repoRoot)}\n`);
    }

    if (!skipInboundRefs) {
      reportLeftoverLinks(config, oldRepoPath, newRepoPath, { fix: fixCodeRefs, dryRun: true, out, prefix: `${prefix} `, sources });
      reportMovedCodeRefs(config, oldRepoPath, newRepoPath, { dryRun: true, out, prefix: `${prefix} ` });
    } else if (fixCodeRefs) out.write(`${prefix} ${linksNotSearched(oldRepoPath, newRepoPath)}`);

    // Preview onArchive hook fire
    if (config.hooks?.onArchive) {
      out.write(`${prefix} Would fire hook: onArchive\n`);
    }
    return { dryRun: true, oldRepoPath, newRepoPath, touched: [] };
  }

  const mutationResult = commitLifecycleMutation(filePath, targetPath, config, { status: targetStatus, updated: today },
    () => note ? `Archived — ${note}` : 'Archived.', {
      archiving: true,
      createSection: Boolean(note),
      testHooks: opts.testHooks,
      additionalUpdates: [...(opts.additionalUpdates ?? []), ...(releaseUpdate ? [{ ...releaseUpdate, conflict: claimConflict(oldRepoPath) }] : [])],
      creations: opts.creations,
      guards: opts.guards,
      skipInboundRefs,
      sourceTransform: opts.sourceTransform,
      bodyTransform: closeoutTemplate ? currentBody => {
        committedCloseoutAction = planCloseoutInjection(currentBody);
        return committedCloseoutAction.action === 'inject' ? committedCloseoutAction.newBody : currentBody;
      } : null,
    });

  const selfRefsFixed = mutationResult.selfRefsFixed;
  const refTouchedPaths = mutationResult.updatedPaths;
  const updatedRefCount = refTouchedPaths.length;

  const indexRegenerated = !noIndex && !opts.deferIndex ? regenIndex(config) : false;

  out.write(`${green('Archived')}: ${oldRepoPath} → ${newRepoPath}\n`);
  if (committedCloseoutAction?.action === 'inject') {
    out.write(`Injected \`## Closeout\` template — fill in: outcomes, key commits, deferrals.\n`);
  } else if (committedCloseoutAction?.action === 'skip') {
    out.write(dim('(closeout template skipped — `## Closeout` section already present)\n'));
  }
  if (selfRefsFixed) out.write('Updated references in archived file.\n');
  if (updatedRefCount > 0) out.write(`Updated references in ${updatedRefCount} file(s).\n`);
  // The doc-root repair above is committed. Links in other Markdown and the
  // code roots are separate sweeps outside the move transaction, so they are
  // reported and the write waits for --fix-refs.
  let leftoverWritten = [];
  if (!skipInboundRefs) {
    leftoverWritten = reportLeftoverLinks(config, oldRepoPath, newRepoPath, { fix: fixCodeRefs, out, sources: mutationResult.sources }).written;
    reportMovedCodeRefs(config, oldRepoPath, newRepoPath, { fix: fixCodeRefs, strings: codeRefStrings, out });
  } else if (fixCodeRefs) out.write(linksNotSearched(oldRepoPath, newRepoPath));
  if (config.indexPath && indexRegenerated) out.write('Index regenerated.\n');
  if (config.indexPath && noIndex) out.write(dim('(index not regenerated — run `runlist index` to refresh)\n'));

  const touched = [oldRepoPath, newRepoPath, ...refTouchedPaths, ...leftoverWritten];
  if (config.indexPath && indexRegenerated) touched.push(config.indexPath);
  if (showFiles) emitFilesFooter(touched, config);

  try { config.hooks.onArchive?.({ path: newRepoPath, oldStatus }, { oldPath: oldRepoPath, newPath: newRepoPath }); } catch (err) { warn(`Hook 'onArchive' threw: ${err.message}`); }

  return {
    action: 'archived',
    oldRepoPath,
    newRepoPath,
    touched,
    referencePaths: refTouchedPaths.map(item => toRepoPath(item, config.repoRoot)),
    indexRegenerated,
    consumedBody: extractFrontmatter(mutationResult.sourceContent).body,
    consumedFrontmatter: parseSimpleFrontmatter(extractFrontmatter(mutationResult.sourceContent).frontmatter),
  };
}

// Unified status-transition verb. Collapses status/archive/release into one
// signature — `runlist set <status> [<path>]` — and dispatches to the right
// plumbing based on the *target* status:
//   - target in archiveStatuses (and file not already archived) → runArchive
//     (gets us ref-fixing + atomic ownership release + closeout-template offer)
//   - source = in-session, target != in-session                → runStatus +
//     atomic release of the ownership record
//   - everything else (incl. unarchive, plain transitions)     → runStatus
//
// Path is inferred from the calling session's valid ownership record when omitted. With
// zero records, ambiguity, or corruption, we refuse and ask for explicit `<path>` instead
// of guessing.
//
// `runlist set in-session <path>` routes through the exact same claim transition
// as `runlist use`, including history, ownership, index, and hook completion.

// Did THIS session already hand off via `runlist baton`? The journal records the
// top-level argv of every invocation; a successful `baton …` means a resume
// prompt was saved this session, so the closure nudge would be redundant. Best
// effort — a disabled journal degrades to "might nudge," which is harmless for
// an advisory line. (baton's own internal `runSet` is suppressed by `viaBaton`,
// since its journal entry isn't written until the process exits.)
function batonSavedThisSession(config) {
  const sid = currentSessionId();
  let entries = [];
  try { entries = readJournalEntries(config); } catch { return false; }
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.sid === sid && (e.exit ?? 0) === 0 && Array.isArray(e.argv) && e.argv[0] === 'baton') return true;
  }
  return false;
}

const SET_USAGE = 'Usage: runlist set <status> [<file>] [--next-step "<text>"] [--current-state "<text>"]\n       runlist set [<file>] --next-step "<text>" [--current-state "<text>"]';

function isKnownStatus(config, word) {
  if (!word) return false;
  if (config.validStatuses?.has(word)) return true;
  for (const statuses of config.typeStatuses?.values() ?? []) if (statuses.has(word)) return true;
  for (const statuses of config.rootValidStatuses?.values() ?? []) if (statuses.has(word)) return true;
  return false;
}

function writeDocFields(filePath, repoPath, fields, config, { dryRun = false, note = null } = {}) {
  const names = Object.keys(fields).join(' and ');
  if (dryRun) {
    for (const [key, value] of Object.entries(fields)) process.stdout.write(`${dim('[dry-run]')} Would write ${key}: ${value}\n`);
    if (note) process.stdout.write(`${dim('[dry-run]')} Would append Version History: ${names} — ${note}\n`);
    return { dryRun: true, oldRepoPath: repoPath, newRepoPath: repoPath, written: fields };
  }
  mutateFile(filePath, { repoRoot: config.repoRoot, config }, raw =>
    renderLifecycleMutation(applyFieldUpdates(raw, fields), { updated: nowIso() }, note ? `Updated ${names} — ${note}` : null, { createSection: Boolean(note) }));
  process.stdout.write(`${green(repoPath)}: wrote ${names}\n`);
  return { oldRepoPath: repoPath, newRepoPath: repoPath, written: fields };
}

// A status configured with `requiresClosedBoxes` (src/config.mjs) is refused
// while the document has an open box, counted as `runlist show` counts them.
function assertClosedBoxes(filePath, repoPath, newStatus, docType, config, { force = false } = {}) {
  const rule = config.lifecycle.closedBoxesRule?.(newStatus, docType ?? null);
  if (!rule) return;
  const { body } = extractFrontmatter(normalizeEol(readFileSync(filePath, 'utf8')));
  const open = walkChecklist(body).filter(box => box.open).length;
  if (!open) return;
  if (force) {
    warn(`${repoPath} has ${open} open box${open === 1 ? '' : 'es'}; setting ${newStatus} anyway (--force).`);
    return;
  }
  const slug = path.basename(filePath, '.md');
  const hint = (rule.hint ?? 'Close the open boxes first.').replaceAll('{slug}', slug).replaceAll('{path}', repoPath);
  die(`${repoPath} has ${open} open box${open === 1 ? '' : 'es'}; ${newStatus} needs every box closed. Nothing was changed.\n${hint}\nList them with \`runlist show ${repoPath}\`; --force sets it anyway.`);
}

export async function runSet(argv, config, opts = {}) {
  const { dryRun } = opts;
  const noIndex = argv.includes('--no-index');
  const showFiles = argv.includes('--show-files');
  const force = argv.includes('--force') || opts.force;
  argv = argv.filter(a => a !== '--no-index' && a !== '--show-files' && a !== '--force');
  let note = opts.note ?? null;
  const noteIdx = argv.indexOf('--note');
  if (noteIdx !== -1) {
    note = note ?? argv[noteIdx + 1] ?? null;
    if (!note || note.startsWith('--')) die('--note requires a value: --note "what changed and why"');
    argv = argv.filter((_, i) => i !== noteIdx && i !== noteIdx + 1);
  }

  const fields = {};
  for (const [flag, key] of Object.entries(PLAN_FIELD_FLAGS)) {
    const idx = argv.indexOf(flag);
    if (idx === -1) continue;
    const value = argv[idx + 1];
    if (value === undefined || value.startsWith('--')) die(`${flag} needs a value: ${flag} "<text>"`);
    fields[key] = checkedFieldValue(flag, value);
    argv = argv.filter((_, i) => i !== idx && i !== idx + 1);
  }
  const writingFields = Object.keys(fields).length > 0;

  let newStatus = argv[0] ?? null;
  let input = argv[1];
  // With a field flag the status is optional, so a lone word that is not a
  // status names the document.
  if (writingFields && argv.length === 1 && !isKnownStatus(config, newStatus)) {
    input = newStatus;
    newStatus = null;
  }

  if (!newStatus && !writingFields) die(SET_USAGE);
  if (!writingFields && argv.length === 2 && !isKnownStatus(config, argv[0]) && isKnownStatus(config, argv[1])) {
    die(`The status comes first: runlist set ${argv[1]} ${argv[0]}\n${SET_USAGE}`);
  }
  if (writingFields && newStatus === 'in-session') {
    die('--next-step and --current-state do not combine with in-session. Claim the plan with `runlist set in-session <file>`, then write the fields with `runlist set <file> --next-step "<text>"`.');
  }
  if (writingFields && config.lifecycle.archiveStatuses.has(newStatus)) {
    die(`--next-step and --current-state do not combine with ${newStatus}; an archived plan has no next step.`);
  }
  let sessionId = null;
  // Where planning is off there is no claimed plan to default to.
  if (!input && config.mode === 'handoffs') die(`Name the prompt to change: runlist set ${newStatus ?? '<status>'} <prompt>`);
  if (!input) {
    sessionId = authoritativeSessionId();
    const owned = listOwnedPlans(config, sessionId);
    if (owned.length !== 1 || owned.diagnostics?.length) {
      const diagnostics = owned.diagnostics?.length ? `\nIgnored ownership records:\n${owned.diagnostics.map(d => `  ${d}`).join('\n')}` : '';
      die(`No-target set requires exactly one valid in-session plan owned by this session; found ${owned.length}. Pass an explicit path.${diagnostics}`);
    }
    input = owned[0].plan;
  }

  let filePath = resolveDocArg(input, config);
  filePath = authorizeManagedSource(filePath, config, { kind: 'Set source' }).path;
  const repoPath = toRepoPath(filePath, config.repoRoot);

  if (newStatus === 'in-session') {
    const args = [filePath];
    if (noIndex) args.push('--no-index');
    if (showFiles) args.push('--show-files');
    if (force) args.push('--force');
    return startPlan(args, config, { ...opts, force, note });
  }

  let oldFm = null;
  try { oldFm = parseSimpleFrontmatter(extractFrontmatter(readFileSync(filePath, 'utf8')).frontmatter); } catch { /* runStatus reports malformed docs */ }
  const oldOwnership = asString(oldFm?.type) === 'plan' ? readPlanOwnership(repoPath, config) : null;
  const claimed = asString(oldFm?.type) === 'plan'
    && (asString(oldFm?.status) === 'in-session' || oldOwnership?.state === 'owned' || oldOwnership?.corrupt);

  // Fields with no status change write in place and keep any claim: the same
  // ownership check a release makes, and nothing released.
  if (writingFields && (!newStatus || newStatus === asString(oldFm?.status))) {
    if (claimed) {
      sessionId ??= opts.sessionId ?? authoritativeSessionId();
      assertPlanMutationAuthorized(repoPath, config, { sessionId, force });
    }
    return writeDocFields(filePath, repoPath, fields, config, { dryRun, note });
  }

  if (newStatus && newStatus !== asString(oldFm?.status)) assertClosedBoxes(filePath, repoPath, newStatus, asString(oldFm?.type), config, { force });

  const inArchive = isArchivedPath(toRepoPath(filePath, config.repoRoot), config);

  if (config.lifecycle.archiveStatuses.has(newStatus) && !inArchive) {
    const archiveArgs = [filePath];
    if (noIndex) archiveArgs.push('--no-index');
    if (showFiles) archiveArgs.push('--show-files');
    // Preserve the exact target status — a config may name its archive status
    // `done` (with archive:true) rather than `archived`. Without this, runArchive
    // would silently rewrite it to `archived`.
    return runArchive(archiveArgs, config, {
      dryRun, note, archiveStatus: newStatus, force, testHooks: opts.testHooks, deferIndex: opts.deferIndex,
      additionalUpdates: opts.additionalUpdates,
      creations: opts.creations,
      guards: opts.guards,
      expectedDestination: opts.expectedDestination,
    });
  }

  const releasing = claimed;
  if (releasing) {
    // opts.sessionId lets a repair caller supply the operator identity. Only
    // `doctor --claims` passes it: releasing a claim stamps the id into the
    // tombstone as provenance and takes nothing, so demanding an *authoritative*
    // one of the repairer is backwards for the command that exists to unwedge
    // sessions — it made the recovery path unusable from any shell without a
    // session of its own (a bare login shell, cron, CI).
    sessionId ??= opts.sessionId ?? authoritativeSessionId();
    assertPlanMutationAuthorized(repoPath, config, { sessionId, force });
    if (!dryRun) ensurePlanCompletionBeforeRelease(repoPath, config, { testHooks: opts.testHooks });
    else if (planHasPendingCompletion(repoPath, config)) process.stderr.write(`${dim('[dry-run]')} Pending claim completion would block this release.\n`);
  }

  // Two advisory reminders, both computed from one pre-transition frontmatter
  // read (a non-archive `set` never moves the file, so the path stays valid).
  // Advisory only — never block the transition.
  let partialReminder = false;
  let batonNudge = false;
  try {
    const { frontmatter: fmRaw, body } = extractFrontmatter(readFileSync(filePath, 'utf8'));
    const fm = parseSimpleFrontmatter(fmRaw);

    // `partial` promises a successor tracking the deferred tail. When neither a
    // --note nor any doc reference exists to point at it, remind.
    if (newStatus === 'partial' && !note) {
      const related = fm.related_plans;
      const hasRelated = Array.isArray(related) ? related.length > 0 : Boolean(asString(related)?.trim());
      partialReminder = !hasRelated && !/[\w./-]+\.md\b/.test(body);
    }

    // Baton-on-exit backstop (the one core-loop step with no other mechanical
    // catch). Fire ONLY on the baton-less in-session release: a plan you were
    // actively working (old status `in-session`) is being parked at a
    // non-terminal stop status while a known next pickup (`next_step`) remains,
    // and no baton was saved this session. `archived` never reaches here (routed
    // to runArchive above), so this can't fire on a fully-done close. Gating on
    // `in-session` keeps it off pure triage of never-started plans — where no
    // session work is owed a handoff — which is how the nag-fatigue risk is
    // managed. Suppressed for baton's own internal release via `opts.viaBaton`.
    if (!opts.viaBaton) {
      const docType = asString(fm.type) ?? 'plan';
      const oldStatus = asString(fm.status);
      const nextStep = asString(fm.next_step)?.trim();
      batonNudge = docType === 'plan'
        && oldStatus === 'in-session'
        && newStatus !== 'in-session'
        && Boolean(nextStep)
        && !batonSavedThisSession(config);
    }
  } catch { /* advisory only */ }

  const statusArgs = [filePath, newStatus];
  if (noIndex) statusArgs.push('--no-index');
  if (showFiles) statusArgs.push('--show-files');
  const releaseUpdate = releasing
    ? prepareOwnershipRelease(repoPath, config, { sessionId, force })
    : null;
  if (writingFields && dryRun) {
    for (const [key, value] of Object.entries(fields)) process.stdout.write(`${dim('[dry-run]')} Would write ${key}: ${value}\n`);
  }
  const result = await runStatus(statusArgs, config, {
    dryRun,
    suppressDeprecation: true,
    note,
    sourceTransform: writingFields ? raw => applyFieldUpdates(raw, fields) : undefined,
    additionalUpdates: [...(opts.additionalUpdates ?? []), ...(releaseUpdate ? [releaseUpdate] : [])],
    creations: opts.creations,
    guards: opts.guards,
    testHooks: opts.testHooks,
    deferIndex: opts.deferIndex,
    expectedDestination: opts.expectedDestination,
  });

  if (!dryRun) {
    if (partialReminder) {
      warn('partial usually references the successor plan tracking the tail — add a link to the body, or rerun with --note "tail tracked in <plan>".');
    }
    if (batonNudge) {
      // `@<draft-file>` stays an obvious metavariable: the old `@draft` read as
      // a runnable path and got copied verbatim into failing batons. If it is
      // copied anyway, readBodyInput recognizes the <…> form and says so.
      warn(`wrapping up? leave a baton so the next session picks up cleanly — write your resume notes to a file, then \`runlist baton ${path.basename(filePath, '.md')} @<draft-file>\` saves a resume prompt (no copy-paste into chat).`);
    }
  }
  return result;
}

export function runBulkArchive(argv, config, opts = {}) {
  const { dryRun } = opts;
  const json = argv.includes('--json');
  const noIndex = argv.includes('--no-index') || opts.noIndex;
  const showFiles = argv.includes('--show-files') || opts.showFiles;
  const inputs = argv.filter(a => !a.startsWith('-'));
  if (inputs.length === 0) die('Usage: runlist bulk archive <file1> <file2> ... or <glob>');

  const allFiles = collectDocFiles(config);
  const matched = [];

  for (const input of inputs) {
    assertInsideHandoffs(input, config);
    const filePath = resolveDocPath(input, config);
    if (filePath) {
      matched.push(filePath);
    } else {
      // Try as glob-style substring match
      const hits = allFiles.filter(f => f.includes(input) || path.basename(f).includes(input));
      matched.push(...hits);
    }
  }

  const unique = [...new Set(matched)].filter(f => !isArchivedPath(toRepoPath(f, config.repoRoot), config));
  if (unique.length === 0) die('No matching files found (already-archived files are excluded).');
  authorizeManagedSweep(unique, config, { kind: 'Bulk archive source' });

  if (!json) {
    process.stdout.write(`${unique.length} file(s) to archive (independent per-item transactions):\n`);
    for (const f of unique) process.stdout.write(`  ${toRepoPath(f, config.repoRoot)}\n`);
  }

  if (dryRun) {
    const items = unique.map(file => {
      const repoPath = toRepoPath(file, config.repoRoot);
      try {
        const { frontmatter, body } = extractFrontmatter(readFileSync(file, 'utf8'));
        assertPlanArchivable(parseSimpleFrontmatter(frontmatter), body, repoPath, config);
        return { path: repoPath, result: 'would-archive' };
      } catch (err) {
        if (!json) warn(err.message);
        return { path: repoPath, result: 'failed', error: err.message };
      }
    });
    if (items.some(item => item.result === 'failed')) process.exitCode = 1;
    const result = { operation: 'bulk-archive', atomicity: 'per-item', dryRun: true, items };
    if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(dim('\n[dry-run] No changes made.\n'));
    return result;
  }

  if (!json) process.stdout.write('\n');
  // Bulk archives always defer index regen to the end — N individual regens
  // is wasteful and the final state is the same. `--no-index` skips even
  // the final one.
  const bulkTouched = [];
  const items = [];
  let indexRegenerated = false;
  let indexError = null;
  let succeeded = 0;
  const originalStdoutWrite = process.stdout.write;
  if (json) process.stdout.write = () => true;
  try {
  for (const f of unique) {
    const relPath = toRepoPath(f, config.repoRoot);
    try {
      const result = runArchive([relPath], config, { ...opts, noIndex: true, showFiles: false });
      if (result?.touched) bulkTouched.push(...result.touched);
      items.push({ path: relPath, result: 'archived', newPath: result?.newRepoPath ?? null, repositoryFiles: result?.touched ?? [] });
    } catch (err) {
      items.push({ path: relPath, result: 'failed', error: err.message });
      if (!json) warn(`Failed to archive ${relPath}: ${err.message}`);
    }
  }
  succeeded = items.filter(item => item.result === 'archived').length;
  if (!noIndex && succeeded > 0) {
    try { indexRegenerated = regenIndex(config, { throwOnError: true, testHooks: opts.testHooks }); }
    catch (err) { indexError = err.message; }
    if (config.indexPath && indexRegenerated) process.stdout.write('Index regenerated.\n');
  } else if (config.indexPath) {
    process.stdout.write(dim('(index not regenerated — run `runlist index` to refresh)\n'));
  }
  if (showFiles) {
    const all = [...bulkTouched];
    if (config.indexPath && !noIndex) all.push(config.indexPath);
    emitFilesFooter(all, config);
  }
  } finally {
    if (json) process.stdout.write = originalStdoutWrite;
  }
  const normalize = item => path.isAbsolute(item) ? toRepoPath(item, config.repoRoot) : item.split(path.sep).join('/');
  for (const item of items) if (item.repositoryFiles) item.repositoryFiles = [...new Set(item.repositoryFiles.map(normalize))];
  const deferredGeneratedFiles = config.indexPath && succeeded > 0 && (noIndex || indexError) ? [toRepoPath(config.indexPath, config.repoRoot)] : [];
  const result = {
    operation: 'bulk-archive', atomicity: 'per-item', items,
    repositoryFiles: [...new Set(bulkTouched.map(normalize))],
    generatedFiles: config.indexPath && indexRegenerated ? [toRepoPath(config.indexPath, config.repoRoot)] : [],
    deferredGeneratedFiles,
    index: !config.indexPath ? { status: 'not-configured' }
      : indexRegenerated ? { status: 'generated', path: toRepoPath(config.indexPath, config.repoRoot) }
        : indexError ? { status: 'failed', path: toRepoPath(config.indexPath, config.repoRoot), error: indexError }
          : { status: noIndex ? 'deferred' : 'skipped', path: toRepoPath(config.indexPath, config.repoRoot) },
  };
  if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (items.some(item => item.result === 'failed') || indexError) process.exitCode = 1;
  return result;
}

export function runTouch(argv, config, opts = {}) {
  const { dryRun } = opts;
  const useGit = argv.includes('--git');
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') { i++; continue; }
    if (argv[i].startsWith('-')) continue;
    positional.push(argv[i]);
  }
  const inputs = positional;
  const input = positional[0];

  // --git mode: bulk-sync frontmatter dates from git history
  if (useGit) {
    const allFiles = inputs.length > 0
      ? [...new Set(inputs.map(item => resolveDocArg(item, config)))]
      : collectDocFiles(config);
    authorizeManagedSweep(allFiles, config, { kind: 'Touch --git source' });

    const records = [];
    for (const filePath of allFiles) {
      const raw = readFileSync(filePath, 'utf8');
      const { frontmatter } = extractFrontmatter(raw);
      if (!frontmatter) continue;
      const parsed = parseSimpleFrontmatter(frontmatter);
      if (config.lifecycle.skipStaleFor.has(asString(parsed.status))) continue;
      records.push({
        filePath,
        repoPath: toRepoPath(filePath, config.repoRoot),
        fmUpdated: asString(parsed.updated),
      });
    }

    const prefix = dryRun ? dim('[dry-run] ') : '';
    let synced = 0;
    const repoPaths = records.map(item => item.repoPath);
    const rootPathspecs = inputs.length > 0 ? null : (config.docsRoots || [config.docsRoot])
      .map(root => toRepoPath(root, config.repoRoot) || '.');
    const gitMetadata = getGitLastModifiedBatch(config.repoRoot, repoPaths, {
      ...(rootPathspecs ? { pathspecs: rootPathspecs } : {}),
      ...opts.gitMetadataOptions,
    });
    if (!gitMetadata.complete) {
      die(`Cannot touch from incomplete Git metadata (${gitMetadata.reason}); no files were changed.`);
    }
    const candidates = [];
    for (const { filePath, repoPath, fmUpdated } of records) {
      const gitDate = gitMetadata.dates.get(repoPath) ?? null;
      if (!gitDate) continue;
      const gitDay = gitDate.slice(0, 10);
      if (fmUpdated === gitDay) continue;
      // Only sync if git is newer than frontmatter (compare date strings)
      if (fmUpdated && fmUpdated >= gitDay) continue;
      candidates.push({ filePath, repoPath, fmUpdated });
    }

    const candidatePaths = candidates.map(item => item.repoPath);
    const substantiveMetadata = getGitLastSubstantiveModifiedBatch(config.repoRoot, candidatePaths, {
      dates: new Map(candidatePaths.filter(p => gitMetadata.dates.has(p)).map(p => [p, gitMetadata.dates.get(p)])),
      commits: new Map(candidatePaths.filter(p => gitMetadata.commits?.has(p)).map(p => [p, gitMetadata.commits.get(p)])),
      history: new Map(candidatePaths.filter(p => gitMetadata.history?.has(p)).map(p => [p, gitMetadata.history.get(p)])),
      complete: gitMetadata.complete,
      reason: gitMetadata.reason,
    }, opts.gitMetadataOptions);
    if (!substantiveMetadata.complete) {
      die(`Cannot touch from incomplete Git metadata (${substantiveMetadata.reason}); no files were changed.`);
    }

    for (const { filePath, repoPath, fmUpdated } of candidates) {
      const gitDate = substantiveMetadata.dates.get(repoPath) ?? null;
      if (!gitDate) continue;
      const gitDay = gitDate.slice(0, 10);
      if (fmUpdated && fmUpdated >= gitDay) continue;

      if (!dryRun) {
        const result = mutateFile(filePath, { repoRoot: config.repoRoot, config, testHooks: opts.testHooks }, current => {
          const currentFm = parseSimpleFrontmatter(extractFrontmatter(current).frontmatter);
          if (config.lifecycle.skipStaleFor.has(asString(currentFm.status))) return current;
          const currentUpdated = asString(currentFm.updated);
          if (currentUpdated && currentUpdated >= gitDay) return current;
          return renderLifecycleMutation(current, { updated: gitDay }, null);
        });
        if (!result.changed) continue;
      }
      process.stdout.write(`${prefix}${green('Synced')}: ${repoPath} (updated → ${gitDay})\n`);
      synced++;
    }

    if (synced === 0) {
      process.stdout.write(green('All frontmatter dates are in sync with git.') + '\n');
    } else {
      process.stdout.write(`\n${prefix}${synced} file(s) synced.\n`);
    }
    return;
  }

  if (inputs.length > 1) die('Multiple files require `runlist touch --git <file...>`.');
  if (!input) { die('Usage: runlist touch <file>\n       runlist touch --git          Bulk-sync dates from git history'); }

  let filePath = resolveDocArg(input, config);
  filePath = authorizeManagedSource(filePath, config, { kind: 'Touch source' }).path;

  const today = nowIso();

  if (dryRun) {
    process.stdout.write(`${dim('[dry-run]')} Would touch: ${toRepoPath(filePath, config.repoRoot)} (updated → ${today})\n`);
    return;
  }

  mutateFile(filePath, { repoRoot: config.repoRoot, config, testHooks: opts.testHooks }, current => renderLifecycleMutation(current, { updated: today }, null));
  process.stdout.write(`${green('Touched')}: ${toRepoPath(filePath, config.repoRoot)} (updated → ${today})\n`);

  try { config.hooks.onTouch?.({ path: toRepoPath(filePath, config.repoRoot) }, { path: toRepoPath(filePath, config.repoRoot), date: today }); } catch (err) { warn(`Hook 'onTouch' threw: ${err.message}`); }
}

// Append a one-line dated bullet to the file's `## Version History` section.
// Newest-first ordering: inserted at the top of the section, right after the
// heading + blank-line gap. If the section is missing, this is a silent no-op
// — never auto-creates the section (don't surprise users on old plans/docs).
export function appendVersionHistory(filePath, entry, { createSection = false } = {}) {
  let raw;
  try { raw = normalizeEol(readFileSync(filePath, 'utf8')); } catch { return false; }
  if (!raw.startsWith('---\n')) return false;

  const endMarker = raw.indexOf('\n---\n', 4);
  if (endMarker === -1) return false;
  const frontmatter = raw.slice(4, endMarker);
  const body = raw.slice(endMarker + 5);

  const bullet = `- **${nowIso()}** ${entry}`;

  const vh = findSection(walkSections(body), 'Version History');
  if (!vh) {
    // Bare docs (no scaffold) have no Version History; transitions silently
    // skip the worklog. But an explicit `--note` must not be dropped — the
    // caller opts into creating the section at the end of the body.
    if (!createSection) return false;
    const trimmed = body.replace(/\n+$/, '');
    writeFileSync(filePath, `---\n${frontmatter}\n---\n${trimmed}\n\n## Version History\n\n${bullet}\n`, 'utf8');
    return true;
  }
  const lines = body.split('\n');

  // vh.lineStart is 1-indexed for the heading line. The line immediately
  // after the heading is at 0-indexed `vh.lineStart`. Skip leading blanks
  // to find the first content line (existing bullet or next heading).
  let insertAt = vh.lineStart;
  while (insertAt < lines.length && lines[insertAt].trim() === '') {
    insertAt++;
  }

  // If we're inserting just before another heading (next H2), pad with a
  // blank line after our bullet for readability. Otherwise just splice in.
  const atSectionBoundary = insertAt >= lines.length || lines[insertAt].startsWith('#');
  if (atSectionBoundary) {
    lines.splice(insertAt, 0, bullet, '');
  } else {
    lines.splice(insertAt, 0, bullet);
  }

  writeFileSync(filePath, `---\n${frontmatter}\n---\n${lines.join('\n')}`, 'utf8');
  return true;
}

export function updateFrontmatter(filePath, updates) {
  const raw = normalizeEol(readFileSync(filePath, 'utf8'));
  // Name the remedy in the error: this is where every status verb lands when a
  // doc was created outside runlist, and "no frontmatter block" alone left
  // sessions retrying other verbs instead of fixing the doc.
  if (!raw.startsWith('---\n')) throw new Error(`${filePath} has no frontmatter block. Retrofit it first: runlist bulk-tag ${filePath} --type <type> --status <status>`);

  const endMarker = raw.indexOf('\n---\n', 4);
  if (endMarker === -1) throw new Error(`${filePath} has unclosed frontmatter block.`);

  let frontmatter = raw.slice(4, endMarker);
  const body = raw.slice(endMarker + 5);

  for (const [key, value] of Object.entries(updates)) {
    const regex = new RegExp(`^${escapeRegex(key)}:.*$`, 'm');
    if (regex.test(frontmatter)) {
      frontmatter = frontmatter.replace(regex, `${key}: ${value}`);
    } else {
      frontmatter += `\n${key}: ${value}`;
    }
  }

  writeFileSync(filePath, `---\n${frontmatter}\n---\n${body}`, 'utf8');
}

// Prepend a fresh `---\n…\n---\n` block to a file that has no frontmatter yet.
// Sibling to updateFrontmatter() for the bulk-tag flow, which needs to tag
// pre-existing markdown files that never had a frontmatter block. Delegates
// to updateFrontmatter when a block already exists so callers can hand it any
// file without pre-checking — the result is the same shape either way.
export function writeFrontmatter(filePath, fields) {
  const raw = normalizeEol(readFileSync(filePath, 'utf8'));
  if (raw.startsWith('---\n')) {
    updateFrontmatter(filePath, fields);
    return;
  }
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n');
  writeFileSync(filePath, `---\n${lines}\n---\n${raw}`, 'utf8');
}
