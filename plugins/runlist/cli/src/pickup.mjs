import { mkdirStateSync as mkdirSync } from './state-directory.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { authorizeManagedSource, authorizeRepoGeneratedPath } from './managed-path.mjs';
import os from 'node:os';
import { currentProcessOwner, mutateFileSet, processOwnerLiveness, processStartIdentity, replaceSnapshot, snapshotFile, withPathLocks } from './atomic-mutation.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { asString, hostSessionId, relTime } from './util.mjs';
import { readEnv, stateDir } from './naming.mjs';

export const OWNERSHIP_SCHEMA = 2;
export const HOOK_DELIVERY_LEASE_MS = 30_000;

export function authoritativeSessionId(env = process.env) {
  const id = hostSessionId(env);
  if (id) return id;
  // Name the host when we can recognize it. The generic "set RUNLIST_SESSION_ID"
  // is the fallback of last resort, and a poor one to reach for first: exported
  // from a shell profile it gives every session in that shell ONE id, which is
  // the collision the ownership record exists to prevent.
  const host = env.OPENCODE || env.OPENCODE_PID ? 'opencode' : null;
  throw new Error(host
    ? `No authoritative session identity. Run \`runlist install ${host}\` to give each ${host} session its own, or set RUNLIST_SESSION_ID for this shell.`
    : 'No authoritative session identity. Set RUNLIST_SESSION_ID for this shell or host session, or see `runlist install` for supported hosts.');
}

export function availableSessionId(env = process.env) {
  try { return authoritativeSessionId(env); } catch { return null; }
}

// The process that OWNS the session, not the one taking the claim. `runlist` exits
// within the second, so its own pid is always dead a moment later and can say
// nothing about whether the session still exists; the agent harness that spawned
// it is what outlives the command. Recording that process is what lets a claim
// answer "is its owner still there?" with the liveness check runlist already has,
// instead of an age threshold that cannot tell a three-day-dead session from a
// long-running one. Absent (a plain terminal, an unknown harness) is not an
// error — it yields null, which reads as 'unverifiable' and never auto-reclaims.
// `OPENCODE_PID` is the OpenCode server process, which is exactly that harness:
// it hosts the session and outlives every tool shell it spawns.
export function sessionProcessOwner(env = process.env) {
  const raw = (readEnv('SESSION_PID', env) ?? env.CLAUDE_PID ?? env.OPENCODE_PID)?.trim();
  const pid = Number(raw);
  if (!raw || !Number.isInteger(pid) || pid <= 0) return null;
  return {
    pid,
    hostname: os.hostname(),
    processStartIdentity: processStartIdentity(pid),
  };
}

// Only a claim that names a process we can probe, on this host, can be judged.
// Everything else — a record written before sessionOwner existed, a claim from a
// plain terminal, another machine's claim on a shared filesystem — is
// 'unverifiable' and is treated as live, so a takeover stays an explicit --force.
export function ownershipLiveness(ownership, env = process.env) {
  if (!ownership || ownership.corrupt) return 'unverifiable';
  if (!ownership.sessionOwner) return codexConversation(ownership.sessionId, env)?.archived ? 'dead' : 'unverifiable';
  return processOwnerLiveness(ownership.sessionOwner);
}

// A Codex claim records no owning process: one app-server hosts many
// conversations and is restarted under them, so its pid says nothing about any
// one of them. What Codex does leave on disk is the conversation's rollout,
// named by the thread id the claim already carries as its session id. Archiving
// a conversation moves that file to `archived_sessions/`, which is the only
// thing Codex records about a conversation being over (verified on codex-cli
// 0.170.0: 163 archived rows in its state store, 163 files there). An idle
// conversation is not over, so its last write is reported and never judged.
const CODEX_THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function codexConversation(sessionId, env = process.env) {
  if (typeof sessionId !== 'string' || !CODEX_THREAD.test(sessionId)) return null;
  const home = env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const suffix = `-${sessionId}.jsonl`;
  const find = (dir) => {
    try { return readdirSync(dir).filter(name => name.startsWith('rollout-') && name.endsWith(suffix)).map(name => path.join(dir, name))[0] ?? null; }
    catch { return null; }
  };
  const lastWrite = (file) => { try { return statSync(file).mtimeMs; } catch { return null; } };
  const archived = find(path.join(home, 'archived_sessions'));
  if (archived) return { archived: true, lastWriteMs: lastWrite(archived) };
  // A UUIDv7 opens with its creation time in milliseconds; rollouts are filed
  // by local date, so the day before and after are read too.
  const created = Number.parseInt(sessionId.replace(/-/g, '').slice(0, 12), 16);
  for (const offset of [0, -1, 1]) {
    const day = new Date(created + offset * 86_400_000);
    const dir = path.join(home, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    const live = find(dir);
    if (live) return { archived: false, lastWriteMs: lastWrite(live) };
  }
  return null;
}

function sameIdentity(left, right, fs = { statSync }) {
  try {
    const a = fs.statSync(left, { bigint: true });
    const b = fs.statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}

// realpath may preserve caller-provided case on case-insensitive filesystems.
// Recover the directory entry spelling at every level. The resulting identity
// survives atomic replacement because it is path-based, not keyed by inode.
// Ownership checks spell every plan's ancestors, so each directory's listing
// is kept while the directory's own times are unchanged. Two changes can share
// one time where the clock is coarse (Windows), so a name the kept listing
// lacks is looked for in a fresh one before it counts as missing.
const directoryListings = new Map();

function listDirectory(dir, { fresh = false } = {}) {
  let stamp;
  try {
    const s = statSync(dir, { bigint: true });
    stamp = `${s.mtimeNs}:${s.ctimeNs}:${s.ino}`;
  } catch { return readdirSync(dir); }
  const cached = directoryListings.get(dir);
  if (!fresh && cached?.stamp === stamp) return cached.entries;
  const entries = readdirSync(dir);
  directoryListings.set(dir, { stamp, entries });
  return entries;
}

const defaultSpellingFs = { readdirSync: dir => listDirectory(dir), relist: dir => listDirectory(dir, { fresh: true }), statSync };

export function canonicalizePathEntrySpelling(input, fs = defaultSpellingFs) {
  const absolute = path.resolve(input);
  const parsed = path.parse(absolute);
  const segments = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  for (const segment of segments) {
    const requested = path.join(current, segment);
    let entries;
    try { entries = fs.readdirSync(current); } catch { return absolute; }
    const match = names => names.find(entry => entry === segment)
      ?? names.find(entry => sameIdentity(path.join(current, entry), requested, fs));
    let actual = match(entries);
    if (!actual && fs.relist) {
      try { actual = match(fs.relist(current)); } catch { return absolute; }
    }
    if (!actual) return absolute;
    current = path.join(current, actual);
  }
  return current;
}

export function classifyPlanPickup(facts) {
  const {
    type, status, validStatuses, startableStatuses, terminalStatuses,
    archiveStatuses, physicallyArchived, ownership, sessionId, malformed,
    // Defaulted rather than required: a caller with no view of the owning
    // process (and every existing test) gets the conservative answer, which is
    // that the owner might still be there.
    ownerLiveness = 'unverifiable',
  } = facts;
  if (malformed) return { kind: 'malformed', pickupable: false };
  if (type !== 'plan') return { kind: 'wrong-type', pickupable: false };
  if (!status || !validStatuses?.has(status)) return { kind: 'unconfigured-status', pickupable: false };
  if (physicallyArchived) return { kind: 'physical-archive', pickupable: false };
  if (archiveStatuses?.has(status) || terminalStatuses?.has(status)) return { kind: 'terminal', pickupable: false };
  if (ownership?.corrupt) return { kind: 'ownership-corrupt', pickupable: false };
  if (ownership?.state === 'owned' && ownership.sessionId !== sessionId && ownerLiveness !== 'dead') {
    return { kind: 'busy', pickupable: false, owner: ownership.sessionId };
  }
  if (status === 'in-session') {
    // `resume` means picking my own claim back up. A record left by a session
    // whose process is gone reached here because it is no longer busy, and
    // taking that over is an adopt — the same disposition as a plan sitting
    // `in-session` with no record at all.
    if (ownership?.state === 'owned' && ownership.sessionId === sessionId) return { kind: 'resume', pickupable: true };
    return { kind: 'adopt', pickupable: true };
  }
  if (startableStatuses?.has(status)) return { kind: 'start', pickupable: true };
  return { kind: 'parked', pickupable: false };
}

function ownershipRoot(config) {
  return path.join(stateDir(config.repoRoot), 'ownership');
}

export function canonicalPlanIdentity(filePath, config) {
  const authorized = authorizeManagedSource(filePath, config, { kind: 'Ownership plan source' });
  const resolved = process.platform === 'win32'
    ? path.join(realpathSync(path.dirname(authorized.path)), path.basename(authorized.path))
    : canonicalizePathEntrySpelling(realpathSync(authorized.path));
  const canonicalPath = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  let repoPath = path.relative(config.repoRoot, authorized.path);
  if (process.platform === 'win32') repoPath = repoPath.toLowerCase();
  else {
    const displayRoot = canonicalizePathEntrySpelling(authorized.root.lexicalPath);
    const managedDisplayPath = canonicalizePathEntrySpelling(authorized.path);
    repoPath = path.relative(config.repoRoot, path.join(authorized.root.lexicalPath, path.relative(displayRoot, managedDisplayPath)));
  }
  return {
    canonicalPath,
    key: createHash('sha256').update(canonicalPath).digest('hex'),
    repoPath: repoPath.split(path.sep).join('/'),
    managedPath: authorized.path,
  };
}

export function plannedPlanIdentity(filePath, config) {
  const absolute = path.resolve(filePath);
  let parent = path.dirname(absolute);
  const suffix = [path.basename(absolute)];
  while (!existsSync(parent)) {
    suffix.unshift(path.basename(parent));
    parent = path.dirname(parent);
  }
  const resolved = canonicalizePathEntrySpelling(path.join(realpathSync(parent), ...suffix));
  const canonicalPath = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return {
    canonicalPath,
    key: createHash('sha256').update(canonicalPath).digest('hex'),
    repoPath: (process.platform === 'win32'
      ? path.relative(config.repoRoot, absolute).toLowerCase()
      : path.relative(config.repoRoot, absolute))
      .split(path.sep).join('/'),
    managedPath: absolute,
  };
}

function recordPathForIdentity(identity, config) {
  return authorizeRepoGeneratedPath(path.join(ownershipRoot(config), `${identity.key}.json`), config, {
    kind: 'Plan ownership record',
  }).path;
}

export function ownershipPathFor(repoPath, config) {
  return recordPathForIdentity(canonicalPlanIdentity(path.resolve(config.repoRoot, repoPath), config), config);
}

function parseOwnership(raw, recordPath) {
  try {
    const value = JSON.parse(raw);
    if (value?.schema !== OWNERSHIP_SCHEMA
      || !['owned', 'released'].includes(value.state)
      || typeof value.plan !== 'string'
      || typeof value.canonicalPath !== 'string'
      || typeof value.identityKey !== 'string'
      || typeof value.sessionId !== 'string') throw new Error('invalid shape');
    return { ...value, recordPath, raw, corrupt: false };
  } catch {
    return { corrupt: true, recordPath, raw, reason: 'invalid ownership JSON or schema' };
  }
}

// The bar for reclaiming another session's plan without being asked to, and it is
// deliberately the same bar `assertHookDeliveryReclaimable` already sets for a
// forced hook-delivery takeover: *demonstrably* dead. `processOwnerLiveness`
// answers 'dead' only for a probe that came back ESRCH on this host, or a pid
// whose process start-identity no longer matches the one recorded — so a reused
// pid reads live, another machine's claim reads unverifiable, and a record
// written before `sessionOwner` existed reads unverifiable. Every one of those
// keeps the refusal and leaves the takeover to an explicit --force. Only a
// process we watched go away is treated as gone.
function abandonedByDeadSession(ownership) {
  return ownershipLiveness(ownership) === 'dead';
}

const BUSY_TAKEOVER_RECOVERY = 're-run this command with --force to take the plan over.';

// A busy refusal almost always fires on the command that would have *cleared*
// the wedge — `baton`, `set`, `archive` — so the message has to carry the two
// things that decide what to do next: how long the owner has held the claim, and
// the verb that takes it back. Nothing expires a session claim, so an owner
// three days gone looks exactly like one mid-edit; a survey of real sessions
// found 16 of these against 7 plans, every owner long dead, and not one of them
// recovered. What agents did instead was re-run the same command with the plan
// addressed differently (path, then slug) — reading a bare "busy in another
// session (<uuid>)" as "you named the plan wrong". The age is the judgement
// input and the recovery line is the way out; neither was there to read.
function planBusyError(repoPath, ownership, recovery = BUSY_TAKEOVER_RECOVERY) {
  const since = ownership.updatedAt ?? ownership.claimedAt ?? null;
  const age = since ? relTime(since) : null;
  const held = age && age !== '?' ? ` since ${since} (${age})` : '';
  return new Error(`Plan is busy in another session: ${repoPath}\n`
    + `  held by session ${ownership.sessionId}${held}\n`
    + `  If that session is gone, ${recovery}`);
}

function validateBinding(record, identity, config) {
  if (record.corrupt) return record;
  const expectedPath = recordPathForIdentity(identity, config);
  if (record.recordPath !== expectedPath
    || record.identityKey !== identity.key
    || record.canonicalPath !== identity.canonicalPath
    || record.plan !== identity.repoPath) {
    return { ...record, corrupt: true, reason: 'ownership record identity/path binding mismatch' };
  }
  return record;
}

// Working out a plan's canonical identity lists every directory on its path,
// three times over, and listing plans asks it of every plan in the repo. A
// record can only belong to a plan whose file name it carries, so the names in
// the ownership folder rule most plans out first. The summary is rebuilt
// whenever the folder changes, and any record it cannot read turns the check
// off, so the full identity check still decides every case it could get wrong.
let ownershipNamesCache = null;

function ownershipNames(config) {
  const dir = ownershipRoot(config);
  let stamp;
  try { stamp = `${dir}\0${statSync(dir, { bigint: true }).mtimeNs}`; }
  catch { return new Set(); }
  if (ownershipNamesCache?.stamp === stamp) return ownershipNamesCache.names;
  let names = new Set();
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue;
      const record = parseOwnership(readFileSync(path.join(dir, entry), 'utf8'), entry);
      if (record.corrupt) { names = null; break; }
      names.add(path.basename(record.canonicalPath).toLowerCase());
      names.add(path.basename(record.plan).toLowerCase());
    }
  } catch { names = null; }
  ownershipNamesCache = { stamp, names };
  return names;
}

function mayHaveOwnershipRecord(absolutePath, config) {
  const names = ownershipNames(config);
  if (names === null || names.has(path.basename(absolutePath).toLowerCase())) return true;
  try {
    if (lstatSync(absolutePath).isSymbolicLink()) return true;
    // A record whose fields were rewritten still sits at its identity's file
    // name, and has to be found to be reported corrupt.
    const guess = createHash('sha256').update(realpathSync(absolutePath)).digest('hex');
    return existsSync(path.join(ownershipRoot(config), `${guess}.json`));
  } catch { return true; }
}

export function readPlanOwnership(repoPath, config) {
  if (!mayHaveOwnershipRecord(path.resolve(config.repoRoot, repoPath), config)) return null;
  let identity;
  try { identity = canonicalPlanIdentity(path.resolve(config.repoRoot, repoPath), config); }
  catch { return null; }
  const recordPath = recordPathForIdentity(identity, config);
  if (!existsSync(recordPath)) return null;
  try { return validateBinding(parseOwnership(readFileSync(recordPath, 'utf8'), recordPath), identity, config); }
  catch { return { corrupt: true, recordPath, raw: null, reason: 'unreadable ownership record' }; }
}

export function prepareOwnershipMigration(oldRepoPath, newPath, config, { sessionId = authoritativeSessionId(), now = new Date().toISOString() } = {}) {
  const ownership = readPlanOwnership(oldRepoPath, config);
  if (!ownership) return null;
  if (ownership.corrupt) throw new Error(`Ownership record is corrupt for ${oldRepoPath}: ${ownership.reason}; repair or release it before rename.`);
  if (ownership.state === 'owned' && ownership.sessionId !== sessionId && !abandonedByDeadSession(ownership)) {
    // `rename` has no --force of its own: a rename carries the claim across to
    // the new path rather than ending it, so the takeover has to happen first.
    throw planBusyError(oldRepoPath, ownership,
      `release it first with \`runlist set <status> ${oldRepoPath} --force\`, then rename.`);
  }
  const identity = plannedPlanIdentity(newPath, config);
  const recordPath = recordPathForIdentity(identity, config);
  const content = recordContent({
    identity,
    sessionId: ownership.sessionId,
    // A rename moves the claim, it does not re-take it: the same session still
    // owns the plan, so its owning process carries across untouched.
    sessionOwner: ownership.sessionOwner,
    state: ownership.state,
    now,
    claimedAt: ownership.claimedAt,
    operation: ownership.operation,
  });
  return {
    oldRecordPath: ownership.recordPath,
    oldContent: ownership.raw,
    newRecordPath: recordPath,
    newContent: content,
  };
}

export function listOwnedPlans(config, sessionId = authoritativeSessionId()) {
  const root = ownershipRoot(config);
  const found = [];
  const diagnostics = [];
  if (!existsSync(root)) return Object.assign(found, { diagnostics });
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const recordPath = path.join(root, entry.name);
    let record;
    try { record = parseOwnership(readFileSync(recordPath, 'utf8'), recordPath); }
    catch { record = { corrupt: true, recordPath, reason: 'unreadable ownership record' }; }
    if (record.corrupt) { diagnostics.push(`${entry.name}: ${record.reason}`); continue; }
    if (record.state !== 'owned' || record.sessionId !== sessionId) continue;
    let identity;
    try { identity = canonicalPlanIdentity(path.resolve(config.repoRoot, record.plan), config); }
    catch { diagnostics.push(`${record.plan}: owned record points to a missing or unmanaged plan`); continue; }
    record = validateBinding(record, identity, config);
    if (record.corrupt) { diagnostics.push(`${record.plan}: ${record.reason}`); continue; }
    let planFm;
    try { planFm = parseSimpleFrontmatter(extractFrontmatter(readFileSync(identity.managedPath, 'utf8')).frontmatter); }
    catch { diagnostics.push(`${record.plan}: owned plan cannot be read`); continue; }
    if (asString(planFm.type) !== 'plan' || asString(planFm.status) !== 'in-session') {
      diagnostics.push(`${record.plan}: owned record is stale because the plan is not in-session`);
      continue;
    }
    found.push(record);
  }
  found.sort((a, b) => a.plan.localeCompare(b.plan));
  return Object.assign(found, { diagnostics });
}

// `sessionOwner` is deliberately additive rather than a schema bump: parseOwnership
// accepts exactly OWNERSHIP_SCHEMA, so raising it would turn every record already
// on disk corrupt — which is a worse wedge than the one this fixes. An old record
// simply has no sessionOwner and stays 'unverifiable' for its whole life; an older
// runlist reading a new record ignores a field it does not validate.
function recordContent({ identity, sessionId, state, now, claimedAt, operation, sessionOwner }) {
  return JSON.stringify({
    schema: OWNERSHIP_SCHEMA,
    state,
    plan: identity.repoPath,
    canonicalPath: identity.canonicalPath,
    identityKey: identity.key,
    sessionId,
    sessionOwner: sessionOwner ?? null,
    claimedAt: claimedAt ?? now,
    updatedAt: now,
    operation: operation ?? null,
  }, null, 2) + '\n';
}

export function preparePlanClaim({ filePath, sourceContent, renderedContent, ownership, sessionId, now, config, operationId = randomUUID() }) {
  const identity = canonicalPlanIdentity(filePath, config);
  const recordPath = recordPathForIdentity(identity, config);
  const operation = {
    id: operationId,
    kind: 'claim',
    oldStatus: (() => {
      const match = sourceContent.match(/^status:\s*(.+)$/m);
      return match?.[1]?.trim() ?? null;
    })(),
    index: config.indexPath ? 'pending' : 'skipped',
    hook: 'pending',
  };
  const content = recordContent({ identity, sessionId, state: 'owned', now,
    sessionOwner: sessionProcessOwner(), operation,
    claimedAt: ownership && !ownership.corrupt ? ownership.claimedAt : null });
  const updates = [];
  const guards = [];
  if (renderedContent !== null && renderedContent !== sourceContent) {
    updates.push({ path: filePath, expectedContent: sourceContent, content: renderedContent });
  } else {
    // An `adopt` claim writes only the ownership record — the plan is already
    // `in-session`, so there is nothing to render. The DECISION still rests on
    // the plan's status, which was read before this mutation was prepared, so
    // the plan file joins as a read-only guard. Without it, a concurrent
    // `set active` could win the status write while this claim takes ownership,
    // leaving a record that owns a plan the file calls `active`.
    guards.push({ path: filePath, expectedContent: sourceContent });
  }
  const creations = [];
  if (ownership) updates.push({ path: recordPath, expectedContent: ownership.raw, content });
  else creations.push({ path: recordPath, content });
  return { identity, recordPath, updates, creations, guards, operationId };
}

export function commitPlanClaim(args) {
  const prepared = preparePlanClaim(args);
  mkdirSync(path.dirname(prepared.recordPath), { recursive: true });
  mutateFileSet({ updates: prepared.updates, creations: prepared.creations, guards: prepared.guards }, {
    repoRoot: args.config.repoRoot,
    testHooks: args.testHooks,
  });
  return prepared;
}

export function prepareOwnershipRelease(repoPath, config, { sessionId = authoritativeSessionId(), force = false, now = new Date().toISOString() } = {}) {
  const identity = canonicalPlanIdentity(path.resolve(config.repoRoot, repoPath), config);
  const ownership = readPlanOwnership(repoPath, config);
  if (!ownership) return null;
  if (ownership.corrupt && !force) throw new Error(`Ownership record is corrupt for ${repoPath}: ${ownership.reason}; use an explicit path with --force to recover.`);
  if (!ownership.corrupt && ownership.state === 'owned' && ownership.sessionId !== sessionId
    && !force && !abandonedByDeadSession(ownership)) {
    throw planBusyError(repoPath, ownership);
  }
  if (!ownership.corrupt && ownership.state === 'released') return null;
  return {
    path: ownership.recordPath,
    expectedContent: ownership.raw,
    content: recordContent({ identity, sessionId, state: 'released', now,
      claimedAt: ownership.corrupt ? null : ownership.claimedAt, operation: null }),
  };
}

export function assertPlanMutationAuthorized(repoPath, config, { sessionId = authoritativeSessionId(), force = false } = {}) {
  const ownership = readPlanOwnership(repoPath, config);
  if (ownership?.corrupt && !force) {
    throw new Error(`Ownership record is corrupt for ${repoPath}: ${ownership.reason}; use an explicit path with --force to recover.`);
  }
  if (ownership?.state === 'owned' && ownership.sessionId !== sessionId
    && !force && !abandonedByDeadSession(ownership)) {
    throw planBusyError(repoPath, ownership);
  }
  return ownership;
}

// Every owned claim in the repo, whoever holds it — the survey `listOwnedPlans`
// deliberately cannot do, since that one answers "what does THIS session own?".
// Unlike that function this keeps records whose plan has drifted or vanished:
// a claim pinning a plan nobody can read is exactly the kind that wedges a repo
// and so is exactly the kind worth showing.
export function surveyOwnershipClaims(config, now = Date.now()) {
  const root = ownershipRoot(config);
  if (!existsSync(root)) return [];
  const claims = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const recordPath = path.join(root, entry.name);
    let record;
    try { record = parseOwnership(readFileSync(recordPath, 'utf8'), recordPath); }
    catch { record = { corrupt: true, recordPath, reason: 'unreadable ownership record' }; }
    if (record.corrupt) {
      claims.push({ recordPath, plan: null, corrupt: true, reason: record.reason, liveness: 'unverifiable', ageMs: null });
      continue;
    }
    if (record.state !== 'owned') continue;
    const since = record.updatedAt ?? record.claimedAt ?? null;
    const parsed = since ? Date.parse(since) : NaN;
    claims.push({
      recordPath,
      plan: record.plan,
      sessionId: record.sessionId,
      corrupt: false,
      since,
      ageMs: Number.isFinite(parsed) ? Math.max(0, now - parsed) : null,
      liveness: ownershipLiveness(record),
      codexLastWriteMs: record.sessionOwner ? null : codexConversation(record.sessionId)?.lastWriteMs ?? null,
    });
  }
  claims.sort((a, b) => (b.ageMs ?? 0) - (a.ageMs ?? 0));
  return claims;
}

// A claim whose plan file no longer exists — deleted, or renamed by something
// other than `runlist rename`, which would have carried the record across. The
// survey deliberately keeps these (a claim pinning a plan nobody can read is
// exactly the kind worth showing), but the release path could not act on one:
// it routes through `runSet`, which needs a file to write a status into, so the
// record survived every `--apply` and sat in the report forever. Worse, the key
// is a hash of the path, so a plan later created at that same path would read
// as owned by a session years gone — born wedged.
//
// So this releases from the record itself. No `canonicalPlanIdentity` (it
// realpaths, which is the thing that cannot work here); the record already
// carries the identity it was written with. Existence is re-checked under the
// lock, because "the plan is gone" is the entire justification for bypassing
// the status write, and a `runlist new` racing us would invalidate it.
export function releaseVanishedPlanClaim(claim, config, opts = {}) {
  return releaseClaimRecord(claim, config, { ...opts, vanished: true });
}

// Records are keyed by the plan's canonical path, so a repo that moved leaves its
// old claims under keys no plan resolves to: `set` neither sees nor releases them.
// Nor does it release anything when the plan already has the status asked for.
// The surveyed claim names its own record, so release exactly that one, and only
// while the same session still holds it.
export function releaseClaimRecord(claim, config, { now = new Date().toISOString(), vanished = false } = {}) {
  const recordPath = claim.recordPath;
  return withPathLocks([recordPath], { repoRoot: config.repoRoot }, () => {
    const snapshot = snapshotFile(recordPath);
    const ownership = parseOwnership(snapshot.content, recordPath);
    if (ownership.corrupt || ownership.state !== 'owned' || ownership.sessionId !== claim.sessionId) {
      throw new Error(`Claim changed under us for ${claim.plan}; re-run to see the current state.`);
    }
    if (vanished && existsSync(path.resolve(config.repoRoot, ownership.plan))) {
      throw new Error(`${ownership.plan} exists after all — release it with \`runlist set active\` instead.`);
    }
    replaceSnapshot(snapshot, JSON.stringify({
      schema: OWNERSHIP_SCHEMA,
      state: 'released',
      plan: ownership.plan,
      canonicalPath: ownership.canonicalPath,
      identityKey: ownership.identityKey,
      sessionId: ownership.sessionId,
      sessionOwner: ownership.sessionOwner ?? null,
      claimedAt: ownership.claimedAt ?? now,
      updatedAt: now,
      operation: null,
    }, null, 2) + '\n', { repoRoot: config.repoRoot, locked: true });
    return ownership.plan;
  });
}

export function updateOwnershipOperation(repoPath, config, expected, mutate) {
  const ownership = readPlanOwnership(repoPath, config);
  if (!ownership || ownership.corrupt || ownership.state !== 'owned' || !ownership.operation) {
    throw new Error(`Claim completion is stale for ${repoPath}; ownership is no longer active.`);
  }
  if (ownership.sessionId !== expected.sessionId
    || ownership.operation.id !== expected.operationId
    || ownership.identityKey !== expected.identityKey) {
    throw new Error(`Claim completion is stale for ${repoPath}; ownership or operation changed.`);
  }
  const next = structuredClone(ownership);
  delete next.recordPath; delete next.raw; delete next.corrupt; delete next.reason;
  mutate(next.operation);
  next.updatedAt = new Date().toISOString();
  mutateFileSet({ updates: [{ path: ownership.recordPath, expectedContent: ownership.raw, content: JSON.stringify(next, null, 2) + '\n' }] }, { repoRoot: config.repoRoot });
  return next;
}

export function validatedClaimOperation(repoPath, config, expected = null) {
  const ownership = readPlanOwnership(repoPath, config);
  if (!ownership || ownership.corrupt || ownership.state !== 'owned' || !ownership.operation) return null;
  const binding = {
    sessionId: ownership.sessionId,
    operationId: ownership.operation.id,
    identityKey: ownership.identityKey,
  };
  if (expected && (binding.sessionId !== expected.sessionId
    || binding.operationId !== expected.operationId
    || binding.identityKey !== expected.identityKey)) return null;
  return { ownership, binding, operation: ownership.operation };
}

function lockedOperation(repoPath, config, expected, callback) {
  const identity = canonicalPlanIdentity(path.resolve(config.repoRoot, repoPath), config);
  const recordPath = recordPathForIdentity(identity, config);
  return withPathLocks([recordPath], { repoRoot: config.repoRoot }, () => {
    const snapshot = snapshotFile(recordPath);
    const ownership = validateBinding(parseOwnership(snapshot.content, recordPath), identity, config);
    if (ownership.corrupt || ownership.state !== 'owned' || !ownership.operation
      || ownership.sessionId !== expected.sessionId
      || ownership.operation.id !== expected.operationId
      || ownership.identityKey !== expected.identityKey) {
      throw new Error(`Claim completion is stale for ${repoPath}; ownership or operation changed.`);
    }
    return callback({ ownership, snapshot });
  });
}

function writeLockedOperation(ownership, snapshot, config, mutate) {
    const next = structuredClone(ownership);
    delete next.recordPath; delete next.raw; delete next.corrupt; delete next.reason;
    mutate(next.operation);
    next.updatedAt = new Date().toISOString();
    replaceSnapshot(snapshot, JSON.stringify(next, null, 2) + '\n', { repoRoot: config.repoRoot, locked: true });
    return next;
}

export function beginClaimHookDelivery(repoPath, config, expected, options = {}) {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? HOOK_DELIVERY_LEASE_MS;
  const ownerLiveness = options.ownerLiveness ?? processOwnerLiveness;
  return lockedOperation(repoPath, config, expected, ({ ownership, snapshot }) => {
    const operation = ownership.operation;
    if (['done', 'skipped'].includes(operation.hook)) return null;
    if (operation.hook === 'delivering') {
      const age = now.getTime() - Date.parse(operation.hookDeliveryStartedAt ?? '');
      const liveness = ownerLiveness(operation.hookDeliveryOwner);
      if (!Number.isFinite(age) || age < leaseMs || liveness !== 'dead') {
        return { busy: true, operationId: operation.id, liveness };
      }
    }
    const token = randomUUID();
    const next = writeLockedOperation(ownership, snapshot, config, op => {
      op.hook = 'delivering';
      op.hookDeliveryToken = token;
      op.hookDeliveryStartedAt = now.toISOString();
      op.hookDeliveryOwner = currentProcessOwner();
    });
    return { busy: false, token, operation: next.operation };
  });
}

export function finishClaimHookDelivery(repoPath, config, expected, token) {
  return lockedOperation(repoPath, config, expected, ({ ownership, snapshot }) => {
    if (ownership.operation.hook !== 'delivering' || ownership.operation.hookDeliveryToken !== token) {
      throw new Error(`Claim hook delivery token is stale for ${repoPath}.`);
    }
    return writeLockedOperation(ownership, snapshot, config, op => {
      op.hook = 'done';
      delete op.hookDeliveryToken;
      delete op.hookDeliveryStartedAt;
      delete op.hookDeliveryOwner;
    });
  });
}

export function abandonClaimHookDelivery(repoPath, config, expected, token) {
  try {
    return lockedOperation(repoPath, config, expected, ({ ownership, snapshot }) => {
      if (ownership.operation.hook !== 'delivering' || ownership.operation.hookDeliveryToken !== token) return ownership;
      return writeLockedOperation(ownership, snapshot, config, op => {
        op.hook = 'pending';
        delete op.hookDeliveryToken;
        delete op.hookDeliveryStartedAt;
        delete op.hookDeliveryOwner;
      });
    });
  } catch { return null; }
}

export function skipClaimHookDelivery(repoPath, config, expected, token) {
  return lockedOperation(repoPath, config, expected, ({ ownership, snapshot }) => {
    if (ownership.operation.hook !== 'delivering' || ownership.operation.hookDeliveryToken !== token) {
      throw new Error(`Claim hook delivery token is stale for ${repoPath}.`);
    }
    return writeLockedOperation(ownership, snapshot, config, op => {
      op.hook = 'skipped';
      delete op.hookDeliveryToken;
      delete op.hookDeliveryStartedAt;
      delete op.hookDeliveryOwner;
    });
  });
}

export function assertHookDeliveryTakeoverSafe(ownership, options = {}) {
  if (ownership?.operation?.hook !== 'delivering') return;
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? HOOK_DELIVERY_LEASE_MS;
  const age = now.getTime() - Date.parse(ownership.operation.hookDeliveryStartedAt ?? '');
  const liveness = (options.ownerLiveness ?? processOwnerLiveness)(ownership.operation.hookDeliveryOwner);
  if (!Number.isFinite(age) || age < leaseMs || liveness !== 'dead') {
    throw new Error(`Plan hook delivery is active (${liveness}); force takeover is refused until its owner is demonstrably dead and the delivery lease expires.`);
  }
}

// Claim records stay on the machine that made them while status travels through
// git, so an in-session plan with no claim here may be held elsewhere. `adopt`
// alone does not mean that: it also covers a record left by a session proven dead
// and a --force over a busy or corrupt record. A claim exists in those cases, so
// saying there is none would be false. A released record is no longer a claim,
// and pulling a status from another machine leaves exactly that behind.
export function adoptsUnclaimedPlan(disposition, ownership) {
  return disposition.kind === 'adopt' && ownership?.state !== 'owned' && !ownership?.corrupt;
}

export function unclaimedAdoptionNotice(repoPath) {
  return `Took over ${repoPath}: it was in-session with no claim on this machine. Another machine's session may hold it; its claim would not show here.\n`;
}

// Who holds an in-session plan, for read commands. Null for anything else. A
// released record is what a claim leaves behind, so it reads as no claim, the
// same as the survey and pickup treat it. A corrupt record names nobody we can
// trust, even when its session field matches, so it stays someone else's and
// never gone: only a process seen to have ended reads as gone.
export function planClaimState(doc, config, sessionId) {
  if (doc?.type !== 'plan' || doc.status !== 'in-session') return null;
  const ownership = readPlanOwnership(doc.path, config);
  if (ownership?.corrupt) return { state: 'other', sessionId: null, claimedAt: null, liveness: ownershipLiveness(ownership) };
  if (ownership?.state !== 'owned') return { state: 'none', sessionId: null, claimedAt: null, liveness: null };
  const liveness = ownershipLiveness(ownership);
  const state = sessionId && ownership.sessionId === sessionId ? 'yours' : liveness === 'dead' ? 'gone' : 'other';
  return { state, sessionId: ownership.sessionId, claimedAt: ownership.claimedAt ?? null, liveness };
}

export function pickupFactsForDoc(doc, config, { sessionId = availableSessionId() } = {}) {
  const ownership = doc?.path ? readPlanOwnership(doc.path, config) : null;
  return classifyPlanPickup({
    type: doc?.type ?? null,
    status: doc?.status ?? null,
    validStatuses: config.typeStatuses?.get('plan') ?? config.validStatuses,
    ownerLiveness: ownershipLiveness(ownership),
    startableStatuses: config.lifecycle.startableStatuses,
    terminalStatuses: config.lifecycle.terminalStatuses,
    archiveStatuses: config.lifecycle.archiveStatuses,
    physicallyArchived: Boolean(doc?.path?.split('/').includes(config.archiveDir)),
    ownership,
    sessionId,
    malformed: !doc || doc.parseError === true,
  });
}
