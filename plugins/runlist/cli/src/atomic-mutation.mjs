import { mkdirStateSync as mkdirSync } from './state-directory.mjs';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  captureGitIndexGeneration, GIT_INDEX_HOLD_PREFIX, gitIgnoresCase,
  gitIndexDescriptor, gitIndexHoldsMove, gitIndexLocations,
  gitIndexProvablyUnpublished, gitIndexPublicationRaced, holdGitIndex, markUnpublishedIndexError, reclaimPreparedGitIndex,
  releaseGitIndexHold, restoreGitIndexCas, sameGitIndexGeneration, stageMovePathsCas, writeGeneration,
} from './git.mjs';
import { authorizeManagedDestination, authorizeManagedSource, authorizeRepoGeneratedPath } from './managed-path.mjs';
import { ARTIFACT_PREFIX, LEGACY_ARTIFACT_PREFIX, LEGACY_STATE_DIR, STATE_DIR, isOwnedArtifact, stateDir } from './naming.mjs';
import { commitRename } from './durable-rename.mjs';

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
let tempSequence = 0;

// How long a peer waits for one holder of one path lock before
// MutationLockError. Any retry budget spent while the lock is held has to fit
// well inside this.
export const MUTATION_LOCK_TIMEOUT_MS = 2000;

// The same for a queue of them: each new holder starts the wait above again,
// until this much has gone by for the whole lock set.
const LOCK_QUEUE_TIMEOUT_MS = 15_000;

// Moves of unrelated documents share no document lock, so this one orders them
// at the Git index. It is always taken before the document locks: a move that
// waits for its turn then keeps nobody from a document, and may wait longer.
export const GIT_INDEX_LOCK_TIMEOUT_MS = 15_000;
const GIT_INDEX_QUEUE_TIMEOUT_MS = 60_000;

// Bounded re-stage budget for a Git index publication that provably lost a
// race with a process that takes no runlist lock. The first attempt leaves
// `.git/index.lock` free while it prepares; the later ones hold it, because in
// a large repository preparing takes longer than the pause between two
// `git add`s, and trying again the same way would lose again.
export const GIT_INDEX_STAGE_ATTEMPTS = 3;
const GIT_INDEX_STAGE_BACKOFF_MS = 25;

export function processStartIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const afterName = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return `linux:${afterName[19]}`;
  } catch { /* non-Linux or proc unavailable */ }
  if (process.platform === 'win32') return null;
  try {
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim();
    return started ? `ps:${started}` : null;
  } catch { return null; }
}

export const PROCESS_STARTED_AT = new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString();
export const PROCESS_START_IDENTITY = processStartIdentity(process.pid);

export function currentProcessOwner() {
  return {
    pid: process.pid,
    hostname: os.hostname(),
    processStartedAt: PROCESS_STARTED_AT,
    processStartIdentity: PROCESS_START_IDENTITY,
  };
}

export function processOwnerLiveness(owner) {
  if (!owner || owner.hostname !== os.hostname() || !Number.isInteger(owner.pid)) return 'unverifiable';
  try {
    process.kill(owner.pid, 0);
    const currentStart = processStartIdentity(owner.pid);
    // If the host cannot expose process start times, an existing PID is still
    // conservatively live. This may delay stale-lock recovery after PID reuse,
    // but can never steal a live process's lock.
    if (!owner.processStartIdentity || !currentStart) return 'live';
    return owner.processStartIdentity === currentStart ? 'live' : 'dead';
  } catch (err) {
    if (err?.code === 'ESRCH') return 'dead';
    if (err?.code === 'EPERM') return 'live';
    return 'unverifiable';
  }
}

export class MutationConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MutationConflictError';
    this.code = 'RUNLIST_MUTATION_CONFLICT';
  }
}

export class MutationLockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MutationLockError';
    this.code = 'RUNLIST_MUTATION_LOCK_TIMEOUT';
  }
}

function contentHash(content) {
  return createHash('sha256').update(content).digest('hex');
}

// Schema 3 keeps the copy of the Git index in a file beside the record. Schema 2
// kept it inside the record as base64, and is still recovered.
const TRANSACTION_SCHEMA = 3;
const READABLE_TRANSACTION_SCHEMAS = new Set([2, TRANSACTION_SCHEMA]);
// Where that copy goes. A rebase writes the free one, so the copy the record
// names is never overwritten. The record lists both before either is written,
// so a file left by a crash is always known.
const GIT_INDEX_COPY_NAMES = ['git-index-before-a', 'git-index-before-b'];
const TRANSACTION_OPERATIONS = new Set(['move', 'rename', 'lifecycle-move']);
const TRANSACTION_PHASES = new Set(['staging', 'manifest', 'reservation', 'source-move', 'target-publication', 'referrer-publication', 'ownership-publication', 'creation-publication', 'deletion-publication', 'canonical-commit', 'backup-deletion', 'manifest-completion', 'cleanup', 'recovery', 'recovered', 'completed', 'failed-manual']);
const TRANSACTION_RESULTS = new Set([null, 'committed', 'rolled-back', 'rolled-forward', 'failed-manual']);
const TRANSACTION_STATUSES = new Set(['active', 'complete', 'failed-manual']);

function contained(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function safeGeneratedPath(filePath, repoRoot, options, kind) {
  return authorizeRepoGeneratedPath(filePath, options.config ?? { repoRoot }, { kind }).path;
}

function transactionRoot(repoRoot, options = {}) {
  return safeGeneratedPath(path.join(stateDir(repoRoot), 'transactions'), repoRoot, options, 'Transaction root');
}

function durableJson(filePath, value, options = {}) {
  const content = JSON.stringify(value, null, 2) + '\n';
  const temp = writeCompleteTemp(filePath, content, 0o600);
  commitRename(temp.path, filePath, options.testHooks);
  fsyncDirectory(path.dirname(filePath), options, 'transaction-manifest');
}

// The caller flushes the folder once for all of them.
function writeTransactionArtifact(directory, name, content, mode) {
  const artifact = path.join(directory, name);
  const temp = writeCompleteTemp(artifact, content, mode);
  renameSync(temp.path, artifact);
}

function participantState(participant) {
  if (!existsSync(participant.path)) {
    if (!participant.old.exists) return 'old';
    if (!participant.new.exists) return 'new';
    return 'unknown';
  }
  let hash;
  let content;
  try { content = readFileSync(participant.path); hash = contentHash(content); }
  catch { return 'unknown'; }
  if (participant.old.exists && hash === participant.old.hash) return 'old';
  if (participant.new.exists && hash === participant.new.hash) return 'new';
  if (participant.transientHashes?.includes(hash)) return 'transient';
  // A new file may be reserved before it is written, and a kill can leave any
  // part of the reservation there, or none of it.
  if (participant.reservation && Buffer.from(participant.reservation).subarray(0, content.length).equals(content)) return 'transient';
  return 'unknown';
}

function publishParticipantGeneration(participant, generation, repoRoot, options = {}) {
  const current = participantState(participant);
  if (current === 'unknown') throw new MutationConflictError(`Transaction recovery found an unrecognized generation at ${participant.path}.`);
  const alreadyDesired = generation.exists
    ? existsSync(participant.path) && contentHash(readFileSync(participant.path)) === generation.hash
    : !existsSync(participant.path);
  if (alreadyDesired) return;
  if (!generation.exists) {
    if (existsSync(participant.path)) unlinkSync(participant.path);
  } else {
    const content = readFileSync(generation.artifact, 'utf8');
    if (contentHash(content) !== generation.hash) throw new MutationConflictError(`Transaction recovery artifact hash mismatch: ${generation.artifact}.`);
    if (existsSync(participant.path)) {
      const snapshot = snapshotFile(participant.path);
      replaceSnapshot(snapshot, content, { repoRoot, locked: true });
    } else {
      createFileExclusive(participant.path, content, {
        repoRoot, mode: generation.mode, locked: true, reservation: participant.reservation,
        testHooks: { forceLinkUnsupported: options.testHooks?.forceLinkUnsupported },
      });
    }
  }
  fsyncDirectory(path.dirname(participant.path), {}, 'transaction-recovery');
}

// The transaction's own files: the ones the record lists, and the temporary
// file a kill leaves of one of them, or of the record, before its rename. Such
// a file is never the only copy of anything.
const TRANSACTION_TEMP = new RegExp(`^\\.(.+)(?:${[ARTIFACT_PREFIX, LEGACY_ARTIFACT_PREFIX].map(prefix => prefix.replaceAll('.', '\\.')).join('|')})tmp-\\d+-\\d+-\\d+$`);

function transactionTempOf(name) {
  return TRANSACTION_TEMP.exec(name)?.[1] ?? null;
}

function transactionFileNames(manifest) {
  return new Set(['manifest.json', ...manifest.participants.flatMap(item => [item.old.artifact, item.new.artifact]), ...manifest.recoveryArtifacts]
    .filter(Boolean).map(item => path.basename(item)));
}

function cleanupTransactionDirectory(directory, manifest, options) {
  const artifacts = new Set([
    ...manifest.participants.flatMap(item => [item.old.artifact, item.new.artifact]),
    ...manifest.recoveryArtifacts,
  ].filter(Boolean));
  for (const artifact of artifacts) {
    if (!existsSync(artifact)) continue;
    validateTransactionArtifact(artifact, directory, 'cleanup artifact');
    unlinkSync(artifact);
    fsyncDirectory(directory, options, 'transaction-cleanup-artifact-delete');
  }
  const known = transactionFileNames(manifest);
  for (const name of readdirSync(directory)) {
    const file = path.join(directory, name);
    if (known.has(transactionTempOf(name)) && lstatSync(file).isFile()) unlinkSync(file);
  }
  const manifestPath = path.join(directory, 'manifest.json');
  if (existsSync(manifestPath)) {
    unlinkSync(manifestPath);
    fsyncDirectory(directory, options, 'transaction-cleanup-manifest-delete');
  }
  const leftovers = readdirSync(directory);
  if (leftovers.length) throw new Error(`Unexpected transaction evidence remains: ${leftovers.join(', ')}`);
  rmdirSync(directory);
  fsyncDirectory(path.dirname(directory), options, 'transaction-cleanup-directory-delete');
}

function transactionRepairMessage(manifestPath, manifest, reason) {
  const artifacts = [
    ...manifest.participants.flatMap(item => [item.old.artifact, item.new.artifact]),
    manifest.gitIndex?.before?.artifact,
    manifest.gitIndex?.prepared?.path,
    manifest.gitIndex?.prepared?.tempPath,
    manifest.gitIndex?.hold,
    ...(manifest.gitIndex?.retainedPaths ?? []),
  ].filter(Boolean);
  return `${reason}\nTransaction recovery refused to guess. Manifest: ${manifestPath}\n` +
    `Start with \`runlist doctor --transactions\` — it reports this transaction's state and resolves it when the canonical files agree on one generation.\n` +
    `If it reports the generations as ambiguous, inspect the canonical files and recovery artifacts, then restore one complete generation and remove the manifest:\n` +
    `${artifacts.map(item => `  ${item}`).join('\n') || '  (no content artifacts)'}`;
}

function assertString(value, label, { nullable = false } = {}) {
  if ((nullable && value === null) || typeof value === 'string') return;
  throw new MutationConflictError(`Invalid transaction manifest ${label}.`);
}

// Only `gitIndex.before` needs its bytes: it is the one generation a recovery
// writes back. The others are compared, so their bytes are checked where an
// older version left them and never asked for.
function validateGitSnapshot(snapshot, label, { inlineContent = false } = {}) {
  if (snapshot === null) return;
  if (!snapshot || typeof snapshot.exists !== 'boolean' || !Number.isInteger(snapshot.size) || typeof snapshot.indexPath !== 'string' || !path.isAbsolute(snapshot.indexPath)) {
    throw new MutationConflictError(`Invalid transaction manifest ${label}.`);
  }
  if (!snapshot.exists) {
    if (snapshot.hash !== null || (snapshot.content ?? null) !== null || snapshot.size !== 0 || snapshot.mode !== null) throw new MutationConflictError(`Invalid absent Git index generation ${label}.`);
    return;
  }
  if (typeof snapshot.hash !== 'string' || !/^[a-f\d]{64}$/.test(snapshot.hash)
    || !(typeof snapshot.content === 'string' || (!inlineContent && snapshot.content === undefined))
    || !Number.isInteger(snapshot.mode) || snapshot.mode < 0 || snapshot.mode > 0o7777) throw new MutationConflictError(`Invalid Git index generation ${label}.`);
  if (snapshot.content === undefined) return;
  const bytes = Buffer.from(snapshot.content, 'base64');
  if (bytes.length !== snapshot.size || contentHash(bytes) !== snapshot.hash) throw new MutationConflictError(`Git index generation ${label} hash mismatch.`);
}

// The record of `gitIndex.before` and where its copy is. This runs while the
// owner may be alive and replacing or deleting the copy, so it never opens it:
// `loadGitIndexCopy` does, once a recovery is about to write it back.
function validateGitIndexBefore(manifest, directory) {
  const { before } = manifest.gitIndex;
  const label = 'gitIndex.before';
  if (manifest.schema === 2) { validateGitSnapshot(before, label, { inlineContent: true }); return; }
  validateGitSnapshot(before, label);
  if (before === null) return;
  const named = before.exists
    ? GIT_INDEX_COPY_NAMES.some(name => before.artifact === path.join(directory, name)) && manifest.recoveryArtifacts.includes(before.artifact)
    : before.artifact === null;
  if (!named) throw new MutationConflictError(`Invalid Git index copy in transaction manifest ${label}.`);
}

function loadGitIndexCopy(before) {
  if (!before.exists || typeof before.content === 'string') return before;
  try {
    if (!lstatSync(before.artifact).isFile()) throw new Error('not a regular file');
    const content = readFileSync(before.artifact);
    if (content.length !== before.size || contentHash(content) !== before.hash) throw new Error('hash mismatch');
    return { ...before, content };
  } catch (err) {
    throw new MutationConflictError(`The transaction's copy of the Git index cannot be used: ${before.artifact} (${err.message}).`);
  }
}

// Written straight to its own name: a temp name would be unknown evidence after
// a crash. Nothing names the copy until this returns, so a torn one is unused.
function storeGitIndexCopy(transaction, generation, options) {
  if (!generation.exists) return { ...gitIndexDescriptor(generation), artifact: null };
  const inUse = transaction.manifest.gitIndex.before?.artifact ?? null;
  const artifact = GIT_INDEX_COPY_NAMES.map(name => path.join(transaction.directory, name)).find(item => item !== inUse);
  if (existsSync(artifact)) unlinkSync(artifact);
  writeGeneration(artifact, generation, 0o600);
  fsyncDirectory(transaction.directory, options, 'transaction-git-index-copy');
  options.testHooks?.afterTransactionPhase?.('git-index-copy', { manifestPath: transaction.manifestPath, manifest: transaction.manifest, artifact });
  return { ...gitIndexDescriptor(generation), artifact };
}

function validatePreparedGitIndex(prepared, label, directory) {
  if (prepared === null) return;
  if (!prepared || typeof prepared.path !== 'string' || !path.isAbsolute(prepared.path)
    || !Number.isInteger(prepared.dev) || !Number.isInteger(prepared.ino) || !Number.isInteger(prepared.mode) || prepared.mode < 0 || prepared.mode > 0o7777
    || !Number.isInteger(prepared.size) || typeof prepared.hash !== 'string' || !/^[a-f\d]{64}$/.test(prepared.hash)
    || !['preparing', 'prepared'].includes(prepared.state) || typeof prepared.tempPath !== 'string' || !path.isAbsolute(prepared.tempPath)) {
    throw new MutationConflictError(`Invalid transaction manifest ${label}.`);
  }
  validateGitSnapshot(prepared.generation, `${label}.generation`);
  validateTransactionArtifact(prepared.path, directory, label);
  if (path.dirname(prepared.tempPath) !== path.dirname(prepared.generation.indexPath) || !isOwnedArtifact(path.basename(prepared.tempPath), 'index')) {
    throw new MutationConflictError(`Unsafe prepared Git index path in ${label}.`);
  }
  if ((prepared.generation.exists && (prepared.hash !== prepared.generation.hash || prepared.size !== prepared.generation.size))
    || (!prepared.generation.exists && prepared.size !== 0)) throw new MutationConflictError(`Prepared Git artifact does not match ${label}.generation.`);
  if (prepared.work !== null) {
    if (!prepared.work || prepared.work.path !== prepared.tempPath || !Number.isInteger(prepared.work.dev) || !Number.isInteger(prepared.work.ino)
      || !Number.isInteger(prepared.work.mode) || !Number.isInteger(prepared.work.size) || typeof prepared.work.hash !== 'string') {
      throw new MutationConflictError(`Invalid prepared Git working inode in ${label}.`);
    }
  }
}

function validateGeneration(generation, directory, label) {
  if (!generation || typeof generation.exists !== 'boolean') throw new MutationConflictError(`Invalid transaction manifest ${label}.`);
  if (!generation.exists) {
    if (generation.artifact !== null) throw new MutationConflictError(`Invalid absent generation artifact for ${label}.`);
    return;
  }
  if (typeof generation.hash !== 'string' || !/^[a-f\d]{64}$/.test(generation.hash)
    || !Number.isInteger(generation.mode) || typeof generation.artifact !== 'string') {
    throw new MutationConflictError(`Invalid transaction generation for ${label}.`);
  }
  validateTransactionArtifact(generation.artifact, directory, label);
}

function validateTransactionArtifact(candidate, directory, label) {
  const absolute = path.resolve(candidate);
  if (!contained(directory, absolute) || absolute === directory) throw new MutationConflictError(`Transaction ${label} escapes its transaction directory: ${candidate}`);
  let canonicalDirectory;
  try {
    canonicalDirectory = realpathSync(directory);
    // A live owner deletes artifacts while a peer validates its record, so one
    // that goes between two calls here is missing, not unsafe.
    const entry = lstatSync(absolute, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error('symlink artifact');
    let canonical = null;
    try { if (entry) canonical = realpathSync(absolute); }
    catch (err) { if (err?.code !== 'ENOENT') throw err; }
    if (canonical !== null) {
      if (!contained(canonicalDirectory, canonical)) throw new Error('artifact resolves outside transaction directory');
      return;
    }
    let ancestor = path.dirname(absolute);
    while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
    if (!contained(canonicalDirectory, realpathSync(ancestor))) throw new Error('artifact parent resolves outside transaction directory');
  } catch (err) {
    throw new MutationConflictError(`Transaction ${label} is missing or unsafe: ${candidate} (${err.message})`);
  }
}

function validateParticipantPath(participant, repoRoot, options, label) {
  if (!participant || typeof participant.path !== 'string' || !path.isAbsolute(participant.path)
    || !['managed', 'generated'].includes(participant.policy)
    || !['source', 'target', 'referrer', 'ownership', 'handoff', 'creation', 'deletion'].includes(participant.label)) {
    throw new MutationConflictError(`Invalid transaction participant ${label}.`);
  }
  const txRoot = transactionRoot(repoRoot, options);
  const lockRoot = safeGeneratedPath(path.join(stateDir(repoRoot), 'locks'), repoRoot, options, 'Lock root');
  if (contained(txRoot, participant.path) || contained(lockRoot, participant.path)) {
    throw new MutationConflictError(`Transaction participant targets transaction/lock state: ${participant.path}`);
  }
  if (participant.policy === 'managed' && options.config) {
    try {
      if (existsSync(participant.path)) authorizeManagedSource(participant.path, options.config, { kind: 'Transaction participant' });
      else authorizeManagedDestination(participant.path, options.config, { kind: 'Transaction participant', recovery: true });
    } catch (err) {
      // A handoffs-only project manages its prompt folder alone, so a move
      // reaching past it is the carry `runlist setup` makes when it turns
      // planning on, stopped part-way; setup finishes it under its own roots.
      if (options.config.mode === 'handoffs') err.message += '\n`runlist setup` stopped part-way through turning planning on here; run `runlist setup --yes` to finish the upgrade.';
      throw err;
    }
  } else {
    const authorized = safeGeneratedPath(participant.path, repoRoot, options, 'Transaction generated participant');
    if (options.config) {
      // Setup carries the saved prompt/plan paths in pending handoffs in the
      // same transaction as the document. Keep this permission as narrow as
      // ownership state; arbitrary generated repository files remain refused.
      if (participant.label === 'handoff') {
        const root = path.join(stateDir(repoRoot), 'handoffs');
        if (path.dirname(authorized) !== root || !authorized.endsWith('.json')) throw new MutationConflictError(`Generated handoff participant is outside handoff state: ${participant.path}`);
        return;
      }
      const ownershipRoot = path.join(stateDir(repoRoot), 'ownership');
      if (!contained(ownershipRoot, authorized)) throw new MutationConflictError(`Generated transaction participant is outside session ownership state: ${participant.path}`);
      if (participant.label !== 'ownership') throw new MutationConflictError(`Session-generated participant must be classified as ownership: ${participant.path}`);
    }
  }
}

function newerSchema(manifest) {
  return Number.isInteger(manifest?.schema) && manifest.schema > TRANSACTION_SCHEMA;
}

function validateManifest(manifest, manifestPath, directory, repoRoot, options) {
  if (newerSchema(manifest)) throw new MutationConflictError(`A newer runlist wrote the transaction manifest at ${manifestPath} (schema ${manifest.schema}). Update runlist to recover it; nothing was changed.`);
  if (!manifest || !READABLE_TRANSACTION_SCHEMAS.has(manifest.schema) || typeof manifest.id !== 'string'
    || !TRANSACTION_OPERATIONS.has(manifest.operation) || !TRANSACTION_PHASES.has(manifest.phase)
    || !TRANSACTION_RESULTS.has(manifest.result) || !TRANSACTION_STATUSES.has(manifest.status) || !Array.isArray(manifest.participants)
    || !Array.isArray(manifest.recoveryArtifacts) || !Array.isArray(manifest.createdDirectories) || typeof manifest.createdAt !== 'string'
    || typeof manifest.directoryToken !== 'string') {
    throw new MutationConflictError(`Invalid transaction manifest schema at ${manifestPath}. Preserve it for manual repair.`);
  }
  assertString(manifest.sessionId, 'sessionId', { nullable: true });
  if (!manifest.owner || !Number.isInteger(manifest.owner.pid) || typeof manifest.owner.hostname !== 'string'
    || typeof manifest.owner.processStartedAt !== 'string' || (manifest.owner.processStartIdentity !== null && typeof manifest.owner.processStartIdentity !== 'string')) {
    throw new MutationConflictError(`Invalid transaction manifest owner at ${manifestPath}.`);
  }
  if (manifest.directory !== directory) throw new MutationConflictError(`Transaction manifest directory binding mismatch at ${manifestPath}.`);
  for (let index = 0; index < manifest.participants.length; index++) {
    const participant = manifest.participants[index];
    validateParticipantPath(participant, repoRoot, options, `participants[${index}]`);
    validateGeneration(participant.old, directory, `participants[${index}].old`);
    validateGeneration(participant.new, directory, `participants[${index}].new`);
    const shape = `${participant.old.exists ? 1 : 0}${participant.new.exists ? 1 : 0}`;
    const expectedShapes = {
      source: ['10'], target: ['01'], referrer: ['11'], creation: ['01'], deletion: ['10'], ownership: ['01', '10'], handoff: ['11'],
    }[participant.label];
    if (!expectedShapes.includes(shape)) throw new MutationConflictError(`Invalid generation shape for transaction ${participant.label} participant.`);
    if (participant.reservation !== undefined && typeof participant.reservation !== 'string') throw new MutationConflictError(`Invalid transaction target reservation at ${manifestPath}.`);
    if (!Array.isArray(participant.transientHashes) || !participant.transientHashes.every(hash => typeof hash === 'string' && /^[a-f\d]{64}$/.test(hash))) {
      throw new MutationConflictError(`Invalid transaction transient generations at ${manifestPath}.`);
    }
  }
  if (manifest.participants.filter(item => item.label === 'source').length !== 1
    || manifest.participants.filter(item => item.label === 'target').length !== 1) {
    throw new MutationConflictError(`Transaction manifest must contain exactly one source and target at ${manifestPath}.`);
  }
  for (const artifact of manifest.recoveryArtifacts) validateTransactionArtifact(artifact, directory, 'recovery artifact');
  for (const createdDirectory of manifest.createdDirectories) {
    if (!createdDirectory || typeof createdDirectory.path !== 'string' || typeof createdDirectory.marker !== 'string'
      || typeof createdDirectory.participantPath !== 'string' || typeof createdDirectory.token !== 'string'
      || !path.isAbsolute(createdDirectory.path) || !path.isAbsolute(createdDirectory.marker) || !path.isAbsolute(createdDirectory.participantPath)) {
      throw new MutationConflictError(`Invalid created directory in ${manifestPath}.`);
    }
    const participant = manifest.participants.find(item => item.path === createdDirectory.participantPath && !item.old.exists && item.new.exists);
    if (!participant || !contained(createdDirectory.path, participant.path) || createdDirectory.path === participant.path) {
      throw new MutationConflictError(`Transaction-created directory is not bound to a destination participant: ${createdDirectory.path}`);
    }
    const expectedMarkers = [ARTIFACT_PREFIX, LEGACY_ARTIFACT_PREFIX]
      .map(prefix => path.join(createdDirectory.path, `${prefix}transaction-${manifest.id}`));
    if (!expectedMarkers.includes(createdDirectory.marker) || createdDirectory.token !== manifest.directoryToken) {
      throw new MutationConflictError(`Transaction-created directory marker binding mismatch: ${createdDirectory.path}`);
    }
    if (!['intended', 'created', 'removing', 'removed'].includes(createdDirectory.markerState)) throw new MutationConflictError(`Invalid transaction directory marker state: ${createdDirectory.path}`);
    if (createdDirectory.identity !== null && (!createdDirectory.identity || !Number.isInteger(createdDirectory.identity.dev) || !Number.isInteger(createdDirectory.identity.ino))) {
      throw new MutationConflictError(`Invalid transaction-created directory identity: ${createdDirectory.path}`);
    }
    if (createdDirectory.markerState !== 'intended' && createdDirectory.identity === null) throw new MutationConflictError(`Transaction-created directory state lacks an identity: ${createdDirectory.path}`);
    if (participant.policy === 'managed' && options.config) authorizeManagedDestination(path.join(createdDirectory.path, `${ARTIFACT_PREFIX}directory-check.md`), options.config, { kind: 'Transaction-created directory' });
    else safeGeneratedPath(createdDirectory.path, repoRoot, options, 'Transaction-created directory');
  }
  const createdPaths = new Set(manifest.createdDirectories.map(item => item.path));
  if (createdPaths.size !== manifest.createdDirectories.length) throw new MutationConflictError(`Duplicate transaction-created directory in ${manifestPath}.`);
  for (const participantPath of new Set(manifest.createdDirectories.map(item => item.participantPath))) {
    const chain = manifest.createdDirectories
      .filter(item => item.participantPath === participantPath)
      .sort((left, right) => left.path.split(path.sep).length - right.path.split(path.sep).length);
    if (chain.at(-1)?.path !== path.dirname(participantPath)) throw new MutationConflictError(`Transaction-created directory chain does not end at destination parent: ${participantPath}`);
    for (let index = 1; index < chain.length; index++) {
      if (path.dirname(chain[index].path) !== chain[index - 1].path) throw new MutationConflictError(`Transaction-created directory chain is not contiguous: ${participantPath}`);
    }
  }
  if (manifest.gitMove !== null) {
    if (!manifest.gitMove || typeof manifest.gitMove.source !== 'string' || typeof manifest.gitMove.target !== 'string') throw new MutationConflictError(`Invalid transaction Git move at ${manifestPath}.`);
    for (const gitPath of [manifest.gitMove.source, manifest.gitMove.target]) {
      if (path.isAbsolute(gitPath) || gitPath.split(/[\\/]/).includes('..')) throw new MutationConflictError(`Unsafe Git move path in transaction manifest: ${gitPath}`);
    }
  }
  if (!manifest.gitIndex || !Object.hasOwn(manifest.gitIndex, 'before') || !Object.hasOwn(manifest.gitIndex, 'prepared') || !Object.hasOwn(manifest.gitIndex, 'ownedAfter')) throw new MutationConflictError(`Invalid transaction Git index state at ${manifestPath}.`);
  if (!Array.isArray(manifest.gitIndex.retainedPaths) || !manifest.gitIndex.retainedPaths.every(item => typeof item === 'string' && path.isAbsolute(item))) throw new MutationConflictError(`Invalid retained Git index paths at ${manifestPath}.`);
  validateGitIndexBefore(manifest, directory);
  validatePreparedGitIndex(manifest.gitIndex.prepared, 'gitIndex.prepared', directory);
  validateGitSnapshot(manifest.gitIndex.ownedAfter, 'gitIndex.ownedAfter');
  const hold = manifest.gitIndex.hold ?? null;
  if (hold !== null && (typeof hold !== 'string' || !manifest.gitIndex.before || path.dirname(hold) !== path.dirname(manifest.gitIndex.before.indexPath)
    || !path.basename(hold).startsWith(GIT_INDEX_HOLD_PREFIX))) throw new MutationConflictError(`Unsafe Git index lock file in transaction manifest at ${manifestPath}.`);
  if (manifest.gitIndex.before && manifest.gitIndex.ownedAfter && manifest.gitIndex.before.indexPath !== manifest.gitIndex.ownedAfter.indexPath) throw new MutationConflictError(`Transaction Git index generations target different selected indexes.`);
  return manifest;
}

// What one look at a transaction asks for when it changed before its lock was ours.
const LOOK_AGAIN = Symbol('look again');

export function recoverAbandonedTransactions(repoRoot, options = {}) {
  const root = transactionRoot(repoRoot, options);
  if (!existsSync(root)) return [];
  const recovered = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new MutationConflictError(`Unsafe entry in transaction root: ${path.join(root, entry.name)}`);
    const outcome = recoverTransaction(path.join(root, entry.name), repoRoot, options);
    if (outcome) recovered.push(outcome);
  }
  return recovered;
}

// Recovers one transaction, or returns null where there is nothing to do. Its
// own folder is locked with its files, so two processes never recover, clean up
// or clear one transaction at once, and everything here acts on the record as
// it is under that lock. A live owner takes no such lock: its transaction is
// never touched.
function recoverTransaction(directory, repoRoot, options) {
  let outcome;
  do outcome = recoverTransactionOnce(directory, repoRoot, options);
  while (outcome === LOOK_AGAIN);
  return outcome;
}

function recoverTransactionOnce(directory, repoRoot, options) {
  const manifestPath = path.join(directory, 'manifest.json');
  let content;
  let manifest;
  try { content = readFileSync(manifestPath, 'utf8'); manifest = JSON.parse(content); }
  catch (err) {
    if (err?.code === 'ENOENT') return clearUnstartedTransaction(directory, repoRoot, options);
    throw unreadableTransaction(manifestPath);
  }
  const liveness = processOwnerLiveness(manifest?.owner);
  // Before anything else, also for a record that is complete: its owner is still
  // deleting the files. A newer version finishes its own live transaction.
  if (liveness === 'live' && (newerSchema(manifest) || manifest.status !== 'failed-manual')) return null;
  try { validateManifest(manifest, manifestPath, directory, repoRoot, options); }
  catch (err) {
    // The record goes last, so it was finished while it was being checked.
    if (!existsSync(manifestPath)) return null;
    throw err;
  }
  if (manifest.status === 'failed-manual') throw new MutationConflictError(transactionRepairMessage(manifestPath, manifest, 'Transaction is marked failed/manual and will not be retried automatically.'));

  const whileLocked = (paths, work, { gitIndex = false } = {}) => {
    try {
      return whileHolding([
        ...(gitIndex ? [() => acquireGitIndexLock(repoRoot, options)] : []),
        () => acquirePathLocks([...paths, directory], { ...options, repoRoot }),
      ], () => {
        let current = null;
        try { current = readFileSync(manifestPath, 'utf8'); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
        return current === content ? work() : LOOK_AGAIN;
      });
    } catch (err) {
      // Another process holds these paths or the Git index, almost always
      // because it is recovering this same transaction. That is not evidence
      // of damage, and the record is as recoverable as it was. The caller's own
      // locks still guard the paths it changes, so it may go on.
      if (err instanceof MutationLockError) return { id: manifest.id, result: 'deferred-locked' };
      throw err;
    }
  };
  const outcome = result => ({
    id: manifest.id,
    result,
    retainedDirectories: manifest.createdDirectories.filter(item => existsSync(item.path)).map(item => item.path),
    retainedGitPaths: manifest.gitIndex.retainedPaths.filter(item => existsSync(item)),
  });
  const retainsNothing = item => item.retainedDirectories.length === 0 && item.retainedGitPaths.length === 0;

  if (manifest.status === 'complete') {
    const completed = outcome(manifest.result === 'committed' ? 'rolled-forward' : manifest.result);
    if (!retainsNothing(completed)) return completed;
    if (liveness !== 'dead') return null;
    return whileLocked([], () => { cleanupTransactionDirectory(directory, manifest, options); return completed; });
  }
  if (liveness !== 'dead') throw new MutationConflictError(`Cannot prove transaction owner is dead for ${manifestPath}; refusing recovery.`);
  return whileLocked(manifest.participants.map(item => item.path), () => {
    recoverLockedTransaction({ directory, manifestPath, manifest }, repoRoot, options);
    const finished = outcome(manifest.result);
    if (retainsNothing(finished)) {
      setMoveManifestPhase({ manifest, manifestPath }, 'cleanup', options);
      cleanupTransactionDirectory(directory, manifest, options);
    }
    return finished;
  }, { gitIndex: Boolean(manifest.gitIndex.before) });
}

function unreadableTransaction(manifestPath) {
  return new MutationConflictError(`Unreadable transaction manifest: ${manifestPath}. Preserve its artifacts and repair it manually.`);
}

// A folder without a record. The record is the first thing its owner writes and
// the last it deletes, so at most a temporary copy of the record is in it and
// nothing outside it was changed. Only the folder's name says whose it is.
function clearUnstartedTransaction(directory, repoRoot, options) {
  const unstarted = () => {
    let names;
    try { names = readdirSync(directory); }
    catch (err) { if (err?.code === 'ENOENT') return null; throw err; }
    if (!names.every(name => transactionTempOf(name) === 'manifest.json')) throw unreadableTransaction(path.join(directory, 'manifest.json'));
    return names;
  };
  const pid = /^(\d+)-\d+-\d+$/.exec(path.basename(directory))?.[1];
  if (pid && processOwnerLiveness({ pid: Number(pid), hostname: os.hostname() }) !== 'dead') return null;
  if (existsSync(path.join(directory, 'manifest.json'))) return LOOK_AGAIN;
  if (!unstarted()) return null;
  try {
    return whileHolding([() => acquirePathLocks([directory], { ...options, repoRoot })], () => {
      const names = unstarted();
      if (!names) return null;
      for (const name of names) unlinkSync(path.join(directory, name));
      rmdirSync(directory);
      fsyncDirectory(path.dirname(directory), options, 'transaction-resume-empty-cleanup');
      return { id: path.basename(directory), result: 'cleanup-completed' };
    });
  } catch (err) {
    if (err instanceof MutationLockError) return null;
    throw err;
  }
}

// Under the locks, the Git index's among them where the record has a copy of it.
// Nothing before the first restore is evidence of damage, so a
// refusal there leaves the record active for the next command to try again.
// Marking it failed/manual refuses every later change in the repository.
function recoverLockedTransaction(transaction, repoRoot, options) {
  const { directory, manifestPath, manifest } = transaction;
  const { gitIndex } = manifest;
  const save = () => durableJson(manifestPath, manifest, options);
  const refusal = reason => new MutationConflictError(transactionRepairMessage(manifestPath, manifest, reason));
  let current = null;
  if (gitIndex.before) {
    current = captureGitIndexGeneration(repoRoot);
    if (current.indexPath !== gitIndex.before.indexPath) throw new MutationConflictError(`Recovery environment selects a different Git index than ${manifestPath}; refusing recovery.`);
    reclaimAbandonedIndexWork(transaction, current, repoRoot, options, refusal);
  }
  const states = manifest.participants.map(participantState);
  if (states.includes('unknown')) throw refusal('Canonical generations are ambiguous.');
  const forward = states.every(state => state === 'new');
  let indexCopy = null;
  if (!forward && gitIndex.before && gitIndex.ownedAfter && !sameGitIndexGeneration(current, gitIndex.before)) {
    // The copy is checked before any file is restored, and only where it will
    // be written back: cleanup may already have deleted it.
    try {
      if (sameGitIndexGeneration(current, gitIndex.ownedAfter) || gitIndexHoldsMove(manifest.gitMove.source, manifest.gitMove.target, repoRoot)) {
        indexCopy = loadGitIndexCopy(gitIndex.before);
      }
    } catch (err) { throw refusal(`Recovery changed nothing: ${err.message}`); }
  }
  try {
    if (forward) finishGitMove(transaction, current, repoRoot, options);
    else {
      for (const participant of [...manifest.participants].reverse()) publishParticipantGeneration(participant, participant.old, repoRoot, options);
      if (indexCopy) restoreGitIndexCas(indexCopy, gitIndex.ownedAfter, repoRoot, {
        artifactPath: path.join(directory, 'git-index-restore'),
        testHooks: recordPreparedIndex(transaction, options, ['afterGitRestoreArtifact', 'afterGitRestorePrepared']),
      });
    }
    manifest.phase = 'recovered';
    manifest.result = forward ? 'rolled-forward' : 'rolled-back';
    manifest.status = 'complete';
    save();
    options.testHooks?.afterTransactionPhase?.('recovery', { manifestPath, manifest });
  } catch (err) {
    if (err instanceof MutationLockError) throw err;
    // Another process had the index. Every file is at one generation by now
    // and the record still says what the index owes.
    if (gitIndexPublicationRaced(err)) {
      throw refusal(`Recovery could not update the Git index, and the next change tries again: ${err.message}${forward ? '' : `\n${undoneMoveInIndexAdvice(manifest)}`}`);
    }
    try {
      manifest.phase = 'failed-manual';
      manifest.result = 'failed-manual';
      manifest.status = 'failed-manual';
      save();
    } catch { /* retain original manifest and every artifact */ }
    throw refusal(`Recovery failed and evidence was retained: ${err.message}`);
  }
}

// Clears the dead owner's index files and notes that they are gone, so that the
// files this recovery writes are never taken for the ones an older note
// describes.
function reclaimAbandonedIndexWork({ directory, manifestPath, manifest }, current, repoRoot, options, refusal) {
  const { gitIndex } = manifest;
  // Killed after its index was published and before it said so.
  const published = !gitIndex.ownedAfter && gitIndex.prepared?.state === 'prepared' && sameGitIndexGeneration(current, gitIndex.prepared.generation);
  const noted = Boolean(gitIndex.prepared || gitIndex.hold || published);
  let reclaimed;
  try {
    if (gitIndex.hold) releaseGitIndexHold(repoRoot, gitIndex.hold);
    reclaimed = reclaimPreparedGitIndex(gitIndex, repoRoot, { ...options, abandoned: true });
  } catch (err) { throw refusal(`Prepared Git index recovery failed: ${err.message}`); }
  if (reclaimed.retainedPaths.length) {
    gitIndex.retainedPaths = [...new Set([...gitIndex.retainedPaths, ...reclaimed.retainedPaths])];
    manifest.phase = 'failed-manual';
    manifest.result = 'failed-manual';
    manifest.status = 'failed-manual';
    durableJson(manifestPath, manifest, options);
    throw refusal(`Git preparation left unverified work that was preserved and requires manual recovery: ${reclaimed.retainedPaths.join(', ')}`);
  }
  if (published) gitIndex.ownedAfter = gitIndex.prepared.generation;
  gitIndex.prepared = null;
  gitIndex.hold = null;
  if (noted) durableJson(manifestPath, manifest, options);
  // Written by a process that was killed before the record described it.
  for (const name of ['git-index-prepared', 'git-index-restore']) {
    const artifact = path.join(directory, name);
    if (lstatSync(artifact, { throwIfNoEntry: false })?.isFile()) unlinkSync(artifact);
  }
}

// Every document is at its new path: bring the index there too.
function finishGitMove(transaction, current, repoRoot, options) {
  const { gitIndex, gitMove } = transaction.manifest;
  if (!gitMove) return;
  if (!gitIndex.before) throw new Error('The transaction has no Git index generation to finish from.');
  const holdsMove = () => gitIndexHoldsMove(gitMove.source, gitMove.target, repoRoot);
  if (gitIndex.ownedAfter) {
    // Staging that landed on top of ours since then keeps it.
    if (!sameGitIndexGeneration(current, gitIndex.ownedAfter) && !holdsMove()) throw new Error('Git index no longer matches the transaction-owned committed generation; current staging was preserved.');
    return;
  }
  if (!sameGitIndexGeneration(current, gitIndex.before) && holdsMove()) {
    gitIndex.ownedAfter = gitIndexDescriptor(current);
    return;
  }
  // Nothing of the move is in the index, whatever else has landed there, so it
  // is staged on top, as its owner would have done.
  transaction.gitIndexBefore = current;
  stageTransactionMove(transaction, repoRoot, options);
}

function undoneMoveInIndexAdvice({ gitMove }) {
  return `The Git index still lists the move that was undone. To take it out, run \`git reset -q -- "${gitMove.source}" "${gitMove.target}"\` at the top of the project.`;
}

// Keep inspection and the locked doctor apply on the same conservative verdict.
function transactionResolution(manifest, directory, repoRoot) {
  const present = file => {
    try { lstatSync(file); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const participants = manifest.participants.map(item => ({ path: item.path, label: item.label, state: participantState(item) }));
  const states = new Set(participants.map(item => item.state));
  const uniform = states.size === 1 && (states.has('old') || states.has('new'));
  const retainedGitPaths = [...new Set([
    ...manifest.gitIndex.retainedPaths,
    manifest.gitIndex.prepared?.tempPath,
    manifest.gitIndex.hold,
  ].filter(item => item && present(item)))];
  const retainedDirectories = manifest.createdDirectories.filter(item => present(item.path)).map(item => item.path);
  const knownArtifacts = transactionFileNames(manifest);
  const otherArtifacts = readdirSync(directory).some(name => {
    const artifact = path.join(directory, name);
    return !(knownArtifacts.has(name) || knownArtifacts.has(transactionTempOf(name))) || !lstatSync(artifact).isFile();
  });
  // Completion durably records commit or rollback. Later edits, consumption,
  // or deletion need not match the historical participants to retire evidence.
  const complete = manifest.status === 'complete';
  const verifiedDirectories = complete
    && manifest.createdDirectories.filter(item => retainedDirectories.includes(item.path)).every(item => {
      try {
        const stat = lstatSync(item.path);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !item.identity
          || stat.dev !== item.identity.dev || stat.ino !== item.identity.ino) return false;
        const entries = readdirSync(item.path);
        if (entries.includes(path.basename(item.marker))) {
          if (!lstatSync(item.marker).isFile() || readFileSync(item.marker, 'utf8') !== `${item.token}\n`) return false;
        } else if (!['removing', 'removed'].includes(item.markerState)) return false;
        return true;
      } catch { return false; }
    });
  // The record is what can still take an undone move out of the index, or put a
  // finished one into it.
  const indexReason = !complete && uniform ? indexOwed(manifest, states.has('new'), repoRoot) : null;
  const resolvable = (complete ? verifiedDirectories : uniform && retainedDirectories.length === 0)
    && retainedGitPaths.length === 0 && !otherArtifacts && !indexReason;
  return { participants, generation: uniform ? [...states][0] : null, retainedGitPaths, retainedDirectories, resolvable,
    reason: resolvable ? null : !complete && !uniform ? 'Canonical files do not agree on one generation' : indexReason ?? 'Retained artifacts need manual review' };
}

// Why the index does not agree with documents that are all at their new paths,
// or all back at their old ones.
function indexOwed(manifest, moved, repoRoot) {
  const { gitMove, gitIndex: { before } } = manifest;
  if (!gitMove || !before) return null;
  try {
    const current = captureGitIndexGeneration(repoRoot);
    if (current.indexPath !== before.indexPath) return 'The transaction belongs to another Git index than the selected one';
    if (!moved && sameGitIndexGeneration(current, before)) return null;
    if (gitIndexHoldsMove(gitMove.source, gitMove.target, repoRoot) === moved) return null;
    if (!moved) return undoneMoveInIndexAdvice(manifest);
    return manifest.status === 'active'
      ? 'The documents moved but the Git index still lists the old path. The next archive or rename finishes that'
      : `The documents moved but the Git index still lists the old path. To stage the move, run \`git add -f -A -- "${gitMove.target}" "${gitMove.source}"\` at the top of the project.`;
  } catch (err) { return `The Git index could not be checked: ${err.message}`; }
}

// Shared by setup's preview and refusal, using the doctor's verdict and reason.
export function transactionResolutionAdvice(item) {
  if (item.ownerLiveness === 'live' || item.lockHeld) return 'Another runlist process is mid-move; rerun setup once it finishes';
  if (item.resolvable) return 'Run runlist doctor --transactions --apply, then rerun setup';
  const retained = item.retainedGitPaths?.length ? ` Retained Git artifacts: ${item.retainedGitPaths.join(', ')}.` : '';
  const reason = (item.reason ?? 'Recovery has not established a complete generation').replace(/\.+$/, '');
  const generation = item.status === 'complete' ? '' : 'restore one complete generation, ';
  return `${reason}.${retained} Manually inspect the canonical files and recovery artifacts in ${item.directory}; ${generation}preserve any unverified artifacts, then remove that transaction directory and rerun setup`;
}

const MID_MOVE = 'Another runlist process is mid-move; rerun later once it finishes';

// Report on every transaction manifest without mutating anything, so a wedged
// repo can be diagnosed. `recoverAbandonedTransactions` deliberately refuses to
// guess and throws; that left no way to even SEE the state short of reading
// JSON by hand, and a single failed-manual manifest blocks every mutation in
// the repo. Never throws for a manifest it cannot parse — an unreadable one is
// itself the finding.
export function inspectTransactions(repoRoot, options = {}) {
  const root = transactionRoot(repoRoot, options);
  if (!existsSync(root)) return [];
  const report = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      report.push({ id: entry.name, directory: path.join(root, entry.name), readable: false, reason: 'Unsafe entry in transaction root', resolvable: false });
      continue;
    }
    const directory = path.join(root, entry.name);
    const manifestPath = path.join(directory, 'manifest.json');
    let manifest;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); }
    catch (err) {
      report.push({ id: entry.name, directory, manifestPath, readable: false, reason: err?.code === 'ENOENT' ? 'No manifest' : `Unreadable manifest: ${err.message}`, resolvable: false });
      continue;
    }
    let resolution;
    try {
      validateManifest(manifest, manifestPath, directory, repoRoot, options);
      resolution = transactionResolution(manifest, directory, repoRoot);
    }
    catch (err) {
      // A live owner changes and deletes what the check looks at.
      const reason = processOwnerLiveness(manifest?.owner) === 'live' ? MID_MOVE : err.message;
      report.push({ id: entry.name, directory, manifestPath, status: manifest?.status, readable: false, reason, resolvable: false });
      continue;
    }
    const lockHeld = [directory, ...manifest.participants.map(item => item.path)].some(item => {
      const lockPath = lockPathFor(canonicalPath(item), repoRoot);
      return existsSync(lockPath) && processOwnerLiveness(lockOwner(lockPath)) !== 'dead';
    });
    const ownerLiveness = processOwnerLiveness(manifest.owner);
    report.push({
      id: manifest.id,
      directory,
      manifestPath,
      readable: true,
      status: manifest.status,
      phase: manifest.phase,
      result: manifest.result,
      operation: manifest.operation,
      createdAt: manifest.createdAt,
      ownerLiveness,
      lockHeld,
      ...resolution,
      ...(lockHeld || ownerLiveness === 'live' ? { resolvable: false, reason: MID_MOVE } : {}),
    });
  }
  return report;
}

// Clear the manifests inspectTransactions marked resolvable. Touches no
// canonical file. Complete manifests need only verified cleanup evidence;
// non-complete manifests still require one uniform generation.
export function resolveTransactions(repoRoot, options = {}) {
  const cleared = [];
  for (const item of inspectTransactions(repoRoot, options)) {
    if (!item.resolvable) continue;
    let manifest, manifestContent;
    try {
      manifestContent = readFileSync(item.manifestPath, 'utf8');
      manifest = JSON.parse(manifestContent);
    } catch { continue; }
    whileHolding([
      ...(manifest.gitIndex?.before ? [() => acquireGitIndexLock(repoRoot, options)] : []),
      () => acquirePathLocks([item.directory, ...manifest.participants.map(entry => entry.path)], { ...options, repoRoot }),
    ], () => {
      // Re-check under the lock: nothing may have moved since inspection.
      try {
        if (readFileSync(item.manifestPath, 'utf8') !== manifestContent) return;
        validateManifest(manifest, item.manifestPath, item.directory, repoRoot, options);
      } catch { return; }
      const verdict = transactionResolution(manifest, item.directory, repoRoot);
      if (!verdict.resolvable) return;
      // As on commit, remove verified markers deepest first, and remove only
      // folders that become empty. A crash leaves the marker state resumable.
      for (const entry of [...manifest.createdDirectories].sort((a, b) => b.path.length - a.path.length)) {
        if (!verdict.retainedDirectories.includes(entry.path)) continue;
        if (existsSync(entry.marker)) {
          entry.markerState = 'removing';
          durableJson(item.manifestPath, manifest, options);
          unlinkSync(entry.marker);
          fsyncDirectory(entry.path, options, 'transaction-directory-marker-delete');
          entry.markerState = 'removed';
          durableJson(item.manifestPath, manifest, options);
        }
        if (readdirSync(entry.path).length === 0) {
          rmdirSync(entry.path);
          fsyncDirectory(path.dirname(entry.path), options, 'transaction-directory-delete');
        }
      }
      cleanupTransactionDirectory(item.directory, manifest, options);
      cleared.push({ id: item.id, generation: verdict.generation });
    });
  }
  return cleared;
}

function ensureDirectoryDurable(directory, options, phase) {
  if (existsSync(directory)) return false;
  const parent = path.dirname(directory);
  if (!existsSync(parent)) ensureDirectoryDurable(parent, options, phase);
  try { mkdirSync(directory); }
  catch (err) { if (err?.code === 'EEXIST') return false; throw err; }
  fsyncDirectory(parent, options, phase);
  return true;
}

function beginMoveManifest({ repoRoot, transactionId, operation, sessionId, source, targetPath, targetContent, updates, creations, deletions, gitIndex, tracked }, options) {
  const root = transactionRoot(repoRoot, options);
  ensureDirectoryDurable(root, options, 'transaction-root-create');
  const directory = path.join(root, transactionId);
  mkdirSync(directory);
  try { fsyncDirectory(root, options, 'transaction-directory-create'); }
  catch (err) {
    try { rmdirSync(directory); fsyncDirectory(root, options, 'transaction-directory-create-rollback'); } catch { /* preserve durability error */ }
    throw err;
  }
  const participants = [];
  const add = (filePath, oldGeneration, newGeneration, label) => {
    const index = participants.length;
    const old = oldGeneration.exists ? {
      exists: true, hash: oldGeneration.hash, mode: oldGeneration.mode,
      artifact: path.join(directory, `${index}-old`),
    } : { exists: false, artifact: null };
    const next = newGeneration.exists ? {
      exists: true, hash: contentHash(newGeneration.content), mode: newGeneration.mode,
      artifact: path.join(directory, `${index}-new`),
    } : { exists: false, artifact: null };
    const policy = String(filePath).endsWith('.md') ? 'managed' : 'generated';
    participants.push({ path: path.resolve(filePath), policy, label, old, new: next, transientHashes: [], _oldContent: oldGeneration.content, _newContent: newGeneration.content });
  };
  add(source.path, { exists: true, content: source.content, hash: source.hash, mode: source.identity.mode }, { exists: false }, 'source');
  add(targetPath, { exists: false }, { exists: true, content: targetContent, mode: source.identity.mode }, 'target');
  for (const item of updates) add(item.path,
    { exists: true, content: item.snapshot.content, hash: item.snapshot.hash, mode: item.snapshot.identity.mode },
    { exists: true, content: item.content, mode: item.snapshot.identity.mode }, item.label === 'handoff' ? 'handoff' : item.label === 'ownership' || !String(item.path).endsWith('.md') ? 'ownership' : 'referrer');
  for (const item of creations) add(item.path, { exists: false }, { exists: true, content: item.content, mode: item.mode ?? (0o666 & ~process.umask()) }, item.label === 'ownership' || !String(item.path).endsWith('.md') ? 'ownership' : 'creation');
  for (const item of deletions) add(item.path,
    { exists: true, content: item.snapshot.content, hash: item.snapshot.hash, mode: item.snapshot.identity.mode }, { exists: false }, item.label === 'ownership' || !String(item.path).endsWith('.md') ? 'ownership' : 'deletion');
  const backup = path.join(directory, 'source-backup');
  const stagedPath = path.join(directory, 'target-staged');
  // Recorded before any new file is reserved, so that whatever a kill leaves of
  // it is a file the record explains. Recovery may reserve the old ones again.
  const reservation = JSON.stringify({
    runlistReservation: true, transactionId, sourcePath: source.path, backup, pid: process.pid, createdAt: new Date().toISOString(),
  }) + '\n';
  for (const item of participants) if (!item.old.exists || !item.new.exists) item.reservation = reservation;
  const gitPreparedArtifact = path.join(directory, 'git-index-prepared');
  const gitRestoreArtifact = path.join(directory, 'git-index-restore');
  const manifest = {
    schema: TRANSACTION_SCHEMA,
    id: transactionId,
    operation: operation ?? 'move',
    sessionId: sessionId ?? null,
    owner: currentProcessOwner(),
    createdAt: new Date().toISOString(),
    phase: 'manifest',
    status: 'active',
    result: null,
    directory,
    directoryToken: randomUUID(),
    participants: participants.map(({ _oldContent, _newContent, ...participant }) => participant),
    // `before` is named once its copy is on disk (stageMoveManifest).
    gitIndex: { before: null, prepared: null, ownedAfter: null, hold: null, retainedPaths: [] },
    gitMove: tracked ? { source: path.relative(repoRoot, source.path).split(path.sep).join('/'), target: path.relative(repoRoot, targetPath).split(path.sep).join('/') } : null,
    recoveryArtifacts: [
      backup, stagedPath,
      ...(tracked ? [gitPreparedArtifact, gitRestoreArtifact] : []),
      ...(gitIndex ? GIT_INDEX_COPY_NAMES.map(name => path.join(directory, name)) : []),
    ],
    createdDirectories: [],
  };
  const manifestPath = path.join(directory, 'manifest.json');
  try { durableJson(manifestPath, manifest, options); }
  catch (err) {
    try { cleanupTransactionDirectory(directory, manifest, options); }
    catch (cleanupError) { err.message += `\nCould not clean failed manifest publication: ${cleanupError.message}`; }
    throw err;
  }
  // `gitIndexBefore` is the same generation as the record's `before`, with its bytes.
  return { directory, manifestPath, manifest, participants, gitIndexBefore: gitIndex ?? null, backup, stagedPath, reservation, gitRestoreArtifact, createdDirectories: [], createdDirectoryOwnership: new Set() };
}

function stageMoveManifest(transaction, targetContent, sourceMode, options) {
  for (let index = 0; index < transaction.participants.length; index++) {
    const participant = transaction.participants[index];
    if (participant.old.exists) writeTransactionArtifact(transaction.directory, `${index}-old`, participant._oldContent, participant.old.mode);
    if (participant.new.exists) writeTransactionArtifact(transaction.directory, `${index}-new`, participant._newContent, participant.new.mode);
  }
  writeTransactionArtifact(transaction.directory, 'target-staged', targetContent, sourceMode);
  // No document is touched before this, so until now a crash needs none of them.
  fsyncDirectory(transaction.directory, options, 'transaction-artifact');
  if (transaction.gitIndexBefore) transaction.manifest.gitIndex.before = storeGitIndexCopy(transaction, transaction.gitIndexBefore, options);
  setMoveManifestPhase(transaction, 'staging', options);
}

function ensureTransactionDirectory(directory, transaction, options, participantPath) {
  if (existsSync(directory)) return;
  const missing = [];
  let cursor = directory;
  while (!existsSync(cursor)) { missing.unshift(cursor); cursor = path.dirname(cursor); }
  for (const item of missing) {
    const intent = {
      path: item,
      participantPath: path.resolve(participantPath),
      marker: path.join(item, `${ARTIFACT_PREFIX}transaction-${transaction.manifest.id}`),
      token: transaction.manifest.directoryToken,
      markerState: 'intended',
      identity: null,
    };
    transaction.manifest.createdDirectories.push(intent);
    transaction.createdDirectories.push(intent);
    durableJson(transaction.manifestPath, transaction.manifest, options);
    options.testHooks?.afterTransactionPhase?.('directory-intent', { directory: item, intent, manifestPath: transaction.manifestPath });
    mkdirSync(item);
    transaction.createdDirectoryOwnership.add(item);
    fsyncDirectory(path.dirname(item), options, 'canonical-directory-create');
    options.testHooks?.afterTransactionPhase?.('directory-create', { directory: item, intent, manifestPath: transaction.manifestPath });
    const createdIdentity = lstatSync(item);
    intent.identity = { dev: createdIdentity.dev, ino: createdIdentity.ino };
    durableJson(transaction.manifestPath, transaction.manifest, options);
    const fd = openSync(intent.marker, 'wx', 0o600);
    try { writeFileSync(fd, `${intent.token}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDirectory(item, options, 'canonical-directory-marker');
    intent.markerState = 'created';
    durableJson(transaction.manifestPath, transaction.manifest, options);
    options.testHooks?.afterTransactionPhase?.('directory-marker', { directory: item, intent, manifestPath: transaction.manifestPath });
  }
}

// False where a peer has put a file in it since it was looked at.
function removeEmptyDirectory(directory) {
  try { rmdirSync(directory); return true; }
  catch (err) { if (['ENOTEMPTY', 'EEXIST'].includes(err?.code)) return false; throw err; }
}

// The folders a move would have to create. They are locked with its files, so
// two moves into one that is not there yet do not both create it.
function missingDirectories(filePaths) {
  const missing = new Set();
  for (const filePath of filePaths) {
    for (let cursor = path.dirname(path.resolve(filePath)); !missing.has(cursor) && !existsSync(cursor); cursor = path.dirname(cursor)) missing.add(cursor);
  }
  return [...missing];
}

function cleanupCreatedDirectories(transaction, options) {
  let complete = true;
  const manifest = transaction.manifest ?? transaction;
  for (const intent of [...transaction.createdDirectories].reverse()) {
    try {
      const directory = intent.path;
      if (!(transaction.createdDirectoryOwnership instanceof Set) || !transaction.createdDirectoryOwnership.has(directory)) continue;
      if (!existsSync(directory)) continue;
      const currentIdentity = lstatSync(directory);
      if (!currentIdentity.isDirectory() || !intent.identity || currentIdentity.dev !== intent.identity.dev || currentIdentity.ino !== intent.identity.ino) {
        complete = false;
        continue;
      }
      if (!existsSync(intent.marker)) {
        if (['removing', 'removed'].includes(intent.markerState)) {
          if (readdirSync(directory).length === 0) {
            rmdirSync(directory);
            fsyncDirectory(path.dirname(directory), options, 'canonical-directory-rollback');
          }
          continue;
        }
        complete = false;
        continue;
      }
      if (lstatSync(intent.marker).isSymbolicLink() || readFileSync(intent.marker, 'utf8') !== `${intent.token}\n`) {
        complete = false;
        continue;
      }
      const entries = readdirSync(directory).filter(entry => path.join(directory, entry) !== intent.marker);
      intent.markerState = 'removing';
      if (transaction.manifestPath) durableJson(transaction.manifestPath, manifest, options);
      unlinkSync(intent.marker);
      fsyncDirectory(directory, options, 'canonical-directory-marker-delete');
      if (entries.length === 0 && removeEmptyDirectory(directory)) {
        fsyncDirectory(path.dirname(directory), options, 'canonical-directory-rollback');
      } else {
        intent.markerState = 'removed';
        if (transaction.manifestPath) durableJson(transaction.manifestPath, manifest, options);
      }
    } catch { complete = false; }
  }
  return complete;
}

// The Git index snapshot a move stages against is captured before the content
// phase, which in a repo with thousands of docs takes seconds. Anything that
// rewrites `.git/index` in that window — including a bare `git status`, which
// rewrites it to refresh its stat cache — used to fail the publication CAS and
// abort the whole move. Re-base on the generation that is current at staging
// time instead: nothing of ours has reached the index yet, so our staging
// belongs on top of whatever landed meanwhile, which is exactly what a plain
// `git mv` would produce. The manifest records the new base durably BEFORE any
// index work, so recovery of a crash mid-stage still restores what it must. The
// new copy is complete before the record names it, and the old one goes only
// after that, so the record always names a whole copy.
function rebaseGitIndexSnapshot(transaction, repoRoot, options) {
  const { manifest, directory } = transaction;
  const { gitIndex } = manifest;
  const replaced = gitIndex.before;
  const { schema, recoveryArtifacts } = manifest;
  try {
    const current = captureGitIndexGeneration(repoRoot, transaction.gitIndexBefore);
    if (current.indexPath !== replaced.indexPath) {
      throw new MutationConflictError('The selected Git index changed while the move was in flight; staging was not attempted.');
    }
    if (sameGitIndexGeneration(current, replaced)) return;
    gitIndex.before = storeGitIndexCopy(transaction, current, options);
    // An older record that is being recovered holds its copy inside it.
    manifest.schema = TRANSACTION_SCHEMA;
    manifest.recoveryArtifacts = [...new Set([...recoveryArtifacts, ...GIT_INDEX_COPY_NAMES.map(name => path.join(directory, name))])];
    durableJson(transaction.manifestPath, manifest, options);
    transaction.gitIndexBefore = current;
  } catch (err) {
    // Every earlier attempt lost its race and this one has staged nothing, so
    // nothing of ours is in the index. The old copy is still there to name.
    Object.assign(manifest, { schema, recoveryArtifacts });
    gitIndex.before = replaced;
    throw markUnpublishedIndexError(err);
  }
  options.testHooks?.afterTransactionPhase?.('git-index-rebase', { manifestPath: transaction.manifestPath, manifest: transaction.manifest });
  if (!replaced.artifact) return;
  // Best effort: the record lists it, so cleanup removes what this could not.
  try {
    unlinkSync(replaced.artifact);
    fsyncDirectory(transaction.directory, options, 'transaction-git-index-copy-delete');
  } catch { return; }
  options.testHooks?.afterTransactionPhase?.('git-index-copy-delete', { manifestPath: transaction.manifestPath, manifest: transaction.manifest });
}

const PREPARED_INDEX_PHASES = {
  afterGitIndexArtifact: 'git-index-artifact', afterGitIndexPrepareStep: 'git-index-prepare-step', afterGitIndexPrepared: 'git-index-prepared',
};

// Hooks that write what the index code has on disk into the record, each
// before anything is done with it.
function recordPreparedIndex({ manifest, manifestPath }, options, names) {
  return {
    ...options.testHooks,
    ...Object.fromEntries(names.map(name => [name, info => {
      manifest.gitIndex.prepared = info.prepared;
      durableJson(manifestPath, manifest, options);
      if (PREPARED_INDEX_PHASES[name]) options.testHooks?.afterTransactionPhase?.(PREPARED_INDEX_PHASES[name], { manifestPath, manifest });
      options.testHooks?.[name]?.(info);
    }])),
  };
}

// Stages the move and publishes the index, for a move and for the recovery of
// one. The caller holds the index lock.
function stageTransactionMove(transaction, repoRoot, options) {
  const { manifest, manifestPath, directory } = transaction;
  const { gitIndex, gitMove } = manifest;
  const phaseHook = (name, phase) => [name, info => {
    options.testHooks?.afterTransactionPhase?.(phase, { manifestPath, manifest, ...info });
    options.testHooks?.[name]?.(info);
  }];
  const testHooks = {
    ...recordPreparedIndex(transaction, options, ['afterGitIndexArtifact', 'afterGitIndexWorkSeed', 'afterGitIndexPrepareStep', 'afterGitIndexPrepared']),
    ...Object.fromEntries([
      phaseHook('afterGitIndexSubprocessBeforeCheckpoint', 'git-index-post-subprocess'),
      phaseHook('afterGitIndexLock', 'git-index-lock'),
      phaseHook('afterGitIndexCompare', 'git-index-compare'),
      phaseHook('afterGitIndexPublication', 'git-index-publication'),
    ]),
  };
  const stage = held => {
    rebaseGitIndexSnapshot(transaction, repoRoot, options);
    gitIndex.ownedAfter = stageMovePathsCas(gitMove.source, gitMove.target, repoRoot, transaction.gitIndexBefore, {
      testHooks, held, artifactPath: path.join(directory, 'git-index-prepared'), beforeCopy: gitIndex.before.artifact,
    });
    durableJson(manifestPath, manifest, options);
  };
  const stageHeld = () => {
    // The copy of the index that won, written before Git's lock is taken. What
    // is left to do under it is one Git command and the publication.
    rebaseGitIndexSnapshot(transaction, repoRoot, options);
    const plain = !gitIgnoresCase(repoRoot);
    try {
      gitIndex.hold = path.join(path.dirname(gitIndexLocations(repoRoot).indexPath), `${GIT_INDEX_HOLD_PREFIX}${process.pid}-${randomUUID()}`);
      durableJson(manifestPath, manifest, options);
      holdGitIndex(repoRoot, gitIndex.hold);
    } catch (err) { throw markUnpublishedIndexError(err); }
    options.testHooks?.afterTransactionPhase?.('git-index-hold', { manifestPath, manifest });
    const release = () => releaseGitIndexHold(repoRoot, gitIndex.hold);
    try { stage({ release, plain }); }
    finally {
      release();
      gitIndex.hold = null;
    }
  };
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt === 0) stage(null);
      else stageHeld();
      return;
    } catch (err) {
      // A raced attempt published nothing, so re-staging on the generation that
      // beat us is safe — and it is what the user asked for. Only contention is
      // retried; a refused `git add` is a verdict and retrying it just
      // multiplies the failure.
      if (attempt >= GIT_INDEX_STAGE_ATTEMPTS - 1 || !gitIndexPublicationRaced(err)) throw err;
      // Give up on the ORIGINAL error if the scratch state cannot be tidied: it
      // is the one carrying proof that nothing was published, which is what lets
      // the rollback finish instead of retaining the transaction for manual
      // repair.
      let reclaimed;
      try { reclaimed = reclaimPreparedGitIndex(gitIndex, repoRoot, options); }
      catch { throw err; }
      if (reclaimed.retainedPaths.length) throw err;
      gitIndex.prepared = null;
      durableJson(manifestPath, manifest, options);
      options.testHooks?.afterTransactionPhase?.('git-index-stage-retry', { manifestPath, manifest, attempt });
      Atomics.wait(sleepBuffer, 0, 0, GIT_INDEX_STAGE_BACKOFF_MS * (attempt + 1));
    }
  }
}

// Recovery goes by the files themselves. The phase is for who reads the record,
// so a phase with one step for each document is written at the first of them.
function setMoveManifestPhase(transaction, phase, options) {
  if (transaction.manifest.phase !== phase) {
    transaction.manifest.phase = phase;
    durableJson(transaction.manifestPath, transaction.manifest, options);
  }
  options.testHooks?.afterTransactionPhase?.(phase, { manifestPath: transaction.manifestPath, manifest: transaction.manifest });
}

function companionPhase(item, fallback) {
  const ownershipPath = [STATE_DIR, LEGACY_STATE_DIR]
    .some(dir => item.path.includes(`${path.sep}${dir}${path.sep}ownership${path.sep}`));
  return item.label === 'ownership' || ownershipPath ? 'ownership-publication' : fallback;
}

function statIdentity(stat) {
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    mode: Number(stat.mode & 0o7777n),
  };
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function sameGenerationIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size;
}

export function snapshotFile(filePath) {
  const resolved = path.resolve(filePath);
  const before = statSync(resolved, { bigint: true });
  if (!before.isFile()) throw new Error(`Mutation source is not a file: ${resolved}`);
  const content = readFileSync(resolved, 'utf8');
  const after = statSync(resolved, { bigint: true });
  const identity = statIdentity(after);
  if (!sameIdentity(statIdentity(before), identity) || BigInt(Buffer.byteLength(content)) !== after.size) {
    throw new MutationConflictError(`File changed while it was being read: ${resolved}`);
  }
  return { path: resolved, content, hash: contentHash(content), identity };
}

export function assertSnapshotCurrent(snapshot) {
  let current;
  try { current = snapshotFile(snapshot.path); }
  catch (err) {
    if (err?.code === 'ENOENT') throw new MutationConflictError(`File disappeared after it was read: ${snapshot.path}`);
    throw err;
  }
  const identityMatches = snapshot.identityKind === 'inode-content'
    ? sameGenerationIdentity(snapshot.identity, current.identity)
    : sameIdentity(snapshot.identity, current.identity);
  if (!identityMatches || snapshot.hash !== current.hash) {
    throw new MutationConflictError(`File changed after it was read; refusing to overwrite newer content: ${snapshot.path}`);
  }
}

// One call decides whether a path is there, because a peer may move the file
// between two.
function canonicalPath(filePath) {
  const suffix = [];
  let cursor = path.resolve(filePath);
  while (true) {
    try { return path.join(realpathSync(cursor), ...suffix); }
    catch (err) {
      const parent = path.dirname(cursor);
      if (parent === cursor) throw err;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function lockPathFor(canonical, repoRoot) {
  const key = createHash('sha256').update(canonical).digest('hex');
  return path.join(stateDir(repoRoot), 'locks', `${key}.lock`);
}

function ownerDescription(lockPath) {
  try {
    const owner = JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
    // Since it was taken: the owner wrote createdAt before it began to wait.
    const age = Math.max(0, Math.round(Date.now() - statSync(lockPath).ctimeMs));
    return `pid ${owner.pid} on ${owner.hostname} (process started ${owner.processStartedAt ?? 'unknown'}, lock age ${age}ms)`;
  } catch {
    return 'another process';
  }
}

function lockOwner(lockPath) {
  try { return JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8')); }
  catch { return null; }
}

function ownerIsDemonstrablyDead(owner) {
  return processOwnerLiveness(owner) === 'dead';
}

function removeLockDirectory(lockPath, lockRoot) {
  if (!contained(lockRoot, lockPath) || lstatSync(lockPath).isSymbolicLink()) return false;
  for (const entry of readdirSync(lockPath)) {
    if (!/^owner\.json$|^reclaiming$|^\.owner-[\w-]+\.tmp$/.test(entry)) return false;
    unlinkSync(path.join(lockPath, entry));
  }
  rmdirSync(lockPath);
  return true;
}

// A lock folder appears with its owner in it and disappears with it, each by one
// rename, so a process killed at any point leaves either no lock or one whose
// owner can be proved dead. What it can leave beside the lock is one of these:
// a claim that was never published, or a lock that was let go of.
const LOCK_LITTER = /^[\da-f]{64}\.(?:claim|released)-(\d+)-[\w-]+\.lock$/;
// Which reclaimed locks are kept, and for how long: see reclaimLock.
const RECLAIMED_LOCK = /\.lock\.reclaimed-[\da-f]{64}$/;
const RECLAIMED_LOCK_KEEP_MS = 60 * 60 * 1000;

function reclaimLock(lockPath, lockRoot) {
  let content;
  let owner = null;
  try { content = readFileSync(path.join(lockPath, 'owner.json'), 'utf8'); owner = JSON.parse(content); }
  catch { /* no owner to judge */ }
  // A live owner is never reclaimed, and neither is a folder without an owner:
  // an older runlist creates the folder first and may be paused before it
  // writes who it is.
  if (!owner) return !existsSync(lockPath);
  if (!ownerIsDemonstrablyDead(owner)) return false;
  // Named for the lock that was judged, and kept for a while. Another process
  // may have judged the same one and be about to move whatever is there by now,
  // which could be a live lock: it finds this name taken instead.
  try { renameSync(lockPath, `${lockPath}.reclaimed-${contentHash(content)}`); }
  catch { return !existsSync(lockPath); }
  sweepLockRoot(lockRoot);
  return true;
}

function sweepLockRoot(lockRoot) {
  for (const name of readdirSync(lockRoot)) {
    const entry = path.join(lockRoot, name);
    try {
      const pid = LOCK_LITTER.exec(name)?.[1];
      // The name has no host in it, so it counts only where no owner was written.
      if (pid ? processOwnerLiveness(lockOwner(entry) ?? { pid: Number(pid), hostname: os.hostname() }) === 'dead'
        : RECLAIMED_LOCK.test(name) && Date.now() - statSync(entry).ctimeMs > RECLAIMED_LOCK_KEEP_MS) removeLockDirectory(entry, lockRoot);
    } catch { /* a peer is clearing it */ }
  }
}

function claimLock(lockPath, canonical) {
  const token = randomUUID();
  const claim = lockPath.replace(/\.lock$/, `.claim-${process.pid}-${token}.lock`);
  mkdirSync(claim);
  writeFileSync(path.join(claim, 'owner.json'), JSON.stringify({
    token,
    ...currentProcessOwner(),
    createdAt: new Date().toISOString(),
    path: canonical,
  }) + '\n', { flag: 'wx' });
  return { lockPath, token, claim };
}

// Renaming onto a folder fails unless it is empty, and an empty one is looked
// for first because it may be an older runlist's lock.
function publishLock({ lockPath, claim }) {
  if (existsSync(lockPath)) return false;
  try { renameSync(claim, lockPath); return true; }
  catch (err) {
    if (['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(err?.code) && (existsSync(lockPath) || process.platform === 'win32')) return false;
    throw err;
  }
}

function releaseLock({ lockPath, token }, lockRoot) {
  if (lockOwner(lockPath)?.token !== token) return false;
  const released = lockPath.replace(/\.lock$/, `.released-${process.pid}-${token}.lock`);
  try { commitRename(lockPath, released); }
  catch { return removeLockDirectory(lockPath, lockRoot); }
  removeLockDirectory(released, lockRoot);
  return true;
}

// Takes each lock in turn, and lets go of them in reverse whatever happens.
function whileHolding(acquires, work) {
  const held = [];
  try {
    for (const acquire of acquires) held.push(acquire());
    return work();
  } finally { for (const release of held.reverse()) release(); }
}

/**
 * Runs `callback` while holding a lock on each path. A move whose process was
 * stopped still owns the files in its record: a change to one of them would
 * leave recovery nothing it recognizes, and that stops every later move. So
 * such a move is recovered before the callback runs. `settle: false` only
 * locks.
 */
export function withPathLocks(filePaths, options, callback) {
  if (options.settle === false) return whileHolding([() => acquirePathLocks(filePaths, options)], callback);
  return withSettledLocks(filePaths, options, callback);
}

const SETTLE_ATTEMPTS = 3;

// A stopped move is looked for under the locks, where the answer stays true: its
// owner held them until it died, and the next one cannot start without them.
// `gitIndex` takes the lock on the Git index too, before the others, and
// recovers every stopped move that may still owe the index something. `move`
// means a record that cannot be recovered stops the caller, as it stops every
// move. Any other change then waits for a later try while the record can still
// be recovered, and goes on where no change of its own could make that worse.
function withSettledLocks(filePaths, options, callback, { move = false, gitIndex = false } = {}) {
  const { repoRoot } = options;
  const beyondRecovery = new Set();
  for (let attempt = 1; ; attempt++) {
    let stopped;
    const result = whileHolding([
      ...(gitIndex ? [() => acquireGitIndexLock(repoRoot, options)] : []),
      () => acquirePathLocks(filePaths, options),
    ], () => {
      stopped = stoppedMoves(filePaths, repoRoot, options, gitIndex).filter(directory => !beyondRecovery.has(directory));
      return stopped.length ? null : callback();
    });
    if (!stopped.length) return result;
    if (attempt >= SETTLE_ATTEMPTS) throw new MutationLockError(`Another process is recovering a move that was stopped part-way (${stopped.map(item => path.basename(item)).join(', ')}). Nothing was changed; run the command again.`);
    for (const directory of stopped) {
      try { recoverTransaction(directory, repoRoot, options); }
      catch (err) {
        if (move || !(err instanceof MutationConflictError) || stillRecoverable(directory)) throw err;
        beyondRecovery.add(directory);
      }
    }
  }
}

// Whether a refused recovery can still succeed later, as when another program
// had the Git index: every file is at a generation the record knows.
function stillRecoverable(directory) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    return manifest.status === 'active' && !manifest.participants.map(participantState).includes('unknown');
  } catch { return false; }
}

function stoppedMoves(filePaths, repoRoot, options, gitIndex) {
  const root = transactionRoot(repoRoot, options);
  let names;
  try { names = readdirSync(root); }
  catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
  let wanted = null;
  return names.map(name => path.join(root, name)).filter(directory => {
    let manifest;
    try { manifest = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8')); } catch { return false; }
    if (manifest?.status !== 'active' || processOwnerLiveness(manifest.owner) !== 'dead') return false;
    if (gitIndex && manifest.gitMove) return true;
    wanted ??= new Set(filePaths.map(canonicalPath));
    return [...(manifest.participants ?? []), ...(manifest.createdDirectories ?? [])]
      .some(item => typeof item?.path === 'string' && wanted.has(canonicalPath(item.path)));
  });
}

// Held from before the documents are locked to the point where the move is
// either recorded as complete or taken back: a peer that published on top
// before that would leave nothing a rollback could restore.
function acquireGitIndexLock(repoRoot, options) {
  return acquirePathLocks([gitIndexLocations(repoRoot).indexPath], {
    ...options, repoRoot, timeoutMs: options.gitIndexLockTimeoutMs ?? GIT_INDEX_LOCK_TIMEOUT_MS,
    queueTimeoutMs: options.gitIndexLockTimeoutMs ?? GIT_INDEX_QUEUE_TIMEOUT_MS,
  });
}

function acquirePathLocks(filePaths, options) {
  const { repoRoot, timeoutMs = MUTATION_LOCK_TIMEOUT_MS, queueTimeoutMs = LOCK_QUEUE_TIMEOUT_MS, retryMs = 20 } = options;
  if (!repoRoot) throw new Error('withPathLocks requires repoRoot.');
  const canonicals = [...new Set(filePaths.map(canonicalPath))].sort();
  const lockRoot = safeGeneratedPath(path.join(stateDir(repoRoot), 'locks'), repoRoot, options, 'Lock root');
  ensureDirectoryDurable(lockRoot, options, 'lock-root-create');
  const acquired = [];
  const release = () => {
    let released = false;
    for (const lock of acquired.splice(0).reverse()) {
      try { released = releaseLock(lock, lockRoot) || released; } catch { /* preserve original error */ }
    }
    // Same batching on release. A lock directory that outlives a crash is
    // reclaimed by liveness check, so flushing each removal buys nothing.
    if (released) try { fsyncDirectory(lockRoot, options, 'lock-directory-delete'); } catch { /* preserve original error */ }
  };
  // The wait is for one holder. Where several commands want one document, each
  // holds it briefly and the last in the queue waits for all of them, so a
  // change of holder starts the wait again, up to a limit for the whole set.
  const limit = Date.now() + Math.max(timeoutMs, queueTimeoutMs);
  let deadline;
  try {
    for (const canonical of canonicals) {
      deadline = Math.min(limit, Date.now() + timeoutMs);
      const lockPath = lockPathFor(canonical, repoRoot);
      const lock = claimLock(lockPath, canonical);
      let holder = null;
      try {
        while (!publishLock(lock)) {
          if (reclaimLock(lockPath, lockRoot)) {
            if (Date.now() < deadline) continue;
            // Clearing a dead lock can use up the wait; nobody holds it now.
            if (publishLock(lock)) break;
          }
          const current = lockOwner(lockPath)?.token;
          if (holder && current && current !== holder) deadline = Math.min(limit, Date.now() + timeoutMs);
          holder = current ?? holder;
          if (Date.now() >= deadline) {
            throw new MutationLockError(`Timed out after ${timeoutMs}ms waiting for mutation lock on ${canonical} (held by ${ownerDescription(lockPath)}).`);
          }
          Atomics.wait(sleepBuffer, 0, 0, Math.min(retryMs, Math.max(1, deadline - Date.now())));
        }
      } catch (err) {
        try { removeLockDirectory(lock.claim, lockRoot); } catch { /* preserve original error */ }
        throw err;
      }
      // Deliberately not flushed. Every reader of owner.json reads it through
      // the page cache, which needs no flush, and a lock that does not survive
      // a crash is the correct state after one: nobody holds it. A flush of the
      // folder orders the entry, not the file's bytes, so all it could do is
      // make an entry outlive the owner it names, and it costs a real disk
      // flush per lock.
      acquired.push(lock);
    }
    // One flush for the whole set, not one per lock. Mutual exclusion comes
    // from the rename's atomicity, which is in-memory and needs no flush; this
    // fsync only has to make every lock durable before the callback mutates
    // anything, and one flush of the lock root does that for all of them. Per
    // lock it cost a full directory flush each (~6ms on APFS).
    if (acquired.length) fsyncDirectory(lockRoot, options, 'lock-directory-create');
    options.testHooks?.afterPathLocks?.(canonicals);
    return release;
  } catch (err) {
    release();
    throw err;
  }
}

function tempPathFor(filePath) {
  const base = path.basename(filePath);
  return path.join(path.dirname(filePath), `.${base}${ARTIFACT_PREFIX}tmp-${process.pid}-${Date.now()}-${tempSequence++}`);
}

function fsyncDirectory(dirPath, options = {}, phase = 'directory') {
  let fd;
  try {
    fd = openSync(dirPath, 'r');
    options.testHooks?.beforeDirectoryFsync?.(phase, dirPath);
    fsyncSync(fd);
  } catch (err) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EISDIR', 'EPERM'].includes(err?.code)) throw err;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
  }
}

function writeCompleteTemp(filePath, content, mode) {
  const tempPath = tempPathFor(filePath);
  let fd;
  try {
    fd = openSync(tempPath, 'wx', mode);
    writeFileSync(fd, content, 'utf8');
    fchmodSync(fd, mode);
    fsyncSync(fd);
    const finalStat = fstatSync(fd, { bigint: true });
    closeSync(fd);
    fd = undefined;
    return {
      path: tempPath,
      content,
      hash: contentHash(content),
      identity: statIdentity(finalStat),
    };
  } catch (err) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
    try { unlinkSync(tempPath); } catch { /* best effort */ }
    throw err;
  }
}

function committedGeneration(prepared, finalPath) {
  return {
    path: path.resolve(finalPath),
    content: prepared.content,
    hash: prepared.hash,
    identity: prepared.identity,
    identityKind: 'inode-content',
  };
}

function recoveryArtifact(filePath, content, mode, label) {
  const artifact = path.join(path.dirname(filePath), `.${path.basename(filePath)}${ARTIFACT_PREFIX}recovery-${label}-${randomUUID()}`);
  const temp = writeCompleteTemp(artifact, content, mode);
  renameSync(temp.path, artifact);
  fsyncDirectory(path.dirname(artifact));
  return artifact;
}

function rollbackConflict(error, message) {
  error.message += `\nRollback conflict: ${message}`;
}

function removeCommitted(snapshot, error, label) {
  try {
    assertSnapshotCurrent(snapshot);
    unlinkSync(snapshot.path);
    try { fsyncDirectory(path.dirname(snapshot.path)); }
    catch (durabilityError) {
      rollbackConflict(error, `${label} was removed, but its directory could not be durably synced: ${durabilityError.message}`);
    }
    return true;
  } catch (conflict) {
    rollbackConflict(error, `${label} was replaced; left current file untouched at ${snapshot.path}.`);
    return false;
  }
}

function restoreUpdate(committed, original, error) {
  try {
    assertSnapshotCurrent(committed);
    replaceSnapshot(committed, original.content, { repoRoot: path.dirname(original.path), locked: true });
    return true;
  } catch (conflict) {
    let artifact = 'could not write recovery artifact';
    try { artifact = recoveryArtifact(original.path, original.content, original.identity.mode, 'original'); } catch { /* report fallback text */ }
    rollbackConflict(error, `${original.path} changed after commit; left it untouched. Original content: ${artifact}.`);
    return false;
  }
}

function reserveExclusive(filePath, mode, content, testHooks = {}) {
  let fd;
  let openedIdentity;
  let reservation;
  try {
    fd = openSync(filePath, 'wx', mode);
    const opened = fstatSync(fd, { bigint: true });
    openedIdentity = { dev: opened.dev, ino: opened.ino };
    const reservationContent = content ?? JSON.stringify({ runlistReservation: true, pid: process.pid, createdAt: new Date().toISOString() }) + '\n';
    writeFileSync(fd, reservationContent, 'utf8');
    testHooks.afterReserveWrite?.(filePath);
    testHooks.beforeReserveFsync?.(filePath);
    fsyncSync(fd);
    const finalStat = fstatSync(fd, { bigint: true });
    reservation = {
      path: path.resolve(filePath),
      content: reservationContent,
      hash: contentHash(reservationContent),
      identity: statIdentity(finalStat),
    };
    closeSync(fd);
    fd = undefined;
    return reservation;
  } catch (err) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
    if (openedIdentity) {
      try {
        const current = lstatSync(filePath, { bigint: true });
        if (current.dev === openedIdentity.dev && current.ino === openedIdentity.ino) unlinkSync(filePath);
      } catch { /* missing or replaced by another actor */ }
    }
    throw err;
  }
}

export function replaceSnapshot(snapshot, newContent, options = {}) {
  const { repoRoot, locked = false } = options;
  const commit = () => {
    const prepared = writeCompleteTemp(snapshot.path, newContent, snapshot.identity.mode);
    let committed;
    try {
      options.testHooks?.beforeReplacePublish?.({ snapshot, tempPath: prepared.path });
      assertSnapshotCurrent(snapshot);
      commitRename(prepared.path, snapshot.path, options.testHooks);
      committed = committedGeneration(prepared, snapshot.path);
      options.testHooks?.afterPublicationBeforePathOpen?.('replace', snapshot.path);
      try { fsyncDirectory(path.dirname(snapshot.path), options, 'replace-publish'); }
      catch (err) { err.committedSnapshot = committed; throw err; }
      return committed;
    } catch (err) {
      try { unlinkSync(prepared.path); } catch { /* already renamed or best effort */ }
      if (committed && !err.committedSnapshot) err.committedSnapshot = committed;
      throw err;
    }
  };
  return locked ? commit() : withPathLocks([snapshot.path], { repoRoot, ...options }, commit);
}

// `locked` means the caller already holds filePath's lock, taken in one sorted
// withPathLocks set with the other paths its decision depends on.
export function mutateFile(filePath, options, render) {
  const mutate = () => {
    options.testHooks?.beforeMutationSnapshot?.(filePath);
    const snapshot = snapshotFile(filePath);
    const rendered = render(snapshot.content, snapshot);
    if (rendered === snapshot.content) return { changed: false, snapshot };
    try {
      const committed = replaceSnapshot(snapshot, rendered, { ...options, locked: true });
      return { changed: true, snapshot, committed };
    } catch (err) {
      if (err.committedSnapshot) restoreUpdate(err.committedSnapshot, snapshot, err);
      throw err;
    }
  };
  return options.locked ? mutate() : withPathLocks([filePath], options, mutate);
}

export function createFileExclusive(filePath, content, options) {
  const { repoRoot, mode = 0o666 & ~process.umask(), locked = false, reservation: reservationContent } = options;
  const create = () => {
    if (existsSync(filePath)) throw new MutationConflictError(`Destination already exists: ${path.resolve(filePath)}`);
    const prepared = writeCompleteTemp(filePath, content, mode);
    let tempPublished = false;
    let committed;
    try {
      try {
        if (options.testHooks?.forceLinkUnsupported) {
          const error = new Error('injected unsupported hard link');
          error.code = 'ENOTSUP';
          throw error;
        }
        linkSync(prepared.path, filePath);
        committed = committedGeneration(prepared, filePath);
        options.testHooks?.afterPublicationBeforePathOpen?.('create-hardlink', filePath);
      } catch (err) {
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'EMLINK'].includes(err?.code)) throw err;
        // A file that is read as code (a config every command imports) must
        // never be seen holding reservation data, not even after a crash
        // between the reservation and the rename, so such a caller refuses
        // instead of falling back.
        if (options.requireAtomicPublish) {
          const refusal = new Error(`This filesystem cannot create ${path.resolve(filePath)} atomically (hard links unsupported: ${err.code}).`);
          refusal.code = 'ERUNLIST_ATOMIC_PUBLISH_UNSUPPORTED';
          refusal.cause = err;
          throw refusal;
        }
        // Portable fallback: reserve with O_EXCL, then replace only our own
        // reservation. This may expose the reservation briefly, but can never
        // overwrite a competing creator's file.
        let fallbackReserved = false;
        let reservation;
        try {
          reservation = reserveExclusive(filePath, mode, reservationContent, options.testHooks);
          fallbackReserved = true;
          options.testHooks?.afterReservationAcquired?.(filePath);
          options.testHooks?.afterCreateReservation?.(filePath);
          assertSnapshotCurrent(reservation);
          commitRename(prepared.path, filePath, options.testHooks);
          tempPublished = true;
          committed = committedGeneration(prepared, filePath);
          options.testHooks?.afterPublicationBeforePathOpen?.('create-rename', filePath);
        } catch (fallbackError) {
          if (fallbackReserved) {
            try { assertSnapshotCurrent(reservation); unlinkSync(filePath); } catch { /* replaced by another actor */ }
          }
          throw fallbackError;
        }
      }
      if (!tempPublished) unlinkSync(prepared.path);
      try { fsyncDirectory(path.dirname(filePath), options, 'creation-publish'); }
      catch (err) { err.committedSnapshot = committed; throw err; }
      return committed;
    } catch (err) {
      try { unlinkSync(prepared.path); } catch { /* best effort */ }
      if (committed) removeCommitted(committed, err, 'created file after durability failure');
      if (err?.code === 'EEXIST') throw new MutationConflictError(`Destination already exists: ${path.resolve(filePath)}`);
      throw err;
    }
  };
  return locked ? create() : withPathLocks([filePath], options, create);
}

/**
 * Moves a document and writes its companions as one transaction.
 *
 * `options.verifyPlan` runs under the locks, before the source is read and
 * before anything is written. What it throws leaves nothing to take back.
 */
export function moveFileAtomic(sourcePath, targetPath, render, options) {
  const { repoRoot, updates = [], creations = [], deletions = [], guards = [] } = options;
  for (const item of updates.filter(item => item.label === 'handoff')) {
    validateParticipantPath({ path: path.resolve(item.path), policy: 'generated', label: 'handoff' }, repoRoot, options, 'handoff update');
  }
  recoverAbandonedTransactions(repoRoot, options);
  const companions = [...updates, ...creations, ...deletions, ...guards].map(item => item.path);
  const directories = missingDirectories([targetPath, ...creations.map(item => item.path)]);
  const staged = Boolean(options.gitMove && options.gitIndex);
  return withSettledLocks([sourcePath, targetPath, ...companions, ...directories], options,
    () => moveLocked(sourcePath, targetPath, render, options, staged), { move: true, gitIndex: staged });
}

function moveLocked(sourcePath, targetPath, render, options, staged) {
  const { repoRoot, finalize, rollbackFinalize, testHooks, updates = [], creations = [], deletions = [], guards = [] } = options;
  testHooks?.afterTransactionPhase?.('lock', { sourcePath, targetPath });
  testHooks?.beforeMoveSnapshot?.({ sourcePath, targetPath });
  options.verifyPlan?.();
  const source = snapshotFile(sourcePath);
  if (options.expectedSourceContent !== undefined && source.content !== options.expectedSourceContent) {
    throw new MutationConflictError(`Source changed while the move transaction was being planned: ${source.path}`);
  }
  const targetDir = path.dirname(targetPath);
  const newContent = typeof render === 'function' ? render(source.content, source) : render;
  const preparedUpdates = updates.map(item => {
    const snapshot = snapshotFile(item.path);
    if (item.expectedContent !== undefined && snapshot.content !== item.expectedContent) {
      throw new MutationConflictError(item.conflict ?? `File changed while the move mutation set was being prepared: ${snapshot.path}`);
    }
    return { ...item, snapshot, content: item.render ? item.render(snapshot.content, snapshot) : item.content };
  }).filter(item => item.content !== item.snapshot.content);
  const preparedDeletions = deletions.map(item => {
    const snapshot = snapshotFile(item.path);
    if (item.expectedContent !== undefined && snapshot.content !== item.expectedContent) {
      throw new MutationConflictError(item.conflict ?? `File changed while the move deletion set was being prepared: ${snapshot.path}`);
    }
    return { ...item, snapshot };
  });
  // Read-only participants (see `mutateFileSet`). Checked before the
  // transaction manifest exists, so a guard conflict can never leave a
  // transaction to recover from.
  for (const guard of guards) {
    if (guard.absent) {
      if (existsSync(guard.path)) throw new MutationConflictError(guard.conflict ?? `File appeared while the move mutation set was being prepared: ${path.resolve(guard.path)}`);
      continue;
    }
    const snapshot = snapshotFile(guard.path);
    if (guard.expectedContent !== undefined && snapshot.content !== guard.expectedContent) {
      throw new MutationConflictError(guard.conflict ?? `File changed while the move mutation set was being prepared: ${snapshot.path}`);
    }
  }
  for (const item of creations) {
    if (existsSync(item.path)) throw new MutationConflictError(`Destination already exists: ${path.resolve(item.path)}`);
  }
  if (existsSync(targetPath)) throw new MutationConflictError(`Destination already exists: ${path.resolve(targetPath)}`);
  const transactionId = `${process.pid}-${Date.now()}-${tempSequence++}`;
  const transaction = beginMoveManifest({
    repoRoot,
    transactionId,
    operation: options.operation,
    sessionId: options.sessionId,
    source,
    targetPath,
    targetContent: newContent,
    updates: preparedUpdates,
    creations,
    deletions: preparedDeletions,
    // As it is now that no other move can change it. The caller looked before
    // it planned, and a copy that is out of date has to be written twice.
    gitIndex: staged ? captureGitIndexGeneration(repoRoot) : options.gitIndex,
    tracked: Boolean(options.gitMove || finalize),
  }, options);
  const { backup, stagedPath } = transaction;
  let reserved = false;
  let reservation;
  let moved = false;
  let published = false;
  let publishedSnapshot;
  let backupSnapshot;
  const committedUpdates = [];
  const committedCreations = [];
  const committedDeletions = [];
  let targetTaken = false;
  let finalizeAttempted = false;
  let pastRecoveryBoundary = false;
  try {
    testHooks?.afterTransactionPhase?.('manifest', { manifestPath: transaction.manifestPath, manifest: transaction.manifest });
    stageMoveManifest(transaction, newContent, source.identity.mode, options);
    const prepared = snapshotFile(stagedPath);
    for (const item of creations) ensureTransactionDirectory(path.dirname(item.path), transaction, options, item.path);
    // A peer that takes its own move back may remove the folder it made and
    // this one found, until there is a file of ours in it.
    for (let attempt = 1; !reservation; attempt++) {
      ensureTransactionDirectory(targetDir, transaction, options, targetPath);
      try { reservation = reserveExclusive(targetPath, source.identity.mode, transaction.reservation, testHooks); }
      catch (err) {
        if (err?.code === 'EEXIST') {
          targetTaken = true;
          throw new MutationConflictError(`Destination already exists: ${path.resolve(targetPath)}`);
        }
        if (err?.code !== 'ENOENT' || attempt >= 3) throw err;
      }
    }
    reserved = true;
    setMoveManifestPhase(transaction, 'reservation', options);
    testHooks?.afterReservationAcquired?.(targetPath);
    fsyncDirectory(targetDir);

    testHooks?.afterMoveReservation?.({ source, sourcePath, targetPath });
    assertSnapshotCurrent(source);
    testHooks?.afterMoveValidation?.({ source, sourcePath, targetPath });
    // Revalidate immediately before the move, after every hook/preparation
    // step that can permit an injected or external source edit.
    assertSnapshotCurrent(source);
    for (const item of preparedUpdates) assertSnapshotCurrent(item.snapshot);
    commitRename(sourcePath, backup, testHooks);
    moved = true;
    backupSnapshot = { ...source, path: backup, identityKind: 'inode-content' };
    fsyncDirectory(path.dirname(sourcePath));
    setMoveManifestPhase(transaction, 'source-move', options);

    testHooks?.afterSourceMove?.({ backup, sourcePath, targetPath });
    assertSnapshotCurrent(reservation);
    commitRename(stagedPath, targetPath, testHooks);
    published = true;
    reserved = false;
    publishedSnapshot = committedGeneration(prepared, targetPath);
    testHooks?.afterPublicationBeforePathOpen?.('move-target', targetPath);
    fsyncDirectory(targetDir, options, 'move-target-publish');
    setMoveManifestPhase(transaction, 'target-publication', options);
    for (const item of preparedUpdates) {
      try {
        const committed = replaceSnapshot(item.snapshot, item.content, { ...options, locked: true });
        committedUpdates.push({ ...item, committed });
      } catch (err) {
        if (err.committedSnapshot) committedUpdates.push({ ...item, committed: err.committedSnapshot });
        throw err;
      }
      setMoveManifestPhase(transaction, companionPhase(item, 'referrer-publication'), options);
    }
    for (const item of creations) {
      const committed = createFileExclusive(item.path, item.content, { ...options, mode: item.mode, locked: true, reservation: transaction.reservation });
      committedCreations.push({ ...item, committed });
      setMoveManifestPhase(transaction, companionPhase(item, 'creation-publication'), options);
    }
    for (const item of preparedDeletions) {
      assertSnapshotCurrent(item.snapshot);
      unlinkSync(item.path);
      fsyncDirectory(path.dirname(item.path), options, 'move-companion-delete');
      committedDeletions.push(item);
      setMoveManifestPhase(transaction, companionPhase(item, 'deletion-publication'), options);
      testHooks?.afterMoveDeletion?.(committedDeletions.length, item.path);
    }
    testHooks?.afterMovePublish?.({ backup, sourcePath, targetPath });

    if (options.gitMove && transaction.manifest.gitIndex.before) {
      finalizeAttempted = true;
      stageTransactionMove(transaction, repoRoot, options);
    } else if (finalize) {
      finalizeAttempted = true;
      finalize({ sourcePath, targetPath, backup });
    }
    setMoveManifestPhase(transaction, 'canonical-commit', options);
    testHooks?.afterMoveFinalize?.({ backup, sourcePath, targetPath });
    unlinkSync(backup);
    moved = false;
    pastRecoveryBoundary = true;
    fsyncDirectory(transaction.directory, options, 'move-backup-delete');
    setMoveManifestPhase(transaction, 'backup-deletion', options);
    if (!cleanupCreatedDirectories(transaction, options)) throw new Error('Could not remove transaction-owned directory markers after commit.');
    transaction.manifest.phase = 'completed';
    transaction.manifest.status = 'complete';
    transaction.manifest.result = 'committed';
    durableJson(transaction.manifestPath, transaction.manifest, options);
    testHooks?.afterTransactionPhase?.('manifest-completion', { manifestPath: transaction.manifestPath, manifest: transaction.manifest });
    testHooks?.afterTransactionPhase?.('final-commit', { manifestPath: transaction.manifestPath, manifest: transaction.manifest });
    setMoveManifestPhase(transaction, 'cleanup', options);
    cleanupTransactionDirectory(transaction.directory, transaction.manifest, options);
    return { source, target: publishedSnapshot, updatedPaths: preparedUpdates.map(item => item.path) };
  } catch (err) {
    if (pastRecoveryBoundary) {
      try {
        transaction.manifest.phase = 'failed-manual';
        transaction.manifest.status = 'failed-manual';
        transaction.manifest.result = 'failed-manual';
        durableJson(transaction.manifestPath, transaction.manifest, options);
      } catch { /* retain existing durable evidence */ }
      err.message += `\n${transactionRepairMessage(transaction.manifestPath, transaction.manifest, 'Move content and Git index are committed, but post-commit durability/cleanup failed; no rollback was attempted.')}`;
      throw err;
    }
    let rollbackFailed = false;
    for (const item of committedDeletions.reverse()) {
      try { createFileExclusive(item.path, item.snapshot.content, { ...options, mode: item.snapshot.identity.mode, locked: true }); }
      catch (rollbackError) { rollbackFailed = true; rollbackConflict(err, `could not restore deleted companion ${item.path}: ${rollbackError.message}`); }
    }
    for (const item of committedCreations.reverse()) if (!removeCommitted(item.committed, err, 'created move companion')) rollbackFailed = true;
    for (const item of committedUpdates.reverse()) if (!restoreUpdate(item.committed, item.snapshot, err)) rollbackFailed = true;
    if (published) {
      if (!removeCommitted(publishedSnapshot, err, 'published move target')) rollbackFailed = true;
      published = false;
    } else if (reserved) {
      try { assertSnapshotCurrent(reservation); unlinkSync(targetPath); }
      catch { rollbackFailed = true; }
      reserved = false;
    }
    if (moved) {
      try {
        assertSnapshotCurrent(backupSnapshot);
        if (existsSync(sourcePath)) {
          rollbackFailed = true;
          rollbackConflict(err, `source was recreated at ${sourcePath}; left recoverable original at ${backup}.`);
        } else {
          renameSync(backup, sourcePath);
          moved = false;
          try { fsyncDirectory(path.dirname(sourcePath), options, 'rollback-source-restore'); }
          catch (durabilityError) {
            rollbackFailed = true;
            rollbackConflict(err, `source was restored but its parent directory could not be durably synced: ${durabilityError.message}`);
          }
        }
      } catch (rollbackError) {
        rollbackFailed = true;
        rollbackConflict(err, `could not restore source; recoverable original remains at ${backup}: ${rollbackError.message}`);
      }
    }
    try { if (finalizeAttempted) {
      if (transaction.manifest.gitIndex.before) {
        if (transaction.manifest.gitIndex.ownedAfter) {
          restoreGitIndexCas(transaction.gitIndexBefore, transaction.manifest.gitIndex.ownedAfter, repoRoot, {
            artifactPath: transaction.gitRestoreArtifact,
            testHooks: recordPreparedIndex(transaction, options, ['afterGitRestoreArtifact', 'afterGitRestorePrepared']),
          });
        } else if (gitIndexProvablyUnpublished(err)) {
          // Staging failed before `.git/index` was replaced, so there is
          // nothing of ours to restore. The index may still differ from our
          // snapshot — that is another process's staging, and preserving it
          // IS the correct outcome. Treating that difference as a failed
          // rollback (as this used to) retained the transaction as
          // failed-manual, which then blocked EVERY later mutation in the
          // repo until `runlist doctor --transactions --apply` cleared it, for
          // a move that had already rolled back completely.
        } else if (!sameGitIndexGeneration(captureGitIndexGeneration(repoRoot), transaction.manifest.gitIndex.before)) {
          throw new Error('Git finalize did not publish its prepared generation, but the real index changed; current staging was preserved.');
        }
      } else if (rollbackFinalize) rollbackFinalize({ sourcePath, targetPath, backup });
    } } catch (rollbackError) {
      rollbackFailed = true;
      rollbackConflict(err, `could not restore Git index: ${rollbackError.message}`);
    }
    try {
      if (transaction.manifest.gitIndex.prepared) {
        const reclaimed = reclaimPreparedGitIndex(transaction.manifest.gitIndex, repoRoot, options);
        if (reclaimed.retainedPaths.length) {
          transaction.manifest.gitIndex.retainedPaths = [...new Set([
            ...transaction.manifest.gitIndex.retainedPaths,
            ...reclaimed.retainedPaths,
          ])];
          rollbackFailed = true;
          rollbackConflict(err, `unverified Git preparation work was preserved for manual recovery: ${reclaimed.retainedPaths.join(', ')}`);
        }
      }
    } catch (cleanupError) {
      rollbackFailed = true;
      rollbackConflict(err, `could not safely clean prepared Git index state: ${cleanupError.message}`);
    }
    try { fsyncDirectory(targetDir); } catch { rollbackFailed = true; }
    try {
      // Another writer's file at the target, where this move put nothing.
      const states = transaction.manifest.participants.map((item, index) => (targetTaken && index === 1 ? 'old' : participantState(item)));
      if (!rollbackFailed && states.every(state => state === 'old') && cleanupCreatedDirectories(transaction, options)) {
        transaction.manifest.phase = 'completed';
        transaction.manifest.status = 'complete';
        transaction.manifest.result = 'rolled-back';
        durableJson(transaction.manifestPath, transaction.manifest, options);
        cleanupTransactionDirectory(transaction.directory, transaction.manifest, options);
      } else {
        err.rollbackFailed = true;
        transaction.manifest.phase = 'failed-manual';
        transaction.manifest.status = 'failed-manual';
        transaction.manifest.result = 'failed-manual';
        durableJson(transaction.manifestPath, transaction.manifest, options);
        err.message += `\n${transactionRepairMessage(transaction.manifestPath, transaction.manifest, 'Rollback was incomplete; durable evidence was retained.')}`;
      }
    } catch (manifestError) {
      err.rollbackFailed = true;
      err.message += `\nCould not finalize transaction recovery record: ${manifestError.message}`;
    }
    throw err;
  }
}

// `guards` are read-only participants: files the mutation's VALIDITY depends on
// but that it never writes. They take part in locking and in the same
// compare-and-swap as `updates`, so a mutation decided from a file it doesn't
// modify cannot land after that file changed underneath it.
//
// Without this, a decision read and the write it justifies are two separate
// steps with nothing holding the gap. A claim that adopts an already-in-session
// plan writes only the ownership record — so a concurrent `set` releasing that
// plan could win the status write while the claim still took ownership, leaving
// a record that owns a plan the file says is `active`. A no-op update on the
// plan file would close the gap too, but it would rewrite bytes and report the
// plan as changed to anything counting touched files. A guard says what is meant.
export function mutateFileSet({ updates = [], creations = [], guards = [] }, options) {
  const paths = [...updates.map(item => item.path), ...creations.map(item => item.path), ...guards.map(item => item.path)];
  return withPathLocks(paths, options, () => {
    // Guards are pure preconditions, so they are checked before anything at all
    // is created — a guard conflict must leave the tree byte-identical, not even
    // an empty directory behind.
    for (const guard of guards) {
      if (guard.absent) {
        if (existsSync(guard.path)) throw new MutationConflictError(`File appeared while the mutation set was being prepared: ${path.resolve(guard.path)}`);
        continue;
      }
      const snapshot = snapshotFile(guard.path);
      if (guard.expectedContent !== undefined && snapshot.content !== guard.expectedContent) {
        throw new MutationConflictError(`File changed while the mutation set was being prepared: ${snapshot.path}`);
      }
    }
    const createdDirectories = [];
    for (const item of creations) {
      const directory = path.dirname(item.path);
      if (!existsSync(directory)) {
        const missing = [];
        let cursor = directory;
        while (!existsSync(cursor)) { missing.unshift(cursor); cursor = path.dirname(cursor); }
        for (const candidate of missing) {
          mkdirSync(candidate);
          fsyncDirectory(path.dirname(candidate), options, 'set-directory-create');
          createdDirectories.push(candidate);
        }
      }
    }
    const preparedUpdates = updates.map(item => {
      const snapshot = snapshotFile(item.path);
      if (item.expectedContent !== undefined && snapshot.content !== item.expectedContent) {
        throw new MutationConflictError(`File changed while the mutation set was being prepared: ${snapshot.path}`);
      }
      return { ...item, snapshot, content: item.render ? item.render(snapshot.content, snapshot) : item.content };
    });
    for (const item of creations) {
      if (existsSync(item.path)) throw new MutationConflictError(`Destination already exists: ${path.resolve(item.path)}`);
    }
    options.testHooks?.afterSetPreflight?.({ updates: preparedUpdates, creations, guards });

    const committedUpdates = [];
    const committedCreations = [];
    try {
      for (const item of preparedUpdates) {
        try {
          const committed = replaceSnapshot(item.snapshot, item.content, { ...options, locked: true });
          committedUpdates.push({ ...item, committed });
        } catch (err) {
          if (err.committedSnapshot) committedUpdates.push({ ...item, committed: err.committedSnapshot });
          throw err;
        }
        options.testHooks?.afterSetCommit?.(committedUpdates.length + committedCreations.length, item.path);
      }
      for (const item of creations) {
        const committed = createFileExclusive(item.path, item.content, { ...options, mode: item.mode, locked: true });
        committedCreations.push({ ...item, committed });
        options.testHooks?.afterSetCommit?.(committedUpdates.length + committedCreations.length, item.path);
      }
      return { updates: preparedUpdates, creations };
    } catch (err) {
      for (const item of committedCreations.reverse()) {
        removeCommitted(item.committed, err, 'created file');
      }
      for (const item of committedUpdates.reverse()) {
        restoreUpdate(item.committed, item.snapshot, err);
      }
      for (const directory of createdDirectories.reverse()) {
        try {
          if (readdirSync(directory).length === 0) {
            rmdirSync(directory);
            fsyncDirectory(path.dirname(directory), options, 'set-directory-rollback');
          }
        } catch (rollbackError) { rollbackConflict(err, `could not remove newly created directory ${directory}: ${rollbackError.message}`); }
      }
      throw err;
    }
  });
}
