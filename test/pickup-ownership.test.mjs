import { afterEach, describe, it } from 'node:test';
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from 'node:assert';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { beginClaimHookDelivery, canonicalPlanIdentity, canonicalizePathEntrySpelling, classifyPlanPickup, preparePlanClaim, readPlanOwnership } from '../src/pickup.mjs';
import { resolveConfig } from '../src/config.mjs';
import { buildIndex } from '../src/index.mjs';
import { completePlanClaim, pickupCandidates, runArchive, runSet, startPlan } from '../src/lifecycle.mjs';
import { mutateFileSet } from '../src/atomic-mutation.mjs';
import { consumePrompt } from '../src/prompts.mjs';
import { runBaton } from '../src/baton.mjs';

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
let tmp;
const temporary = [];

function facts(overrides = {}) {
  return {
    type: 'plan', status: 'active', validStatuses: new Set(['in-session', 'active', 'planned', 'blocked', 'partial', 'paused', 'awaiting', 'queued-after', 'archived', 'done']),
    startableStatuses: new Set(['active', 'planned']), terminalStatuses: new Set(['archived']),
    archiveStatuses: new Set(['archived']), physicallyArchived: false, ownership: null,
    sessionId: 'A', malformed: false, ...overrides,
  };
}

function setup(configExtra = '') {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'dotmd-own-'));
  temporary.push(tmp);
  spawnSync('git', ['init', '-q'], { cwd: tmp });
  spawnSync('git', ['config', 'user.email', 't@t.test'], { cwd: tmp });
  spawnSync('git', ['config', 'user.name', 'T'], { cwd: tmp });
  mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });
  mkdirSync(path.join(tmp, 'docs', 'prompts'), { recursive: true });
  writeFileSync(path.join(tmp, 'dotmd.config.mjs'), `export const root = 'docs';\n${configExtra}`);
}

function plan(name, status = 'active') {
  const file = path.join(tmp, 'docs', 'plans', `${name}.md`);
  writeFileSync(file, `---\ntype: plan\nstatus: ${status}\ntitle: ${name}\nupdated: 2025-01-01T00:00:00Z\ncurrent_state: testing ${name}\n---\n# ${name}\n\n## Version History\n\n- **2025-01-01T00:00:00Z** Created.\n`);
  return file;
}

// A `null` override unsets the variable rather than blanking it: the pid chain
// treats an empty string as a deliberate suppression, so a test that needs the
// runner's own harness variables *absent* cannot express that by blanking them.
function run(args, sid = 'A', env = {}) {
  const merged = { ...process.env, NO_COLOR: '1', CLAUDE_CODE_SESSION_ID: sid, ...env };
  for (const [key, value] of Object.entries(merged)) if (value === null) delete merged[key];
  return spawnSync('node', [bin, ...args, '--config', path.join(tmp, 'dotmd.config.mjs')], {
    cwd: tmp, encoding: 'utf8', env: merged,
  });
}

function runAsync(args, sid) {
  return new Promise(resolve => {
    const child = spawn('node', [bin, ...args, '--config', path.join(tmp, 'dotmd.config.mjs')], {
      cwd: tmp, env: { ...process.env, NO_COLOR: '1', CLAUDE_CODE_SESSION_ID: sid },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ status: code, stderr }));
  });
}

function ownershipFile() {
  const dir = path.join(tmp, '.runlist', 'ownership');
  const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')) : [];
  strictEqual(files.length, 1);
  return path.join(dir, files[0]);
}

afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); tmp = null; });

describe('pure pickup classifier', () => {
  it('distinguishes every default parked status from terminal and physical archive states', () => {
    for (const status of ['blocked', 'partial', 'paused', 'awaiting', 'queued-after']) {
      strictEqual(classifyPlanPickup(facts({ status })).kind, 'parked', status);
    }
    strictEqual(classifyPlanPickup(facts({ status: 'archived' })).kind, 'terminal');
    strictEqual(classifyPlanPickup(facts({ physicallyArchived: true })).kind, 'physical-archive');
  });

  it('honors custom terminal status and rejects malformed/type/config errors', () => {
    strictEqual(classifyPlanPickup(facts({ status: 'done', terminalStatuses: new Set(['done']) })).kind, 'terminal');
    strictEqual(classifyPlanPickup(facts({ malformed: true })).kind, 'malformed');
    strictEqual(classifyPlanPickup(facts({ type: 'doc' })).kind, 'wrong-type');
    strictEqual(classifyPlanPickup(facts({ status: 'mystery' })).kind, 'unconfigured-status');
  });

  it('distinguishes start, legacy adoption, same-owner resume, and busy', () => {
    strictEqual(classifyPlanPickup(facts()).kind, 'start');
    strictEqual(classifyPlanPickup(facts({ status: 'in-session' })).kind, 'adopt');
    strictEqual(classifyPlanPickup(facts({ status: 'in-session', ownership: { state: 'owned', sessionId: 'A' } })).kind, 'resume');
    strictEqual(classifyPlanPickup(facts({ ownership: { state: 'owned', sessionId: 'B' } })).kind, 'busy');
  });
});

describe('durable lifecycle ownership', () => {
  it('allows exactly one winner in a two-session claim race', async () => {
    setup();
    plan('race');
    const results = await Promise.all([
      runAsync(['use', 'docs/plans/race.md'], 'A'),
      runAsync(['use', 'docs/plans/race.md'], 'B'),
    ]);
    strictEqual(results.filter(r => r.status === 0).length, 1, results.map(r => r.stderr).join('\n'));
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    ok(['A', 'B'].includes(record.sessionId));
    strictEqual(record.state, 'owned');
  });

  it('same-owner resume is byte-idempotent and another owner is busy', () => {
    setup();
    const file = plan('resume');
    strictEqual(run(['use', file], 'A').status, 0);
    const before = { plan: readFileSync(file, 'utf8'), owner: readFileSync(ownershipFile(), 'utf8') };
    strictEqual(run(['use', file], 'A').status, 0);
    deepStrictEqual({ plan: readFileSync(file, 'utf8'), owner: readFileSync(ownershipFile(), 'utf8') }, before);
    const busy = run(['use', file], 'B');
    ok(busy.status !== 0);
    match(busy.stderr, /busy.*owned by A/i);
  });

  it('safely adopts a genuinely unowned legacy in-session plan', () => {
    setup();
    const file = plan('legacy', 'in-session');
    const before = readFileSync(file, 'utf8');
    strictEqual(run(['use', file], 'A').status, 0);
    strictEqual(readFileSync(file, 'utf8'), before, 'adoption does not invent a second start transition');
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'A');
  });

  it('rejects a configured custom terminal status', () => {
    setup([
      `export const types = { plan: { statuses: ['in-session', 'active', 'planned', 'blocked', 'partial', 'paused', 'awaiting', 'queued-after', 'done'] } };`,
      `export const lifecycle = { terminalStatuses: ['done'] };`,
    ].join('\n'));
    const file = plan('finished', 'done');
    const result = run(['use', file], 'A');
    ok(result.status !== 0);
    match(result.stderr, /terminal/);
    ok(!existsSync(path.join(tmp, '.runlist', 'ownership')));
  });

  it('requires explicit --force to recover another session and rewrites ownership', () => {
    setup();
    const file = plan('recover');
    strictEqual(run(['use', file], 'A').status, 0);
    ok(run(['use', file], 'B').status !== 0);
    strictEqual(run(['use', file, '--force'], 'B').status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'B');
  });

  it('serializes a release/recovery race to one consistent winner', async () => {
    setup();
    const file = plan('release-race');
    strictEqual(run(['use', file], 'A').status, 0);
    const results = await Promise.all([
      runAsync(['set', 'active', file], 'A'),
      runAsync(['use', file, '--force'], 'B'),
    ]);
    const raw = readFileSync(file, 'utf8');
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    if (/^status: active$/m.test(raw)) strictEqual(record.state, 'released');
    else {
      match(raw, /^status: in-session$/m);
      strictEqual(record.state, 'owned');
      ok(['A', 'B'].includes(record.sessionId));
      const retry = run(['use', file], record.sessionId);
      strictEqual(retry.status, 0, `${results.map(result => result.stderr).join('\n')}\nretry: ${retry.stderr}`);
    }
  });

  // The deterministic half of the race above. That test drives two real
  // processes and can only observe whichever interleaving the scheduler happens
  // to produce; it flaked on CI for months precisely because the losing
  // interleaving was REAL — an adopt-shaped claim (plan already in-session, so
  // nothing to render) wrote only the ownership record, and neither locked nor
  // compare-and-swapped the plan file its decision came from. A concurrent
  // `set active` landing in that window produced a record owning a plan the file
  // called `active`. This drives the seam directly, so the invariant is pinned
  // by construction instead of by timing.
  it('refuses an adopt claim when the plan changed after the claim was prepared', async () => {
    setup();
    const file = plan('adopt-window', 'in-session');
    const config = await resolveConfig(tmp);
    const raw = readFileSync(file, 'utf8');
    const prepared = preparePlanClaim({
      filePath: file, sourceContent: raw, renderedContent: null,
      ownership: readPlanOwnership('docs/plans/adopt-window.md', config),
      sessionId: 'B', now: new Date().toISOString(), config,
    });
    ok(prepared.guards.some(guard => path.resolve(guard.path) === path.resolve(file)),
      'an adopt claim carries the plan file as a read-only guard');

    // The other session's release lands in the window between B's read and B's write.
    writeFileSync(file, raw.replace('status: in-session', 'status: active'));

    throws(
      () => mutateFileSet(
        { updates: prepared.updates, creations: prepared.creations, guards: prepared.guards },
        { repoRoot: config.repoRoot },
      ),
      /changed while the mutation set was being prepared/,
    );
    ok(!existsSync(path.join(tmp, '.runlist', 'ownership')),
      'a refused claim leaves no record — and no empty directory — behind');
    match(readFileSync(file, 'utf8'), /^status: active$/m);
  });

  it('fails safe on ownership corruption and permits explicit forced recovery', () => {
    setup();
    const file = plan('corrupt');
    strictEqual(run(['use', file], 'A').status, 0);
    writeFileSync(ownershipFile(), '{broken\n');
    ok(run(['use', file], 'A').status !== 0);
    strictEqual(run(['use', file, '--force'], 'A').status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).schema, 2);
  });

  it('no-target set uses exactly one owned plan and never a global in-session fallback', () => {
    setup();
    const mine = plan('mine');
    plan('legacy', 'in-session');
    strictEqual(run(['use', mine], 'A').status, 0);
    strictEqual(run(['set', 'active'], 'A').status, 0);
    ok(readFileSync(mine, 'utf8').includes('status: active'));
    ok(readFileSync(path.join(tmp, 'docs', 'plans', 'legacy.md'), 'utf8').includes('status: in-session'));
    ok(run(['set', 'active'], 'A').status !== 0, 'released ownership is not reused');
  });

  it('no-target baton refuses ambiguity between two plans owned by one session', () => {
    setup();
    const a = plan('a');
    const b = plan('b');
    strictEqual(run(['use', a], 'A').status, 0);
    strictEqual(run(['use', b], 'A').status, 0);
    const result = run(['baton', '--message', 'resume'], 'A');
    ok(result.status !== 0);
    match(result.stderr, /Multiple plans are owned/);
  });

  it('DOTMD_SESSION_ID is an authoritative non-Claude override', () => {
    setup();
    const file = plan('host');
    const env = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', DOTMD_SESSION_ID: 'ci-worker-7' };
    strictEqual(run(['use', file], '', env).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'ci-worker-7');
  });

  it('RUNLIST_SESSION_ID is canonical and wins over the legacy override', () => {
    setup();
    const file = plan('runlist-host');
    const env = {
      CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '',
      RUNLIST_SESSION_ID: 'current-worker', DOTMD_SESSION_ID: 'legacy-worker',
    };
    strictEqual(run(['use', file], '', env).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'current-worker');
  });

  it('recognizes OpenCode identity and otherwise fails closed across fresh processes', () => {
    setup();
    const file = plan('host-id');
    const cleared = {
      CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', DOTMD_SESSION_ID: '', TERM_SESSION_ID: '',
      OPENCODE_SESSION_ID: 'oc-42', OPENCODE_SESSION: '', OPENCODE_PID: '',
    };
    strictEqual(run(['use', file], '', cleared).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'oc-42');

    const other = plan('no-host');
    const failed = run(['use', other], '', { ...cleared, OPENCODE_SESSION_ID: '' });
    ok(failed.status !== 0);
    match(failed.stderr, /RUNLIST_SESSION_ID/);
  });

  // Codex does export a per-thread id to its tool shells (verified by printing
  // `env` inside a real `codex exec` session — see SESSION_ID_SOURCES). Before
  // it was listed, every Codex session failed closed on `use` with the generic
  // "set RUNLIST_SESSION_ID" advice. Note what this test can and cannot prove:
  // it shows dotmd honors the variable, not that Codex sets it — the evidence
  // for that lives in the source comment, per the rule in CLAUDE.md.
  it('recognizes a Codex thread id as a per-session identity', () => {
    setup();
    const file = plan('codex-thread');
    const cleared = {
      CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', DOTMD_SESSION_ID: '', TERM_SESSION_ID: '',
      OPENCODE_SESSION_ID: '', OPENCODE_SESSION: '', OPENCODE_PID: '',
      CODEX_THREAD_ID: '01a07e08-0000-7fc1-ac28-c81a72772b27', CODEX_SESSION_ID: '01a07e08-0000-7fc1-ac28-c81a72772b27',
    };
    strictEqual(run(['use', file], '', cleared).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, '01a07e08-0000-7fc1-ac28-c81a72772b27');

    // The older twin alone is enough too.
    setup();
    const twin = plan('codex-session');
    strictEqual(run(['use', twin], '', { ...cleared, CODEX_THREAD_ID: '', CODEX_SESSION_ID: 'codex-twin' }).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'codex-twin');
  });

  // OpenCode sets no session-id variable at all — the names above were a guess,
  // and every OpenCode session failed closed on a verb as ordinary as `use`.
  // What it does set on the process every tool shell inherits is OPENCODE_PID.
  it('falls back to the OpenCode process id, and records it as the owning process', () => {
    setup();
    const file = plan('oc-pid');
    const cleared = {
      CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', DOTMD_SESSION_ID: '', TERM_SESSION_ID: '',
      OPENCODE_SESSION_ID: '', OPENCODE_SESSION: '', DOTMD_SESSION_PID: null, CLAUDE_PID: null,
      OPENCODE_PID: String(process.pid),
    };
    strictEqual(run(['use', file], '', cleared).status, 0);
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    strictEqual(record.sessionId, `opencode:${process.pid}`);
    // Namespaced, so it can never collide with a host that hands out bare ids.
    strictEqual(record.sessionOwner.pid, process.pid);
  });

  // A terminal id is shared by every agent run in that window, so it must lose
  // to the id of the process actually hosting this session.
  it('prefers the OpenCode process id over the surrounding terminal id', () => {
    setup();
    const file = plan('oc-over-term');
    strictEqual(run(['use', file], '', {
      CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', DOTMD_SESSION_ID: '',
      OPENCODE_SESSION_ID: '', OPENCODE_SESSION: '',
      OPENCODE_PID: '4242', TERM_SESSION_ID: 'w0t0p0',
    }).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'opencode:4242');
  });

  it('uses canonical filesystem identity across equivalent root spellings and case aliases where supported', async () => {
    setup();
    const file = plan('identity');
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const direct = canonicalPlanIdentity(file, config);
    const aliasRoot = path.join(tmp, 'root-alias');
    const { symlinkSync } = await import('node:fs');
    symlinkSync(tmp, aliasRoot);
    const aliased = canonicalPlanIdentity(path.join(aliasRoot, 'docs', 'plans', 'identity.md'), config);
    strictEqual(aliased.key, direct.key);
    strictEqual(aliased.canonicalPath, direct.canonicalPath);

    const caseAlias = path.join(tmp, 'DOCS', 'plans', 'identity.md');
    if (existsSync(caseAlias)) {
      const cased = canonicalPlanIdentity(caseAlias, config);
      strictEqual(cased.key, direct.key);
    }
  });

  it('canonicalizes filename entry spelling through the injectable filesystem abstraction', () => {
    const root = path.parse(path.resolve('repo')).root;
    const repo = path.join(root, 'repo');
    const exact = path.join(repo, 'Foo.md');
    const alias = path.join(repo, 'foo.md');
    const ids = new Map([
      [root, [1n, 1n]], [repo, [1n, 2n]], [exact, [1n, 3n]], [alias, [1n, 3n]],
    ]);
    const fs = {
      readdirSync(dir) { return dir === root ? ['repo'] : dir === repo ? ['Foo.md'] : []; },
      statSync(file) {
        const identity = ids.get(file);
        if (!identity) throw new Error('missing');
        return { dev: identity[0], ino: identity[1] };
      },
    };
    strictEqual(canonicalizePathEntrySpelling(alias, fs), exact);
  });

  it('claims filename case aliases as one plan and rejects a second session where supported', async () => {
    setup();
    const exact = plan('Foo');
    const alias = path.join(path.dirname(exact), 'foo.md');
    if (!existsSync(alias)) return;
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const beforeKey = canonicalPlanIdentity(alias, config).key;
    strictEqual(run(['use', alias], 'A').status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).identityKey, beforeKey);
    const busy = run(['use', exact], 'B');
    ok(busy.status !== 0);
    match(busy.stderr, /busy/);
    strictEqual(readdirSync(path.join(tmp, '.runlist', 'ownership')).filter(name => name.endsWith('.json')).length, 1);
  });

  it('fails closed when record plan/canonical/key binding is semantically corrupted', () => {
    setup();
    const file = plan('binding');
    strictEqual(run(['use', file], 'A').status, 0);
    const recordPath = ownershipFile();
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    record.plan = 'docs/plans/other.md';
    writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
    const use = run(['use', file], 'A');
    ok(use.status !== 0);
    match(use.stderr, /binding mismatch|ownership-corrupt/);
    const implicit = run(['set', 'active'], 'A');
    ok(implicit.status !== 0);
    match(implicit.stderr, /Ignored ownership records/);
  });

  it('validates canonicalPath and identityKey bindings independently', () => {
    setup();
    const file = plan('identity-binding');
    strictEqual(run(['use', file], 'A').status, 0);
    const recordPath = ownershipFile();
    const original = JSON.parse(readFileSync(recordPath, 'utf8'));
    for (const [field, value] of [['canonicalPath', `${original.canonicalPath}-other`], ['identityKey', '0'.repeat(64)]]) {
      writeFileSync(recordPath, JSON.stringify({ ...original, [field]: value }, null, 2) + '\n');
      const result = run(['use', file], 'A');
      ok(result.status !== 0, field);
      match(result.stderr, /ownership-corrupt|binding mismatch/, field);
    }
  });

  it('ignores and diagnoses an orphan/stale owned record for no-target set and baton', () => {
    setup();
    const file = plan('stale');
    strictEqual(run(['use', file], 'A').status, 0);
    writeFileSync(file, readFileSync(file, 'utf8').replace('status: in-session', 'status: active'));
    const set = run(['set', 'paused'], 'A');
    ok(set.status !== 0);
    match(set.stderr, /stale because the plan is not in-session/);
    const baton = run(['baton', '--message', 'resume'], 'A');
    ok(baton.status !== 0);
    match(baton.stderr, /Ignored ownership records/);
  });

  it('uses parsed frontmatter only when validating owned type/status', () => {
    setup();
    const file = plan('body-decoy');
    strictEqual(run(['use', file], 'A').status, 0);
    const raw = readFileSync(file, 'utf8')
      .replace('status: in-session', 'status: active')
      .replace('# body-decoy', '# body-decoy\n\n```yaml\ntype: plan\nstatus: in-session\n```');
    writeFileSync(file, raw);
    const result = run(['set', 'paused'], 'A');
    ok(result.status !== 0);
    match(result.stderr, /stale because the plan is not in-session/);
  });

  it('deprecated status cannot release another session and releases atomically for its owner', () => {
    setup();
    const file = plan('deprecated');
    strictEqual(run(['use', file], 'A').status, 0);
    const denied = run(['status', file, 'active'], 'B');
    ok(denied.status !== 0);
    match(denied.stderr, /busy in another session/);
    ok(readFileSync(file, 'utf8').includes('status: in-session'));
    strictEqual(run(['status', file, 'active'], 'A').status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).state, 'released');
  });

  // A victim process that really exists and can really be killed — the whole
  // point of recording the session's process is that liveness stops being a
  // guess, so a fixture that fakes a pid would test nothing.
  function spawnVictim() {
    return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  }
  function reap(victim) {
    return new Promise(resolve => { victim.on('exit', resolve); victim.kill('SIGKILL'); });
  }

  it('reclaims a plan whose owning session process is gone', async () => {
    setup();
    const file = plan('dead-owner');
    const victim = spawnVictim();
    strictEqual(run(['use', file], 'A', { DOTMD_SESSION_PID: String(victim.pid) }).status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionOwner.pid, victim.pid);
    await reap(victim);
    const taken = run(['set', 'active', file], 'B');
    strictEqual(taken.status, 0, taken.stderr);
    match(readFileSync(file, 'utf8'), /^status: active$/m);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).state, 'released');
  });

  it('baton --replace can reclaim a dead owner without losing the old handoff', async () => {
    setup();
    const file = plan('dead-owner-replace');
    const victim = spawnVictim();
    try {
      const started = run(['use', file], 'A', { DOTMD_SESSION_PID: String(victim.pid) });
      strictEqual(started.status, 0, started.stderr);
      const prompt = path.join(tmp, 'docs', 'prompts', 'resume-dead-owner-replace.md');
      writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\nplan: ../plans/dead-owner-replace.md\n---\nold notes\n');
      await reap(victim);
      const replaced = run(['baton', file, '--replace', '--message', 'new notes'], 'B');
      strictEqual(replaced.status, 0, replaced.stderr);
      match(readFileSync(prompt, 'utf8'), /new notes/);
      match(readFileSync(path.join(tmp, 'docs', 'prompts', 'archived', 'resume-dead-owner-replace.md'), 'utf8'), /old notes/);
      match(readFileSync(file, 'utf8'), /^status: active$/m);
      strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).state, 'released');
    } finally {
      if (victim.exitCode === null) victim.kill('SIGKILL');
    }
  });

  it('use adopts a plan left in-session by a dead process', async () => {
    setup();
    const file = plan('dead-owner-pickup');
    const victim = spawnVictim();
    strictEqual(run(['use', file], 'A', { DOTMD_SESSION_PID: String(victim.pid) }).status, 0);
    await reap(victim);
    const taken = run(['use', file], 'B');
    strictEqual(taken.status, 0, taken.stderr);
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    strictEqual(record.state, 'owned');
    strictEqual(record.sessionId, 'B');
  });

  it('still refuses while the owning session process is alive', () => {
    setup();
    const file = plan('live-owner');
    strictEqual(run(['use', file], 'A', { DOTMD_SESSION_PID: String(process.pid) }).status, 0);
    const denied = run(['set', 'active', file], 'B');
    ok(denied.status !== 0);
    match(denied.stderr, /busy in another session/);
    match(readFileSync(file, 'utf8'), /^status: in-session$/m);
  });

  it('never auto-reclaims a record written before sessionOwner existed', () => {
    setup();
    const file = plan('legacy-record');
    strictEqual(run(['use', file], 'A', { DOTMD_SESSION_PID: String(process.pid) }).status, 0);
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    delete record.sessionOwner;
    writeFileSync(ownershipFile(), JSON.stringify(record, null, 2));
    const denied = run(['set', 'active', file], 'B');
    ok(denied.status !== 0);
    match(denied.stderr, /busy in another session/);
    strictEqual(run(['set', 'active', file, '--force'], 'B').status, 0);
  });

  it('a busy refusal carries the claim age and the takeover verb', () => {
    setup();
    const file = plan('busy-message');
    strictEqual(run(['use', file], 'A').status, 0);
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    record.updatedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(ownershipFile(), JSON.stringify(record, null, 2));
    const denied = run(['set', 'active', file], 'B');
    ok(denied.status !== 0);
    match(denied.stderr, /Plan is busy in another session: docs\/plans\/busy-message\.md/);
    match(denied.stderr, /held by session A since .+ \(3d ago\)/);
    match(denied.stderr, /--force to take the plan over/);
  });

  it('a busy rename names the release verb, since rename has no --force', () => {
    setup();
    const file = plan('busy-rename');
    strictEqual(run(['use', file], 'A').status, 0);
    const denied = run(['rename', file, 'busy-rename-two'], 'B');
    ok(denied.status !== 0);
    match(denied.stderr, /release it first with `runlist set <status> docs\/plans\/busy-rename\.md --force`/);
    ok(existsSync(file));
  });

  it('rolls document and ownership back together when release transaction fails', async () => {
    setup();
    const file = plan('release-rollback');
    strictEqual(run(['use', file], 'A').status, 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const beforePlan = readFileSync(file, 'utf8');
    const beforeOwner = readFileSync(ownershipFile(), 'utf8');
    const oldSession = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      await rejects(runSet(['active', file], config, {
        testHooks: { afterSetCommit: () => { throw new Error('release failure'); } },
      }), /release failure/);
    } finally {
      if (oldSession === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = oldSession;
    }
    strictEqual(readFileSync(file, 'utf8'), beforePlan);
    strictEqual(readFileSync(ownershipFile(), 'utf8'), beforeOwner);
  });

  it('forwards companion updates and guards through set before publishing a prompt', async () => {
    setup();
    const file = plan('guarded-companions', 'awaiting');
    const witness = path.join(tmp, 'docs', 'witness.md');
    const companion = path.join(tmp, 'docs', 'companion.md');
    const prompt = path.join(tmp, 'docs', 'prompts', 'resume-guarded-companions.md');
    writeFileSync(witness, 'current');
    writeFileSync(companion, 'old');
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const options = {
      additionalUpdates: [{ path: companion, expectedContent: 'old', content: 'new' }],
      creations: [{ path: prompt, content: 'pending prompt' }],
      guards: [{ path: witness, expectedContent: 'stale' }],
      deferIndex: true,
    };
    await rejects(runSet(['active', file], config, options), /File changed/);
    match(readFileSync(file, 'utf8'), /^status: awaiting$/m);
    strictEqual(readFileSync(companion, 'utf8'), 'old');
    ok(!existsSync(prompt));

    options.guards[0].expectedContent = 'current';
    await runSet(['active', file], config, options);
    match(readFileSync(file, 'utf8'), /^status: active$/m);
    strictEqual(readFileSync(companion, 'utf8'), 'new');
    strictEqual(readFileSync(prompt, 'utf8'), 'pending prompt');

    const unchangedPlan = plan('unchanged-guard', 'awaiting');
    const secondPrompt = path.join(tmp, 'docs', 'prompts', 'resume-unchanged-guard.md');
    await rejects(runSet(['awaiting', unchangedPlan], config, {
      creations: [{ path: secondPrompt, content: 'should not publish' }],
      guards: [{ path: unchangedPlan, expectedContent: 'stale plan generation' }],
      deferIndex: true,
    }), /File changed/);
    ok(!existsSync(secondPrompt));
  });

  it('keeps an unfinished plan claimed and saves no prompt on refused archive', () => {
    setup();
    const file = plan('no-closeout');
    strictEqual(run(['use', file]).status, 0);
    const owner = readFileSync(ownershipFile(), 'utf8');
    const before = readFileSync(file, 'utf8');
    for (const args of [
      ['archive', file],
      ['set', 'archived'],
      ['baton', file, '--status', 'archived', '--message', 'resume'],
    ]) {
      const result = run(args);
      strictEqual(result.status, 1, result.stderr);
      match(result.stderr, /## Closeout/);
      strictEqual(readFileSync(ownershipFile(), 'utf8'), owner);
      strictEqual(readFileSync(file, 'utf8'), before);
      deepStrictEqual(readdirSync(path.join(tmp, 'docs/prompts')), []);
    }
  });

  it('preserves the claim and prompt queue when a completed plan still owes a deploy', () => {
    setup("export function owedDeploys({status}) { return status === 'in-session' ? ['receipt R17'] : []; }");
    const file = plan('deploy-owed');
    appendFileSync(file, '\n## Closeout\nImplementation complete.\n');
    strictEqual(run(['use', file]).status, 0);
    const owner = readFileSync(ownershipFile(), 'utf8');
    const before = readFileSync(file, 'utf8');
    for (const args of [
      ['set', 'archived'], ['baton', file, '--status', 'archived', '--message', 'resume'],
    ]) {
      const result = run(args);
      strictEqual(result.status, 1, result.stderr);
      match(result.stderr, /receipt R17/);
      strictEqual(readFileSync(ownershipFile(), 'utf8'), owner);
      strictEqual(readFileSync(file, 'utf8'), before);
      deepStrictEqual(readdirSync(path.join(tmp, 'docs/prompts')), []);
    }
  });

  it('rolls archive move and ownership release back together on ordinary failure', async () => {
    setup();
    const file = plan('archive-rollback');
    appendFileSync(file, '\n## Closeout\nShipped.\n');
    strictEqual(run(['use', file], 'A').status, 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const beforePlan = readFileSync(file, 'utf8');
    const beforeOwner = readFileSync(ownershipFile(), 'utf8');
    const oldSession = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      await rejects(Promise.resolve().then(() => runArchive([file], config, {
        testHooks: { afterMovePublish: () => { throw new Error('archive release failure'); } },
      })), /archive release failure/);
    } finally {
      if (oldSession === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = oldSession;
    }
    strictEqual(readFileSync(file, 'utf8'), beforePlan);
    strictEqual(readFileSync(ownershipFile(), 'utf8'), beforeOwner);
    ok(!existsSync(path.join(tmp, 'docs', 'archived', 'archive-rollback.md')));
  });

  it('set in-session --note records the note through the claim transition', () => {
    setup();
    const file = plan('noted');
    const result = run(['set', 'in-session', file, '--note', 'starting focused pass'], 'A');
    strictEqual(result.status, 0, result.stderr);
    match(readFileSync(file, 'utf8'), /Started \(active → in-session\) — starting focused pass/);
  });

  it('same-session rename migrates ownership while another session remains rejected', () => {
    setup();
    const file = plan('rename-owned');
    strictEqual(run(['use', file], 'A').status, 0);
    const owned = run(['rename', file, 'renamed'], 'A');
    strictEqual(owned.status, 0, owned.stderr);
    const renamed = path.join(path.dirname(file), 'renamed.md');
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).plan, 'docs/plans/renamed.md');
    const other = run(['rename', renamed, 'forbidden'], 'B');
    ok(other.status !== 0);
    match(other.stderr, /another session/);
    ok(existsSync(renamed));
  });

  // The prompt belongs to the session consuming it; the plan belongs to
  // whoever claimed it. Another session holding the plan is a reason to skip
  // the claim, never a reason to withhold this session's body.
  it('busy linked prompt is still consumed, and the plan is left to its owner', () => {
    setup();
    const file = plan('busy-linked');
    strictEqual(run(['use', file], 'A').status, 0);
    const planBefore = readFileSync(file, 'utf8');
    const prompt = path.join(tmp, 'docs', 'prompts', 'resume-busy.md');
    writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\nplan: docs/plans/busy-linked.md\n---\nBUSY-RESUME-BODY\n');
    const result = run(['use', prompt], 'B');
    strictEqual(result.status, 0, result.stderr);
    match(result.stdout, /BUSY-RESUME-BODY/);
    match(result.stderr, /Not claimed.*another session/);
    strictEqual(readFileSync(file, 'utf8'), planBefore, "session A's plan is untouched");
  });

  it('prompt pickup applies custom startable, parked, terminal, and physical-archive classification', () => {
    setup([
      `export const types = { plan: { statuses: ['in-session', 'active', 'ready-now', 'done'] } };`,
      `export const lifecycle = { startableStatuses: ['ready-now'], terminalStatuses: ['done'] };`,
    ].join('\n'));
    plan('ready', 'ready-now');
    plan('parked-custom', 'active');
    plan('terminal-custom', 'done');
    const archivedDir = path.join(tmp, 'docs', 'plans', 'archived');
    mkdirSync(archivedDir, { recursive: true });
    writeFileSync(path.join(archivedDir, 'physical.md'), '---\ntype: plan\nstatus: ready-now\ntitle: physical\n---\n# Physical\n');
    for (const [name, ref] of [
      ['ready', 'docs/plans/ready.md'],
      ['parked', 'docs/plans/parked-custom.md'],
      ['terminal', 'docs/plans/terminal-custom.md'],
      ['physical', 'docs/plans/archived/physical.md'],
    ]) {
      writeFileSync(path.join(tmp, 'docs', 'prompts', `${name}.md`), `---\ntype: prompt\nstatus: pending\nplan: ${ref}\n---\n${name} body\n`);
    }
    strictEqual(run(['use', 'ready'], 'A').status, 0);
    // Each classification skips the claim and explains itself, and none of them
    // withholds the body. The unpark hint has to name a status THIS repo calls
    // startable — `ready-now` here — not the built-in default.
    for (const [name, expected] of [
      ['parked', /is active — `runlist set ready-now /],
      ['terminal', /already closed \(done\)/],
      ['physical', /already closed/],
    ]) {
      const result = run(['use', name], 'A');
      strictEqual(result.status, 0, `${name}: ${result.stderr}`);
      match(result.stdout, new RegExp(`${name} body`), name);
      match(result.stderr, /Not claimed/, name);
      match(result.stderr, expected, name);
      ok(existsSync(path.join(tmp, 'docs', 'prompts', 'archived', `${name}.md`)), `${name} consumed`);
    }
  });

  it('linked prompt conflict rolls prompt, plan, and ownership back before body emission', async () => {
    setup();
    const file = plan('linked-conflict');
    const prompt = path.join(tmp, 'docs', 'prompts', 'resume-conflict.md');
    writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\nplan: docs/plans/linked-conflict.md\n---\nsecret resume body\n');
    const beforePrompt = readFileSync(prompt, 'utf8');
    const beforePlan = readFileSync(file, 'utf8');
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const oldSession = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      await rejects(consumePrompt(prompt, config, {
        testHooks: { afterMovePublish: () => { throw new Error('linked transaction conflict'); } },
      }), /linked transaction conflict/);
    } finally {
      if (oldSession === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = oldSession;
    }
    strictEqual(readFileSync(prompt, 'utf8'), beforePrompt);
    strictEqual(readFileSync(file, 'utf8'), beforePlan);
    ok(!existsSync(path.join(tmp, '.runlist', 'ownership')) || readdirSync(path.join(tmp, '.runlist', 'ownership')).length === 0);
  });

  it('same-status baton still releases ownership and rejects in-session target', () => {
    setup();
    const file = plan('same-status');
    strictEqual(run(['use', file], 'A').status, 0);
    writeFileSync(file, readFileSync(file, 'utf8').replace('status: in-session', 'status: active'));
    const baton = run(['baton', file, '--status', 'active', '--message', 'resume'], 'A');
    strictEqual(baton.status, 0, baton.stderr);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).state, 'released');

    const other = plan('no-in-session-baton');
    strictEqual(run(['use', other], 'A').status, 0);
    const denied = run(['baton', other, '--status', 'in-session', '--message', 'resume'], 'A');
    ok(denied.status !== 0);
    match(denied.stderr, /contradicts baton release semantics/);
  });

  it('baton rolls prompt, status, history, and ownership back on release or prompt publication failure', async () => {
    setup();
    const file = plan('atomic-baton');
    strictEqual(run(['use', file], 'A').status, 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const beforePlan = readFileSync(file, 'utf8');
    const beforeOwner = readFileSync(ownershipFile(), 'utf8');
    const previous = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      for (const failAt of [1, 3]) {
        await rejects(runBaton([file, '--message', 'atomic resume'], config, {
          testHooks: { afterSetCommit: count => { if (count === failAt) throw new Error(`baton failure ${failAt}`); } },
        }), new RegExp(`baton failure ${failAt}`));
        strictEqual(readFileSync(file, 'utf8'), beforePlan);
        strictEqual(readFileSync(ownershipFile(), 'utf8'), beforeOwner);
        ok(!readdirSync(path.join(tmp, 'docs', 'prompts')).some(name => name.startsWith('resume-atomic-baton')));
      }
    } finally {
      if (previous === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = previous;
    }
  });

  it('baton precommit takeover conflict exposes no prompt and does not release the new owner', async () => {
    setup();
    const file = plan('baton-takeover');
    strictEqual(run(['use', file], 'A').status, 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const previous = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      await rejects(runBaton([file, '--message', 'must stay hidden'], config, {
        testHooks: {
          afterSetPreflight: () => {
            const recordPath = ownershipFile();
            const record = JSON.parse(readFileSync(recordPath, 'utf8'));
            record.sessionId = 'B';
            record.updatedAt = new Date().toISOString();
            writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
          },
        },
      }), /changed while|changed during|File changed/);
    } finally {
      if (previous === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = previous;
    }
    match(readFileSync(file, 'utf8'), /^status: in-session$/m);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'B');
    ok(!readdirSync(path.join(tmp, 'docs', 'prompts')).some(name => name.startsWith('resume-baton-takeover')));
  });

  it('body write failure is at-most-once and points to archived recovery tooling', async () => {
    setup();
    const prompt = path.join(tmp, 'docs', 'prompts', 'write-failure.md');
    writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\n---\nrecover this body\n');
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    await rejects(consumePrompt(prompt, config, {
      writeBody: () => { const err = new Error('closed pipe'); err.code = 'EPIPE'; throw err; },
    }), /will not be emitted again.*prompts show/);
    ok(!existsSync(prompt));
    const archived = path.join(tmp, 'docs', 'prompts', 'archived', 'write-failure.md');
    ok(existsSync(archived));
    const second = run(['use', archived], 'A');
    ok(second.status !== 0);
    strictEqual(second.stdout, '');
    const shown = run(['prompts', 'show', archived], 'A');
    strictEqual(shown.status, 0, shown.stderr);
    match(shown.stdout, /recover this body/);

    const backpressure = path.join(tmp, 'docs', 'prompts', 'backpressure.md');
    writeFileSync(backpressure, '---\ntype: prompt\nstatus: pending\n---\nbackpressure body\n');
    await rejects(consumePrompt(backpressure, config, { writeBody: () => false }), /BACKPRESSURE.*will not be emitted again/);
    ok(existsSync(path.join(tmp, 'docs', 'prompts', 'archived', 'backpressure.md')));
  });

  it('linked body output failure reports archived recovery and exact claim completion command', async () => {
    setup();
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), `export const root = 'docs';\nexport function onPickup() {}\n`);
    const file = plan('linked-output');
    const prompt = path.join(tmp, 'docs', 'prompts', 'linked-output.md');
    writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\nplan: docs/plans/linked-output.md\n---\nlinked recovery body\n');
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    let error;
    const previous = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      await consumePrompt(prompt, config, {
        writeBody: () => { const err = new Error('pipe closed'); err.code = 'EPIPE'; throw err; },
      });
    } catch (err) { error = err; }
    finally {
      if (previous === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = previous;
    }
    ok(error);
    match(error.message, /runlist prompts show docs\/prompts\/archived\/linked-output\.md/);
    match(error.message, /runlist use docs\/plans\/linked-output\.md/);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'pending');
    const archived = path.join(tmp, 'docs', 'prompts', 'archived', 'linked-output.md');
    const shown = run(['prompts', 'show', archived], 'A');
    match(shown.stdout, /linked recovery body/);
    strictEqual(run(['use', file], 'A').status, 0);
    strictEqual((readFileSync(file, 'utf8').match(/Started \(active → in-session\)/g) ?? []).length, 1);
  });

  it('configured interactive candidates come from the classifier', async () => {
    setup([
      `export const types = { plan: { statuses: ['in-session', 'active', 'planned', 'ready-now', 'blocked', 'archived'] } };`,
      `export const lifecycle = { startableStatuses: ['ready-now'], terminalStatuses: ['archived'] };`,
    ].join('\n'));
    plan('active-not-startable', 'active');
    plan('configured-startable', 'ready-now');
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const candidates = pickupCandidates(buildIndex(config), config, 'A');
    deepStrictEqual(candidates.map(candidate => candidate.path), ['docs/plans/configured-startable.md']);
  });

  it('retries index and hook completion without repeating claim history and reuses operation ID', () => {
    setup();
    const events = path.join(tmp, 'events');
    const hookGate = path.join(tmp, 'hook-gate');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export const statuses = { order: ['in-session', 'active', 'archived'] };`,
      `export const index = { path: 'docs/README.md' };`,
      `export function onPickup(event) { appendFileSync(${JSON.stringify(events)}, event.operationId + '\\n'); if (!existsSync(${JSON.stringify(hookGate)})) { writeFileSync(${JSON.stringify(hookGate)}, 'x'); throw new Error('hook failure'); } }`,
    ].join('\n'));
    writeFileSync(path.join(tmp, 'docs', 'README.md'), '# Index\n\n<!-- GENERATED:dotmd:start -->\n<!-- GENERATED:dotmd:end -->\n');
    const file = plan('retry');
    const first = run(['use', file], 'A');
    ok(first.status !== 0);
    const second = run(['use', file], 'A');
    strictEqual(second.status, 0, second.stderr);
    strictEqual((readFileSync(file, 'utf8').match(/Started \(active → in-session\)/g) ?? []).length, 1);
    const ids = readFileSync(events, 'utf8').trim().split('\n');
    strictEqual(ids.length, 2);
    strictEqual(ids[0], ids[1]);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'done');
  });

  it('retries a failed index completion without repeating the claim transition', () => {
    setup([
      `export const statuses = { order: ['in-session', 'active', 'archived'] };`,
      `export const index = { path: 'docs/README.md' };`,
    ].join('\n'));
    const indexPath = path.join(tmp, 'docs', 'README.md');
    mkdirSync(indexPath);
    const file = plan('index-retry');
    const first = run(['use', file], 'A');
    ok(first.status !== 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.index, 'pending');
    rmSync(indexPath, { recursive: true });
    writeFileSync(indexPath, '# Index\n\n<!-- GENERATED:dotmd:start -->\n<!-- GENERATED:dotmd:end -->\n');
    const second = run(['use', file], 'A');
    strictEqual(second.status, 0, second.stderr);
    strictEqual((readFileSync(file, 'utf8').match(/Started \(active → in-session\)/g) ?? []).length, 1);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.index, 'done');
    match(readFileSync(indexPath, 'utf8'), /index-retry/);
  });

  it('delivers a committed prompt body before index failure and retries completion through the plan', () => {
    setup([
      `export const statuses = { order: ['in-session', 'active', 'pending', 'archived'] };`,
      `export const index = { path: 'docs/README.md' };`,
    ].join('\n'));
    const indexPath = path.join(tmp, 'docs', 'README.md');
    mkdirSync(indexPath);
    const file = plan('prompt-index-retry');
    const prompt = path.join(tmp, 'docs', 'prompts', 'resume-index.md');
    writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\nplan: docs/plans/prompt-index-retry.md\n---\nexact committed body\n');

    const first = run(['use', prompt], 'A');
    ok(first.status !== 0);
    strictEqual(first.stdout, 'exact committed body\n');
    ok(!existsSync(prompt));
    ok(existsSync(path.join(tmp, 'docs', 'prompts', 'archived', 'resume-index.md')));
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.index, 'pending');

    rmSync(indexPath, { recursive: true });
    writeFileSync(indexPath, '# Index\n\n<!-- GENERATED:dotmd:start -->\n<!-- GENERATED:dotmd:end -->\n');
    strictEqual(run(['use', file], 'A').status, 0);
    strictEqual((readFileSync(file, 'utf8').match(/Started \(active → in-session\)/g) ?? []).length, 1);
    const again = run(['use', path.join(tmp, 'docs', 'prompts', 'archived', 'resume-index.md')], 'A');
    ok(again.status !== 0);
    strictEqual(again.stdout, '');
  });

  it('delivers a committed prompt body before hook failure and retries with the same operation ID', () => {
    setup();
    const events = path.join(tmp, 'prompt-hook-events');
    const gate = path.join(tmp, 'prompt-hook-gate');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export function onPickup(event) { appendFileSync(${JSON.stringify(events)}, event.operationId + '\\n'); if (!existsSync(${JSON.stringify(gate)})) { writeFileSync(${JSON.stringify(gate)}, 'x'); throw new Error('prompt hook failure'); } }`,
    ].join('\n'));
    const file = plan('prompt-hook-retry');
    const prompt = path.join(tmp, 'docs', 'prompts', 'resume-hook.md');
    writeFileSync(prompt, '---\ntype: prompt\nstatus: pending\nplan: docs/plans/prompt-hook-retry.md\n---\nhook body once\n');

    const first = run(['use', prompt], 'A');
    ok(first.status !== 0);
    strictEqual(first.stdout, 'hook body once\n');
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'pending');
    strictEqual(run(['use', file], 'A').status, 0);
    const ids = readFileSync(events, 'utf8').trim().split('\n');
    strictEqual(ids.length, 2);
    strictEqual(ids[0], ids[1]);
    strictEqual((readFileSync(file, 'utf8').match(/Started \(active → in-session\)/g) ?? []).length, 1);
  });

  it('refuses release while claim hook completion remains pending', () => {
    setup();
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), `export const root = 'docs';\nexport function onPickup() { throw new Error('still pending'); }\n`);
    const file = plan('pending-hook-release');
    ok(run(['use', file], 'A').status !== 0);
    const before = readFileSync(file, 'utf8');
    const release = run(['set', 'active', file], 'A');
    ok(release.status !== 0);
    match(release.stderr, /still pending/);
    strictEqual(readFileSync(file, 'utf8'), before);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).state, 'owned');
  });

  it('refuses baton before prompt creation while claim index completion remains pending', () => {
    setup(`export const index = { path: 'docs/README.md' };\n`);
    const indexPath = path.join(tmp, 'docs', 'README.md');
    mkdirSync(indexPath);
    const file = plan('pending-index-baton');
    ok(run(['use', file], 'A').status !== 0);
    const baton = run(['baton', file, '--message', 'must not save'], 'A');
    ok(baton.status !== 0);
    ok(!readdirSync(path.join(tmp, 'docs', 'prompts')).some(name => name.startsWith('resume-pending-index-baton')));
    match(readFileSync(file, 'utf8'), /^status: in-session$/m);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.index, 'pending');
  });

  it('dry-run set/archive/baton never reconcile or mutate pending completion', () => {
    setup(`export const index = { path: 'docs/README.md' };\nexport function onPickup() { throw new Error('hook must not run'); }\n`);
    const indexPath = path.join(tmp, 'docs', 'README.md');
    mkdirSync(indexPath);
    const file = plan('pending-dry-run');
    appendFileSync(file, '\n## Closeout\nShipped.\n');
    ok(run(['use', file], 'A').status !== 0);
    const before = {
      plan: readFileSync(file, 'utf8'),
      owner: readFileSync(ownershipFile(), 'utf8'),
      prompts: readdirSync(path.join(tmp, 'docs', 'prompts')),
    };
    for (const args of [
      ['set', 'active', file, '--dry-run'],
      ['archive', file, '--dry-run'],
      ['baton', file, '--message', 'resume', '--dry-run'],
    ]) {
      const result = run(args, 'A');
      strictEqual(result.status, 0, result.stderr);
      match(result.stderr + result.stdout, /Pending claim completion would block/);
      strictEqual(readFileSync(file, 'utf8'), before.plan);
      strictEqual(readFileSync(ownershipFile(), 'utf8'), before.owner);
      deepStrictEqual(readdirSync(path.join(tmp, 'docs', 'prompts')), before.prompts);
    }
  });

  it('pickup hook can invoke same-plan CLI without ownership-lock deadlock', () => {
    setup();
    const childResult = path.join(tmp, 'reentrant-result');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { spawnSync } from 'node:child_process';`,
      `import { writeFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export function onPickup(event) { const r = spawnSync(process.execPath, [${JSON.stringify(bin)}, 'set', 'active', event.path, '--config', ${JSON.stringify(path.join(tmp, 'dotmd.config.mjs'))}], { cwd: ${JSON.stringify(tmp)}, encoding: 'utf8', env: { ...process.env, DOTMD_SESSION_ID: 'A' } }); writeFileSync(${JSON.stringify(childResult)}, String(r.status) + '\\n' + r.stderr); }`,
    ].join('\n'));
    const file = plan('reentrant');
    const result = run(['use', file], 'A');
    strictEqual(result.status, 0, result.stderr);
    const child = readFileSync(childResult, 'utf8');
    match(child, /^1\n/);
    match(child, /delivery is already in progress/);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'done');
  });

  it('concurrent completers lease one hook delivery', async () => {
    setup();
    const events = path.join(tmp, 'concurrent-hook-events');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { appendFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export function onPickup(event) { appendFileSync(${JSON.stringify(events)}, event.operationId + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }`,
    ].join('\n'));
    const file = plan('concurrent-completion');
    const results = await Promise.all([runAsync(['use', file], 'A'), runAsync(['use', file], 'A')]);
    ok(results.some(result => result.status === 0));
    strictEqual(readFileSync(events, 'utf8').trim().split('\n').length, 1);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'done');
  });

  it('retries an abandoned delivering lease after timeout with the same operation ID', async () => {
    setup();
    const events = path.join(tmp, 'abandoned-events');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { appendFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export function onPickup(event) { appendFileSync(${JSON.stringify(events)}, event.operationId + '\\n'); throw new Error('leave pending'); }`,
    ].join('\n'));
    const file = plan('abandoned');
    ok(run(['use', file], 'A').status !== 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const operation = JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation;
    const bindingRecord = readPlanOwnership('docs/plans/abandoned.md', config);
    const binding = { sessionId: 'A', operationId: operation.id, identityKey: bindingRecord.identityKey };
    beginClaimHookDelivery('docs/plans/abandoned.md', config, binding, { now: new Date('2026-01-01T00:00:00Z') });
    config.hooks.onPickup = event => { writeFileSync(events, `${event.operationId}\n`); };
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      completePlanClaim('docs/plans/abandoned.md', config, {
        hookLeaseNow: new Date('2026-01-01T00:01:00Z'),
        hookLeaseMs: 1000,
        hookOwnerLiveness: () => 'dead',
      });
    } finally { delete process.env.DOTMD_SESSION_ID; }
    strictEqual(readFileSync(events, 'utf8').trim(), operation.id);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'done');
  });

  it('live delivering hook remains active across age, no-hook reconciliation, release, and force takeover', async () => {
    setup();
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), `export const root = 'docs';\nexport function onPickup() { throw new Error('seed pending'); }\n`);
    const file = plan('live-delivery');
    ok(run(['use', file], 'A').status !== 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const record = readPlanOwnership('docs/plans/live-delivery.md', config);
    const binding = { sessionId: 'A', operationId: record.operation.id, identityKey: record.identityKey };
    const lease = beginClaimHookDelivery('docs/plans/live-delivery.md', config, binding, { now: new Date('2020-01-01T00:00:00Z') });
    strictEqual(lease.busy, false);
    const delivering = JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation;
    strictEqual(delivering.hook, 'delivering');
    strictEqual(typeof delivering.hookDeliveryOwner.pid, 'number');
    strictEqual(typeof delivering.hookDeliveryOwner.hostname, 'string');
    ok('processStartIdentity' in delivering.hookDeliveryOwner);

    const noHook = { ...config, hooks: {} };
    throws(() => completePlanClaim('docs/plans/live-delivery.md', noHook, {
      hookLeaseNow: new Date('2030-01-01T00:00:00Z'), hookLeaseMs: 1,
      hookOwnerLiveness: () => 'live',
    }), /already in progress/);
    throws(() => completePlanClaim('docs/plans/live-delivery.md', noHook, {
      hookLeaseNow: new Date('2030-01-01T00:00:00Z'), hookLeaseMs: 1,
      hookOwnerLiveness: () => 'unverifiable',
    }), /already in progress/);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).operation.hook, 'delivering');

    const previous = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      await rejects(runSet(['active', file], noHook, {}), /already in progress/);
      process.env.DOTMD_SESSION_ID = 'B';
      await rejects(startPlan([file, '--force'], noHook, { quiet: true }), /hook delivery is active/);
    } finally {
      if (previous === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = previous;
    }
    match(readFileSync(file, 'utf8'), /^status: in-session$/m);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'A');
  });

  it('a stale completer cannot invoke or mark a force takeover operation', async () => {
    setup();
    const events = path.join(tmp, 'takeover-events');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { appendFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export function onPickup(event) { appendFileSync(${JSON.stringify(events)}, event.operationId + '\\n'); throw new Error('leave pending'); }`,
    ].join('\n'));
    const file = plan('takeover-completion');
    ok(run(['use', file], 'A').status !== 0);
    const config = await resolveConfig(tmp, path.join(tmp, 'dotmd.config.mjs'));
    const beforeEvents = readFileSync(events, 'utf8');
    const oldSession = process.env.DOTMD_SESSION_ID;
    process.env.DOTMD_SESSION_ID = 'A';
    try {
      throws(() => completePlanClaim('docs/plans/takeover-completion.md', config, {
        testHooks: {
          beforeClaimHookInvoke: () => {
            process.env.DOTMD_SESSION_ID = 'B';
            void startPlan([file, '--force'], { ...config, hooks: {} }, { quiet: true, noIndex: true });
            process.env.DOTMD_SESSION_ID = 'A';
          },
        },
      }), /stale|superseded/);
    } finally {
      if (oldSession === undefined) delete process.env.DOTMD_SESSION_ID;
      else process.env.DOTMD_SESSION_ID = oldSession;
    }
    strictEqual(readFileSync(events, 'utf8'), beforeEvents, 'stale completer did not invoke the old hook again');
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    strictEqual(record.sessionId, 'B');
    strictEqual(record.operation.hook, 'skipped');
  });

  it('journal enablement does not change ownership outcomes', () => {
    setup(`export const journal = true;\n`);
    const file = plan('journal-independent');
    strictEqual(run(['use', file], 'A', { RUNLIST_JOURNAL: '1' }).status, 0);
    const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
    strictEqual(record.sessionId, 'A');
    strictEqual(record.state, 'owned');
    ok(existsSync(path.join(tmp, '.runlist', 'journal.jsonl')), 'journal remains optional observability');
  });

  it('dry-run creates neither ownership state nor plan changes', () => {
    setup();
    const file = plan('dry');
    const before = readFileSync(file, 'utf8');
    strictEqual(run(['use', file, '--dry-run'], 'A').status, 0);
    strictEqual(readFileSync(file, 'utf8'), before);
    ok(!existsSync(path.join(tmp, '.runlist', 'ownership')));
  });

  it('prompt and direct claims share timestamp, history, index, and pickup hook behavior', () => {
    setup();
    const events = path.join(tmp, 'pickup-events.jsonl');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { appendFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export const index = { path: 'docs/README.md' };`,
      `export const statuses = { order: ['in-session', 'active', 'planned', 'archived'] };`,
      `export function onPickup(event) { appendFileSync(${JSON.stringify(events)}, JSON.stringify(event) + '\\n'); }`,
      '',
    ].join('\n'));
    writeFileSync(path.join(tmp, 'docs', 'README.md'), '# Index\n\n<!-- GENERATED:dotmd:start -->\n<!-- GENERATED:dotmd:end -->\n');
    const direct = plan('direct');
    const linked = plan('linked');
    writeFileSync(path.join(tmp, 'docs', 'prompts', 'resume-linked.md'),
      '---\ntype: prompt\nstatus: pending\nplan: docs/plans/linked.md\n---\ncontinue linked\n');

    const directResult = run(['use', direct], 'A');
    strictEqual(directResult.status, 0, directResult.stderr);
    const promptResult = run(['use', 'resume-linked'], 'B');
    strictEqual(promptResult.status, 0, promptResult.stderr);
    for (const file of [direct, linked]) {
      const raw = readFileSync(file, 'utf8');
      match(raw, /^status: in-session$/m);
      match(raw, /^updated: \d{4}-\d{2}-\d{2}T/m);
      strictEqual((raw.match(/Started \(active → in-session\)\./g) || []).length, 1);
    }
    const pickupEvents = readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
    strictEqual(pickupEvents.length, 2);
    ok(pickupEvents.every(event => event.oldStatus === 'active' && event.newStatus === 'in-session'));
    const index = readFileSync(path.join(tmp, 'docs', 'README.md'), 'utf8');
    match(index, /direct/);
    match(index, /linked/);
  });
});

describe('taking over an unclaimed in-session plan', () => {
  const warning = /^Took over docs\/plans\/[\w-]+\.md: it was in-session with no claim on this machine\. Another machine's session may hold it; its claim would not show here\.$/m;
  const warnings = stderr => (stderr.match(new RegExp(warning.source, 'gm')) ?? []).length;

  // Made through the CLI rather than hand-written, so the fixture is the state
  // a real command leaves behind: status in-session and no ownership record.
  function unclaimed(name) {
    const draft = path.join(tmp, 'draft.md');
    writeFileSync(draft, `# ${name}\n\nSynthetic body.\n`);
    const created = run(['new', 'plan', name, `@${draft}`, '--status', 'in-session'], 'creator');
    strictEqual(created.status, 0, created.stderr);
    ok(!existsSync(path.join(tmp, '.runlist', 'ownership')), 'new leaves no claim behind');
    const file = path.join(tmp, 'docs', 'plans', `${name}.md`);
    match(readFileSync(file, 'utf8'), /^status: in-session$/m);
    return file;
  }

  for (const [verb, args] of [
    ['use', file => ['use', file]],
    ['set in-session', file => ['set', 'in-session', file]],
  ]) {
    it(`${verb} warns once on stderr and records the claim, so a second session is refused`, () => {
      setup();
      const file = unclaimed('taken');
      const before = readFileSync(file, 'utf8');
      const taken = run(args(file), 'A');
      strictEqual(taken.status, 0, taken.stderr);
      strictEqual(warnings(taken.stderr), 1, taken.stderr);
      match(taken.stderr, /Took over docs\/plans\/taken\.md:/);
      match(taken.stderr, /Started: docs\/plans\/taken\.md \(in-session → in-session\)/);
      ok(!/Took over/.test(taken.stdout), 'the warning stays out of stdout');
      strictEqual(readFileSync(file, 'utf8'), before, 'taking over writes only the claim');

      const record = JSON.parse(readFileSync(ownershipFile(), 'utf8'));
      strictEqual(record.state, 'owned');
      strictEqual(record.sessionId, 'A');

      const refused = run(args(file), 'B');
      ok(refused.status !== 0);
      match(refused.stderr, /busy/i);
      strictEqual(warnings(refused.stderr), 0);
      strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'A');

      const resumed = run(args(file), 'A');
      strictEqual(resumed.status, 0, resumed.stderr);
      strictEqual(warnings(resumed.stderr), 0, 'a resume is not a takeover');
      // The plan bytes are the same across both runs, so the card must be too.
      strictEqual(taken.stdout, resumed.stdout, 'stdout carries nothing extra');
    });
  }

  it('reports adopted in JSON without changing any other field', () => {
    setup();
    const file = unclaimed('json-taken');
    const taken = run(['use', file, '--json'], 'A');
    strictEqual(taken.status, 0, taken.stderr);
    strictEqual(warnings(taken.stderr), 1, 'the warning still reaches stderr');
    const adoptedOutput = JSON.parse(taken.stdout);
    strictEqual(adoptedOutput.adopted, true);

    const resumed = run(['use', file, '--json'], 'A');
    strictEqual(resumed.status, 0, resumed.stderr);
    strictEqual(warnings(resumed.stderr), 0);
    const resumedOutput = JSON.parse(resumed.stdout);
    strictEqual(resumedOutput.adopted, false);
    deepStrictEqual({ ...adoptedOutput, adopted: false }, resumedOutput);
    deepStrictEqual(Object.keys(adoptedOutput), ['path', 'oldStatus', 'newStatus', 'title', 'body', 'card', 'adopted']);

    const started = run(['use', plan('json-started'), '--json'], 'A');
    strictEqual(started.status, 0, started.stderr);
    strictEqual(warnings(started.stderr), 0);
    strictEqual(JSON.parse(started.stdout).adopted, false);
  });

  it('does not warn on a start or a resume', () => {
    setup();
    const file = plan('ordinary');
    const started = run(['use', file], 'A');
    strictEqual(started.status, 0, started.stderr);
    strictEqual(warnings(started.stderr), 0);
    match(started.stderr, /Started: docs\/plans\/ordinary\.md \(active → in-session\)/);
    const again = run(['use', 'docs/plans/ordinary.md'], 'A');
    strictEqual(again.status, 0, again.stderr);
    match(again.stderr, /Already yours: docs\/plans\/ordinary\.md \(in-session\)/);
    ok(!/Started|Took over/.test(again.stderr), again.stderr);
    const resumed = run(['use', file], 'A');
    strictEqual(resumed.status, 0, resumed.stderr);
    strictEqual(warnings(resumed.stderr), 0);
  });

  it('a dry run only previews: no warning, no claim, adopted false', () => {
    setup();
    const file = unclaimed('dry');
    const previewed = run(['use', file, '--dry-run'], 'A');
    strictEqual(previewed.status, 0, previewed.stderr);
    strictEqual(warnings(previewed.stderr), 0);
    match(previewed.stderr, /Would adopt unowned in-session plan: docs\/plans\/dry\.md/);
    const json = run(['use', file, '--dry-run', '--json'], 'A');
    strictEqual(json.status, 0, json.stderr);
    strictEqual(JSON.parse(json.stdout).adopted, false);
    ok(!existsSync(path.join(tmp, '.runlist', 'ownership')));
  });

  // A status pulled from another machine lands on top of whatever record this
  // machine last wrote, and for a plan worked here before that is a released one.
  it('warns when the only record on this machine was already released', () => {
    setup();
    const file = plan('released');
    strictEqual(run(['use', file], 'A').status, 0);
    strictEqual(run(['set', 'active', file], 'A').status, 0);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).state, 'released');
    writeFileSync(file, readFileSync(file, 'utf8').replace('status: active', 'status: in-session'));
    const taken = run(['use', file], 'B');
    strictEqual(taken.status, 0, taken.stderr);
    strictEqual(warnings(taken.stderr), 1, taken.stderr);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'B');
  });

  // These reach the same `adopt` disposition, but a claim exists on this machine,
  // so "no claim on this machine" would be untrue.
  it('stays silent when --force overrides a claim that exists here', () => {
    setup();
    const file = plan('forced');
    strictEqual(run(['use', file], 'A').status, 0);
    const forced = run(['use', file, '--force', '--json'], 'B');
    strictEqual(forced.status, 0, forced.stderr);
    strictEqual(warnings(forced.stderr), 0);
    strictEqual(JSON.parse(forced.stdout).adopted, false);

    writeFileSync(ownershipFile(), '{broken\n');
    const repaired = run(['use', file, '--force', '--json'], 'C');
    strictEqual(repaired.status, 0, repaired.stderr);
    strictEqual(warnings(repaired.stderr), 0);
    strictEqual(JSON.parse(repaired.stdout).adopted, false);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'C');
  });

  it('stays silent when the record here belongs to a session proven dead', async () => {
    setup();
    const file = plan('dead-holder');
    const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    strictEqual(run(['use', file], 'A', { DOTMD_SESSION_PID: String(victim.pid) }).status, 0);
    await new Promise(resolve => { victim.on('exit', resolve); victim.kill('SIGKILL'); });
    const taken = run(['use', file, '--json'], 'B');
    strictEqual(taken.status, 0, taken.stderr);
    strictEqual(warnings(taken.stderr), 0);
    strictEqual(JSON.parse(taken.stdout).adopted, false);
    strictEqual(JSON.parse(readFileSync(ownershipFile(), 'utf8')).sessionId, 'B');
  });

  // The retry after a failed completion reads as this session's own resume, so
  // the first run is the only place the warning can appear.
  it('still warns when a pickup hook fails after the claim committed', () => {
    setup();
    const gate = path.join(tmp, 'hook-gate');
    writeFileSync(path.join(tmp, 'dotmd.config.mjs'), [
      `import { existsSync, writeFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export function onPickup() { if (!existsSync(${JSON.stringify(gate)})) { writeFileSync(${JSON.stringify(gate)}, 'x'); throw new Error('hook failure'); } }`,
      '',
    ].join('\n'));
    const file = unclaimed('hook-fails');
    const first = run(['use', file], 'A');
    ok(first.status !== 0);
    strictEqual(warnings(first.stderr), 1, first.stderr);
    const retry = run(['use', file], 'A');
    strictEqual(retry.status, 0, retry.stderr);
    strictEqual(warnings(retry.stderr), 0);
  });
});

describe('path entry spelling', () => {
  // A coarse clock gives a folder the same times before and after a change.
  it('finds a file added while the folder kept its times', () => {
    const dir = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'runlist-spelling-')));
    const original = { statSync: fs.statSync, readdirSync: fs.readdirSync };
    try {
      writeFileSync(path.join(dir, 'a.md'), 'a');
      const frozen = original.statSync(dir, { bigint: true });
      let listings = 0;
      fs.statSync = (target, ...rest) => (String(target) === dir ? frozen : original.statSync(target, ...rest));
      fs.readdirSync = (target, ...rest) => { if (String(target) === dir) listings++; return original.readdirSync(target, ...rest); };
      syncBuiltinESMExports();
      canonicalizePathEntrySpelling(path.join(dir, 'a.md'));
      writeFileSync(path.join(dir, 'b.md'), 'b');
      canonicalizePathEntrySpelling(path.join(dir, 'b.md'));
      strictEqual(listings, 2, 'the missing name was looked for again');
      canonicalizePathEntrySpelling(path.join(dir, 'b.md'));
      strictEqual(listings, 2, 'and the fresh listing is kept');
    } finally {
      Object.assign(fs, original);
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists each directory again only after it changes', () => {
    // A Windows temp folder can be a short name, which the lookup spells out.
    const dir = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'runlist-spelling-')));
    try {
      writeFileSync(path.join(dir, 'a.md'), 'a');
      const original = fs.readdirSync;
      const listed = [];
      fs.readdirSync = (target, ...rest) => { listed.push(String(target)); return original(target, ...rest); };
      syncBuiltinESMExports();
      try {
        strictEqual(canonicalizePathEntrySpelling(path.join(dir, 'a.md')), path.join(dir, 'a.md'));
        strictEqual(canonicalizePathEntrySpelling(path.join(dir, 'a.md')), path.join(dir, 'a.md'));
        strictEqual(listed.filter(entry => entry === dir).length, 1);
        writeFileSync(path.join(dir, 'b.md'), 'b');
        strictEqual(canonicalizePathEntrySpelling(path.join(dir, 'b.md')), path.join(dir, 'b.md'));
        strictEqual(listed.filter(entry => entry === dir).length, 2);
      } finally {
        fs.readdirSync = original;
        syncBuiltinESMExports();
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
