import { describe, it, afterEach } from 'node:test';
import { strictEqual, ok } from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { isHandoffAsk, isPickupAsk } from '../src/hud.mjs';
import { saveRequests, pickupRequests, silentRequests, relayReport, relayReports, mixedRequests, longRequest } from './fixtures/handoff-phrases.mjs';

let tmpDir;
const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');

function setupProject() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-hud-'));
  spawnSync('git', ['init'], { cwd: tmpDir });
  spawnSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tmpDir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });
  const docsDir = path.join(tmpDir, 'docs');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(path.join(docsDir, 'archived'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';\n`);
  // Pre-stamp the primer marker so the default test setup represents a
  // session that's already seen the teach-once primer. Tests that want to
  // exercise the first-session primer should delete this marker explicitly.
  mkdirSync(path.join(tmpDir, '.runlist'), { recursive: true });
  writeFileSync(path.join(tmpDir, '.runlist', 'primer-shown'), '');
  return docsDir;
}

function writeDoc(docsDir, filename, frontmatter, body = '') {
  const filePath = path.join(docsDir, filename);
  writeFileSync(filePath, `---\n${frontmatter}\n---\n${body}`);
  spawnSync('git', ['add', filePath], { cwd: tmpDir });
  spawnSync('git', ['commit', '-m', `add ${filename}`], { cwd: tmpDir });
  return filePath;
}

function runCli(args, { session = 'sess-A', input, env = {} } = {}) {
  return spawnSync('node', [bin, ...args, '--config', path.join(tmpDir, 'dotmd.config.mjs')], {
    cwd: tmpDir,
    encoding: 'utf8',
    input,
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: session, PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: path.resolve(import.meta.dirname, '..', 'plugins', 'runlist'), OPENCODE: '', OPENCODE_PID: '', ...env },
  });
}

afterEach(() => {
  // A just-exited git child can briefly keep writing under .git/objects on macOS,
  // making recursive removal report ENOTEMPTY. Let Node retry that documented
  // transient instead of turning a clean test run into a release-blocking failure.
  const finishedTmpDir = tmpDir;
  tmpDir = undefined;
  if (finishedTmpDir) {
    rmSync(finishedTmpDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 25,
    });
  }
});

// HUD contract:
//   - stdout emits ONLY signals that carry a direct instruction for this
//     session, plus an introduction until the first handoff: pending prompts
//     (resume one when the user asks) and a durably
//     owned in-session plan (continue / hand off with baton). No command sheet
//     or status list — the skill carries those. Passive state — error counts,
//     journal chatter, refresh notices — stays suppressed; those nudged
//     agents into phantom follow-up work.
//   - `--json` still returns the structured shape (owned/prompts/errors/
//     journal) for any programmatic caller, and skips the human primer
//   - SessionStart is passive: no index healing, hook calls, journaling, or
//     retired slash-command cleanup
describe('runlist hud', () => {
  it('introduces handoffs in a fresh configured repo, without a command sheet', () => {
    setupProject();
    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(r.stdout.includes('[runlist] Handoffs: say "baton"'), r.stdout);
    ok(r.stdout.includes('/runlist:pickup resumes it next time'), r.stdout);
    strictEqual(r.stdout.trim().split('\n').length, 1, r.stdout);
    ok(!/set <status>|Plan statuses/.test(r.stdout), `no command sheet or statuses; got: ${r.stdout}`);
  });

  it('uses Codex wording without a slash command, including the legacy session variable', () => {
    setupProject();
    for (const variable of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID']) {
      const r = runCli(['hud'], { env: {
        RUNLIST_SESSION_ID: '', DOTMD_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '',
        CODEX_THREAD_ID: '', CODEX_SESSION_ID: '',
        CLAUDE_PLUGIN_ROOT: path.resolve(import.meta.dirname, '..', 'plugins', 'runlist-codex'), [variable]: 'codex-sample',
      } });
      strictEqual(r.status, 0, r.stderr);
      ok(r.stdout.includes('the next session lists saved handoffs at start'), r.stdout);
      ok(!r.stdout.includes('say "pick up'), r.stdout);
      ok(!r.stdout.includes('/runlist:pickup'), r.stdout);
    }
  });

  it('offers /pickup only when the plugin ships commands/pickup.md, regardless of session identity', () => {
    setupProject();
    const pluginRoot = path.resolve(import.meta.dirname, '..', 'plugins', 'runlist');
    ok(existsSync(path.join(pluginRoot, 'commands', 'pickup.md')));
    const plugin = runCli(['hud'], { env: { RUNLIST_SESSION_ID: 'explicit-sample', CLAUDE_PLUGIN_ROOT: pluginRoot } });
    ok(plugin.stdout.includes('/runlist:pickup resumes'), plugin.stdout);
    const manual = runCli(['hud'], { env: { CLAUDE_PLUGIN_ROOT: '' } });
    ok(manual.stdout.includes('the next session lists saved handoffs at start'), manual.stdout);
    ok(!manual.stdout.includes('/runlist:pickup'), manual.stdout);
  });

  it('suppresses the intro under OpenCode even with an explicit session override', () => {
    setupProject();
    for (const env of [{ OPENCODE: '1' }, { OPENCODE_PID: '123' }]) {
      const r = runCli(['hud'], { env: { RUNLIST_SESSION_ID: 'opencode:sample', ...env } });
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '', r.stdout);
    }
  });

  it('suppresses the intro for held and archived history in configured prompt directories', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';
      export const archiveDir = 'retired';
      export const templates = { prompt: { dir: 'handoffs', targetRoot: null } };`);
    const dir = path.join(docsDir, 'handoffs');
    mkdirSync(path.join(dir, 'retired'), { recursive: true });
    for (const file of ['held.md', 'retired/old.md']) {
      const filePath = path.join(dir, file);
      writeFileSync(filePath, '---\ntype: prompt\nstatus: held\n---\nSynthetic history.');
      const r = runCli(['hud']);
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '', r.stdout);
      rmSync(filePath);
    }
    ok(runCli(['hud']).stdout.includes('Handoffs:'), 'empty directories are not history');
  });

  it('suppresses the intro when this session owns multiple plans', () => {
    const docsDir = setupProject();
    for (const name of ['one', 'two']) {
      writeDoc(docsDir, `${name}.md`, 'type: plan\nstatus: active\nupdated: 2025-01-01', '# Sample');
      strictEqual(runCli(['use', `docs/${name}.md`]).status, 0);
    }
    ok(!runCli(['hud']).stdout.includes('Handoffs:'), 'multiple owned plans are not a fresh session');
  });

  it('primes a subagent with the read verbs, the guardrails and a child-handoff pointer, bounded', () => {
    setupProject();
    const child = runCli(['hud', '--subagent']);
    strictEqual(child.status, 0, child.stderr);
    ok(child.stdout.includes('runlist show <file> --section "<heading>"'), child.stdout);
    ok(child.stdout.includes('Do NOT: cat/read a docs/prompts/*.md'), child.stdout);
    ok(child.stdout.includes('runlist baton --subagent <task-slug> @<draft-file>'), child.stdout);
    ok(child.stdout.includes('--parent resume-<parent>'), child.stdout);
    ok(child.stdout.includes('preserve its claim'), child.stdout);
    ok(child.stdout.includes('runlist config get promptTracking'), child.stdout);
    ok(!child.stdout.includes('commit a prompt'), child.stdout);
    ok(!child.stdout.includes('Plan statuses'), child.stdout);
    ok(child.stdout.length < 700, `child primer too large: ${child.stdout.length}`);
    const parent = runCli(['hud']);
    strictEqual(parent.status, 0, parent.stderr);
    ok(!parent.stdout.includes('baton --subagent'), parent.stdout);
  });

  it('surfaces custom expanded prompt statuses', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
      export const root = 'docs';
      export const types = { prompt: { statuses: { urgent: { context: 'expanded' }, held: { context: 'listed' }, archived: { context: 'counted', terminal: true, archive: true } } } };
    `);
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeDoc(docsDir, 'prompts/urgent.md', 'type: prompt\nstatus: urgent\ncreated: 2025-01-01', 'act now\n');
    const result = runCli(['hud']);
    strictEqual(result.status, 0, result.stderr);
    ok(result.stdout.includes('1 pending prompt:'), result.stdout);
    ok(!result.stdout.includes('urgent'), `prompts are counted, not named; got: ${result.stdout}`);
  });

  it('surfaces pending prompts as an actionable instruction; passive state stays suppressed', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'p.md', 'type: plan\nstatus: active\nupdated: 2025-01-01\nmodules: [atrium]', '# P\n');
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeDoc(docsDir, 'prompts/x.md', 'type: prompt\nstatus: pending\ncreated: 2025-01-01', 'body\n');
    writeDoc(docsDir, 'broken.md', 'type: plan\nstatus: archived\nupdated: 2025-01-01', '# Broken\n');

    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    // The handoff loop's last link: the next session MUST be told a prompt is
    // queued, or batons rot unconsumed (the 0.50.0 scrub broke this).
    ok(!r.stdout.includes('Handoffs:'), r.stdout);
    ok(/1 pending prompt\b/.test(r.stdout), `stdout must announce the pending prompt; got: ${r.stdout}`);
    ok(r.stdout.includes('runlist use'), `the announcement must name the consume verb; got: ${r.stdout}`);
    ok(r.stdout.includes('`runlist prompts` lists them'), `the line points at the list; got: ${r.stdout}`);
    ok(r.stdout.includes('only when the user asks'), `resuming waits for the user; got: ${r.stdout}`);
    ok(!/consume the oldest \(/.test(r.stdout), `no steering to the oldest; got: ${r.stdout}`);
    // Passive state stays out — these nudged phantom work.
    ok(!/errors:/.test(r.stdout), `stdout must not mention validation errors; got: ${r.stdout}`);
    ok(!r.stdout.includes('run runlist check'), `stdout must not point at check; got: ${r.stdout}`);

    // …and the structured shape still carries the state for programmatic callers.
    const j = JSON.parse(runCli(['hud', '--json']).stdout);
    strictEqual(j.prompts.length, 1, 'pending prompt present in --json');
    ok(j.errors >= 1, 'validation errors present in --json');
  });

  it('announces YOUR in-session plan when durable ownership attributes it to this sid', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'mine.md', 'type: plan\nstatus: active\nupdated: 2025-01-01', '# Mine\n');
    writeDoc(docsDir, 'theirs.md', 'type: plan\nstatus: in-session\nupdated: 2025-01-01', '# Theirs\n');
    const claimed = runCli(['use', 'docs/mine.md'], { session: 'sess-A' });
    strictEqual(claimed.status, 0, claimed.stderr);

    const r = runCli(['hud'], { session: 'sess-A' });
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(!r.stdout.includes('Handoffs:'), r.stdout);
    ok(r.stdout.includes('in-session (yours): docs/mine.md'), `owned plan announced; got: ${r.stdout}`);
    ok(r.stdout.includes('runlist baton'), `handoff verb named; got: ${r.stdout}`);

    // A different session sees no owned line.
    const other = runCli(['hud'], { session: 'sess-B' });
    ok(!other.stdout.includes('in-session (yours)'), `no owned line for an unattributed sid; got: ${other.stdout}`);
  });

  it('stays prompt-silent when nothing is pending', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'p.md', 'type: plan\nstatus: active\nupdated: 2025-01-01\nmodules: [atrium]', '# P\n');
    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(!/\d+ pending prompt/.test(r.stdout), `no pending-prompt line when queue is empty; got: ${r.stdout}`);
    ok(!/in-session \(yours\)/.test(r.stdout), `no owned line without journal attribution; got: ${r.stdout}`);
  });

  it('--json still exposes structured state for programmatic callers', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'p.md', 'type: plan\nstatus: active\nupdated: 2025-01-01\nmodules: [atrium]', '# P\n');

    const r = runCli(['hud', '--json']);
    strictEqual(r.status, 0, `hud --json failed: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    ok(Array.isArray(parsed.prompts), '.prompts is an array');
    strictEqual(typeof parsed.errors, 'number', '.errors is a number');
  });

  it('--json skips the human primer (structured output stays stable)', () => {
    setupProject();
    const r = runCli(['hud', '--json']);
    strictEqual(r.status, 0, `hud --json failed: ${r.stderr}`);
    ok(!r.stdout.includes('runlist:'), 'no primer text in JSON output');
    JSON.parse(r.stdout); // should parse clean
  });

  it('leaves retired generated slash-command files for explicit maintenance', () => {
    setupProject();
    const cmdDir = path.join(tmpDir, '.claude', 'commands');
    mkdirSync(cmdDir, { recursive: true });
    const generatedPath = path.join(cmdDir, 'plans.md');
    const userPath = path.join(cmdDir, 'baton.md');
    writeFileSync(generatedPath, '---\ndescription: x\n---\n<!-- dotmd-generated: 0.0.1 -->\nstale body\n');
    writeFileSync(userPath, '---\ndescription: hand-written\n---\n# no banner\n');

    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(!/slash commands|removed|cleaned/i.test(r.stdout), `cleanup must be silent; got: ${r.stdout}`);

    // HUD is passive. Explicit doctor/init maintenance owns retired cleanup.
    ok(existsSync(generatedPath), 'retired generated file should remain untouched');
    ok(existsSync(userPath), 'hand-authored command must survive');
  });

  it('does not heal the index, invoke config hooks, or journal HUD calls', () => {
    const docsDir = setupProject();
    const validateSentinel = path.join(tmpDir, 'validate-sentinel');
    const transformSentinel = path.join(tmpDir, 'transform-sentinel');
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), [
      `import { writeFileSync } from 'node:fs';`,
      `export const root = 'docs';`,
      `export const journal = true;`,
      `export const index = { path: 'docs/docs.md', startMarker: '<!-- START -->', endMarker: '<!-- END -->' };`,
      `export function validate() { writeFileSync(${JSON.stringify(validateSentinel)}, 'called'); return {}; }`,
      `export function transformDoc(doc) { writeFileSync(${JSON.stringify(transformSentinel)}, 'called'); return doc; }`,
      '',
    ].join('\n'));
    writeDoc(docsDir, 'plan.md', 'type: plan\nstatus: active\nupdated: 2025-01-01', '# Plan\n');
    const indexPath = path.join(docsDir, 'docs.md');
    const staleIndex = '# Docs\n\n<!-- START -->\nold\n<!-- END -->\n';
    writeFileSync(indexPath, staleIndex);

    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeDoc(docsDir, 'prompts/resume-sample.md', 'type: prompt\nstatus: pending\ncreated: 2025-01-01', 'Continue the sample.');
    for (const args of [['hud'], ['hud', '--json'], ['hud', '--prompt-submit']]) {
      const r = runCli(args, { input: JSON.stringify({ prompt: 'pick up where we left off' }), env: { RUNLIST_JOURNAL: '1' } });
      strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
      strictEqual(readFileSync(indexPath, 'utf8'), staleIndex, `${args.join(' ')} left index untouched`);
      if (args.includes('--json')) {
        const output = JSON.parse(r.stdout);
        strictEqual(output.errors, null, 'hook-incomplete HUD validation is not authoritative');
        strictEqual(output.validationPreview.status, 'built-in-only');
        ok(output.validationPreview.skippedHooks.includes('validate'));
        strictEqual(typeof output.builtInErrors, 'number');
      }
    }
    ok(!existsSync(validateSentinel), 'validate hook was not invoked');
    ok(!existsSync(transformSentinel), 'transformDoc hook was not invoked');
    ok(!existsSync(path.join(tmpDir, '.runlist', 'journal.jsonl')), 'HUD did not append a journal entry');
  });

  it('does not touch user-managed slash-command files (no banner)', () => {
    setupProject();
    const cmdDir = path.join(tmpDir, '.claude', 'commands');
    mkdirSync(cmdDir, { recursive: true });
    const customPath = path.join(cmdDir, 'plans.md');
    const original = '# my hand-rolled plans, no dotmd marker\n';
    writeFileSync(customPath, original);

    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(!/slash commands refreshed/.test(r.stdout), `should not announce refresh for user files; got: ${r.stdout}`);
    strictEqual(readFileSync(customPath, 'utf8'), original, 'user file untouched');
  });

  it('survives missing .claude/ directory without erroring', () => {
    setupProject();
    ok(!existsSync(path.join(tmpDir, '.claude')), 'precondition: no .claude/');
    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
  });

  it('--json error count remains parity with `runlist check --json`', () => {
    // Even though stdout no longer prints the error count, the --json shape
    // still surfaces .errors for programmatic callers. Contract: it equals
    // what `dotmd check --json` reports.
    function errorCount(json) { return JSON.parse(json).errors ?? 0; }
    function checkErrorCount(json) { return (JSON.parse(json).errors ?? []).length; }

    const docsDir = setupProject();
    writeDoc(docsDir, 'plan-a.md', 'type: plan\nstatus: active\nupdated: 2025-01-01\nmodules: [atrium]', '# A\n');
    let hudJson = runCli(['hud', '--json']);
    let checkJson = runCli(['check', '--json']);
    strictEqual(errorCount(hudJson.stdout), checkErrorCount(checkJson.stdout), 'clean-repo parity');
    strictEqual(errorCount(hudJson.stdout), 0, 'clean repo: 0 errors');

    writeDoc(docsDir, 'broken.md', 'type: plan\nstatus: archived\nupdated: 2025-01-01', '# Broken\n');
    hudJson = runCli(['hud', '--json']);
    checkJson = runCli(['check', '--json']);
    strictEqual(errorCount(hudJson.stdout), checkErrorCount(checkJson.stdout), 'archive-drift parity');
    ok(errorCount(hudJson.stdout) >= 1, 'archive drift counted');
  });

  it('stdout stays bounded (O(1)) regardless of repo state', () => {
    const docsDir = setupProject();
    for (let i = 0; i < 5; i++) {
      writeDoc(docsDir, `held-${i}.md`, 'type: plan\nstatus: active\nupdated: 2025-01-01', '# held\n');
      runCli(['pickup', `held-${i}.md`]);
    }
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    // The pending-prompt line is a count — never the queue — so output size is
    // independent of how many are pending.
    for (let i = 0; i < 25; i++) {
      writeDoc(docsDir, `prompts/p-${i}.md`, 'type: prompt\nstatus: pending\ncreated: 2025-01-01', 'body\n');
    }
    const r = runCli(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(r.stdout.length < 500, `hud output too large: ${r.stdout.length} bytes\n${r.stdout}`);
    ok(/25 pending prompts/.test(r.stdout), `count announced; got: ${r.stdout}`);
  });

  // The plugin's SessionStart/SubagentStart hooks fire in every repo. In a repo
  // with no dotmd config, the primer is irrelevant noise — hud must stay silent.
  it('is silent in a repo with no dotmd config (primer + subagent)', () => {
    const bare = mkdtempSync(path.join(os.tmpdir(), 'dotmd-nocfg-'));
    try {
      const run = (args) => spawnSync('node', [bin, ...args], { cwd: bare, encoding: 'utf8' });
      const r = run(['hud']);
      strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
      strictEqual(r.stdout, '', `expected silent hud in non-dotmd repo, got: ${r.stdout}`);
      const s = run(['hud', '--subagent']);
      strictEqual(s.status, 0, `hud --subagent failed: ${s.stderr}`);
      strictEqual(s.stdout, '', `expected silent subagent primer in non-dotmd repo, got: ${s.stdout}`);
      // --json still returns a structured shape for programmatic callers.
      const j = run(['hud', '--json']);
      strictEqual(j.status, 0, `hud --json failed: ${j.stderr}`);
      ok(j.stdout.trim().startsWith('{'), `--json should still emit a shape, got: ${j.stdout}`);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

});

// Phase 3 of plan b5: repeat guard offenses in THIS repo surface as one
// teaching line at SessionStart. Threshold 3 hits on one rule in 7 days.
describe('hud misuse recap', () => {
  let logDir;

  function runCliWithLog(args) {
    return spawnSync('node', [bin, ...args, '--config', path.join(tmpDir, 'dotmd.config.mjs')], {
      cwd: tmpDir,
      encoding: 'utf8',
      env: { ...process.env, RUNLIST_ERROR_LOG_DIR: logDir, PATH: process.env.PATH },
    });
  }

  function writeMisuseLog(entries) {
    logDir = path.join(tmpDir, 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(path.join(logDir, 'dotmd-misuse.log'),
      entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  }

  function entry(rule, { repo = tmpDir, daysAgo = 0 } = {}) {
    return {
      schema: 2,
      ts: new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString(),
      repo, rule, decision: 'warn', tool: 'Edit', detail: 'x.md',
    };
  }

  it('surfaces a repeat-offense rule (>=3 hits in 7 days) as one primer line', () => {
    setupProject();
    writeMisuseLog([entry('edit-status'), entry('edit-status', { daysAgo: 1 }), entry('edit-status', { daysAgo: 2 }), entry('cat-prompt')]);
    const r = runCliWithLog(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(r.stdout.includes('tripped edit-status 3×'), `expected recap line, got: ${r.stdout}`);
    ok(r.stdout.includes('runlist set'), `recap should carry the corrective verb, got: ${r.stdout}`);
  });

  it('stays silent under the threshold', () => {
    setupProject();
    writeMisuseLog([entry('edit-status'), entry('edit-status', { daysAgo: 1 })]);
    const r = runCliWithLog(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(!r.stdout.includes('tripped'), `expected no recap under threshold, got: ${r.stdout}`);
  });

  it('ignores hits older than 7 days and hits from other repos', () => {
    setupProject();
    writeMisuseLog([
      entry('edit-status', { daysAgo: 9 }), entry('edit-status', { daysAgo: 10 }), entry('edit-status', { daysAgo: 11 }),
      entry('cat-prompt', { repo: '/somewhere/else' }), entry('cat-prompt', { repo: '/somewhere/else' }), entry('cat-prompt', { repo: '/somewhere/else' }),
    ]);
    const r = runCliWithLog(['hud']);
    strictEqual(r.status, 0, `hud failed: ${r.stderr}`);
    ok(!r.stdout.includes('tripped'), `stale/foreign hits must not recap, got: ${r.stdout}`);
  });

  it('--json carries misuseRecap', () => {
    setupProject();
    writeMisuseLog([entry('cat-prompt'), entry('cat-prompt'), entry('cat-prompt'), entry('cat-prompt')]);
    const j = JSON.parse(runCliWithLog(['hud', '--json']).stdout);
    ok(j.misuseRecap.includes('cat-prompt 4×'), `expected recap in json, got: ${JSON.stringify(j.misuseRecap)}`);
    ok(j.misuseRecap.includes('runlist use'), `expected corrective verb, got: ${JSON.stringify(j.misuseRecap)}`);
  });
});

// UserPromptSubmit: a handoff request gets the exact baton form for this
// session; every other message gets nothing.
describe('runlist hud --prompt-submit', () => {
  const ask = (prompt) => JSON.stringify({ session_id: 'x', prompt });

  it('recognizes session-qualified save requests and keeps ordinary coding talk silent', () => {
    setupProject();
    for (const prompt of [...saveRequests, longRequest]) {
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.status, 0, r.stderr);
      ok(r.stdout.startsWith('[runlist] Baton:'), `${prompt}: ${r.stdout}`);
    }
    for (const prompt of silentRequests) {
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '', prompt);
    }
  });

  it('gives every pickup request a distinct hint for zero, one, and several pending prompts', () => {
    const docsDir = setupProject();
    const dir = path.join(docsDir, 'prompts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'held.md'), '---\ntype: prompt\nstatus: held\n---\nHeld.');
    for (const count of [0, 1, 3, 5, 6]) {
      for (let i = 1; i <= count; i++) {
        writeFileSync(path.join(dir, `sample-${i}.md`), '---\ntype: prompt\nstatus: pending\ncreated: 2025-01-01\n---\nSample.');
      }
      for (const prompt of pickupRequests) {
        const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
        strictEqual(r.status, 0, r.stderr);
        if (!count) { strictEqual(r.stdout, '', prompt); continue; }
        ok(r.stdout.startsWith(`[runlist] Pickup: If the user is asking to resume saved work: ${count} pending prompt`), `${prompt}: ${r.stdout}`);
        ok(r.stdout.includes('`/runlist:pickup` or `runlist use <name>` consumes one'), r.stdout);
        ok(r.stdout.includes('archives the prompt and claims its linked plan'), r.stdout);
        strictEqual(r.stdout.includes('Ask which one'), count > 1, r.stdout);
        strictEqual(r.stdout.includes('docs/prompts/sample-1.md'), count <= 5, r.stdout);
        ok(!r.stdout.includes('held.md'), r.stdout);
        ok(!r.stdout.includes('Baton:'), r.stdout);
      }
    }
    for (const prompt of silentRequests) {
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '', prompt);
    }
    const codex = runCli(['hud', '--prompt-submit'], { input: ask('load my handoff'), env: {
      RUNLIST_SESSION_ID: '', DOTMD_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CODEX_THREAD_ID: 'codex-sample',
      CLAUDE_PLUGIN_ROOT: path.resolve(import.meta.dirname, '..', 'plugins', 'runlist-codex'),
    } });
    ok(codex.stdout.includes('`runlist use <name>` consumes one'), codex.stdout);
    ok(!codex.stdout.includes('/runlist:pickup'), codex.stdout);
  });

  it('prioritizes an explicit save request when both intents match', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'sample.md'), '---\ntype: prompt\nstatus: pending\n---\nSample.');
    for (const prompt of mixedRequests) {
      ok(isHandoffAsk(prompt), prompt);
      ok(isPickupAsk(prompt), prompt);
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.status, 0, r.stderr);
      ok(r.stdout.startsWith('[runlist] Baton:'), r.stdout);
      ok(!r.stdout.includes('Pickup:'), r.stdout);
    }
  });

  it('ignores relays, quoted lines and code for both save and pickup requests', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'sample.md'), '---\ntype: prompt\nstatus: pending\n---\nSample.');
    const ignored = [
      ...['completed', 'failed', 'cancelled', 'running'].map(relayReport),
      ...relayReports,
      '```text\nbaton\nload my handoff\n```',
      '````text\n```\nbaton\nload my handoff\n````',
      '    baton\n    load my handoff',
      '\tbaton\n\tload my handoff',
      '> baton\n  > load my handoff',
      'what does load my handoff do?',
      'how do I pick up where we left off?',
    ];
    for (const prompt of ignored) {
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '', prompt);
    }
    const r = runCli(['hud', '--prompt-submit'], { input: ask('```\nbaton\n```\n' + longRequest) });
    ok(r.stdout.startsWith('[runlist] Baton:'), r.stdout);
  });

  it('matches user requests outside relay spans and drops every paragraph of T3 results', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'sample.md'), '---\ntype: prompt\nstatus: pending\n---\nSample.');
    const cases = [
      ['look at this:\n\nDelegated task a (T) [completed]:\nthen baton', ''],
      ['look at this:\n\nDelegated task a (T) [completed]:\nDone.\n\nthen baton', ''],
      ['Delegated task a (T) [completed]:\nDone.\n\nok baton this', ''],
      ['look at this:\n\nDelegated task a (T) [completed]:\nDone.\n\nDelegated task b (U) [failed]:\nload my handoff', ''],
      ['ok baton this\n\nDelegated task a (T) [completed]:\nload my handoff', 'Baton'],
      ['load my handoff\n\nDelegated task a (T) [completed]:\nthen baton', 'Pickup'],
      ['notification\n\nok baton this', 'Baton'],
      ['<task-notification>then baton</task-notification>', ''],
      ['<task-notification>then baton</task-notification>\n\nload my handoff', 'Pickup'],
      ['baton this\n<task-notification>load my handoff</task-notification>', 'Baton'],
      ['<task-notification id="sample">then baton</task-notification>\n<task-notification>load my handoff</task-notification>', ''],
      ['the message mentions <task-notification>; then baton', 'Baton'],
      ['then ba<task-notification>report</task-notification>ton', ''],
      ['```text\nDelegated task a (T) [completed]:\nload my handoff\n```\nthen baton', 'Baton'],
      ['> Delegated task a (T) [completed]:\n> load my handoff\n\nthen baton', 'Baton'],
      ['[SYSTEM NOTIFICATION] then baton', ''],
    ];
    for (const [prompt, hint] of cases) {
      strictEqual(isHandoffAsk(prompt), hint === 'Baton', prompt);
      strictEqual(isPickupAsk(prompt), hint === 'Pickup', prompt);
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.status, 0, r.stderr);
      if (hint) ok(r.stdout.startsWith(`[runlist] ${hint}:`), `${prompt}: ${r.stdout}`);
      else strictEqual(r.stdout, '', prompt);
    }
  });

  it('names the owned plan and the plan-mode form', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'mine.md', 'type: plan\nstatus: active\nupdated: 2025-01-01', '# Mine\n');
    strictEqual(runCli(['use', 'docs/mine.md']).status, 0);
    const r = runCli(['hud', '--prompt-submit'], { input: ask('baton this and we will pick it up next time') });
    strictEqual(r.status, 0, r.stderr);
    ok(r.stdout.includes('this session owns docs/mine.md'), r.stdout);
    ok(r.stdout.includes('`runlist baton --start`'), r.stdout);
  });

  it('gives the slug form when this session owns no plan', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'theirs.md', 'type: plan\nstatus: in-session\nupdated: 2025-01-01', '# Theirs\n');
    const r = runCli(['hud', '--prompt-submit'], { input: ask('Hand-off now please') });
    strictEqual(r.status, 0, r.stderr);
    ok(r.stdout.includes('this session owns no plan'), r.stdout);
    ok(r.stdout.includes('`runlist baton --start <slug>`'), r.stdout);
    ok(!r.stdout.includes('theirs.md'), 'another session’s in-session plan is not offered');
  });

  it('prints the repo definition of baton in place of the tool steps, with the command form for the session', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';\nexport const templates = { prompt: { baton: 'Baton, in this order:\\n1. Save the full prompt first.\\n2. Bring the owning plan up to date.' } };\n`);
    writeDoc(docsDir, 'mine.md', 'type: plan\nstatus: active\nupdated: 2025-01-01', '# Mine\n');
    strictEqual(runCli(['use', 'docs/mine.md']).status, 0);
    const r = runCli(['hud', '--prompt-submit'], { input: ask('baton') });
    strictEqual(r.status, 0, r.stderr);
    ok(r.stdout.includes('This repo defines baton'), r.stdout);
    ok(r.stdout.includes('2. Bring the owning plan up to date.'), r.stdout);
    ok(r.stdout.includes('`runlist baton --start`'), r.stdout);
    ok(r.stdout.includes('`runlist baton --done --next-step "<next move>"`'), r.stdout);
    ok(!r.stdout.includes('Bring the plan up to date after saving'), `the tool's own steps give way to the repo's: ${r.stdout}`);
  });

  it('keeps the tool steps for a repo without a definition', () => {
    setupProject();
    const r = runCli(['hud', '--prompt-submit'], { input: ask('baton now') });
    strictEqual(r.status, 0, r.stderr);
    ok(r.stdout.includes('writes a draft from the project\'s template'), r.stdout);
    ok(!r.stdout.includes('This repo defines baton'), r.stdout);
  });

  it('fires on a request for a baton and stays silent on a question about one', () => {
    setupProject();
    const requests = ['baton', 'baton this', 'baton now', 'do a baton', 'baton and commit the plans', 'ok, baton', 'fix the test, then baton', 'can you baton this?', 'why did that fail? baton now'];
    const questions = ['what is the deal with the baton?', 'why does baton print the name first', 'why does baton...', 'is baton broken?', 'baton prints its name first, fix that', 'how does the hand off work?'];
    for (const prompt of requests) {
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      ok(r.stdout.includes('[runlist] Baton:'), `expected the hint for ${JSON.stringify(prompt)}; got: ${r.stdout}`);
    }
    for (const prompt of questions) {
      const r = runCli(['hud', '--prompt-submit'], { input: ask(prompt) });
      strictEqual(r.stdout, '', `expected silence for ${JSON.stringify(prompt)}`);
    }
  });

  it('is silent for a background agent report that names its handoff file', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'mine.md', 'type: plan\nstatus: active\nupdated: 2025-01-01', '# Mine\n');
    strictEqual(runCli(['use', 'docs/mine.md']).status, 0);
    const report = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<status>completed</status>\n'
      + '<result>Stopped at the context budget. The handoff is at scratch/b07-handoff.md.</result>\n</task-notification>\n</system-reminder>';
    const r = runCli(['hud', '--prompt-submit'], { input: ask(report) });
    strictEqual(r.status, 0, r.stderr);
    strictEqual(r.stdout, '', r.stdout);
  });

  it('is silent for an unrelated message, bad input, and outside a runlist repo', () => {
    setupProject();
    for (const input of [ask('fix the flaky test'), ask('the batons are in the drawer'), 'not json', '']) {
      const r = runCli(['hud', '--prompt-submit'], { input });
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '', `expected silence for ${input}`);
    }
    const bare = mkdtempSync(path.join(os.tmpdir(), 'dotmd-hud-bare-'));
    try {
      // An explicit save there is asked about once (test/handoffs-mode.test.mjs).
      const r = spawnSync('node', [bin, 'hud', '--prompt-submit'], { cwd: bare, encoding: 'utf8', input: ask('pick up where we left off') });
      strictEqual(r.status, 0, r.stderr);
      strictEqual(r.stdout, '');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('hud pending prompts without the index', () => {
  it('lists only actionable prompts outside the archive, oldest first', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts', 'archived'), { recursive: true });
    writeDoc(docsDir, 'prompts/newer.md', 'type: prompt\nstatus: pending\ncreated: 2025-02-01', 'b\n');
    writeDoc(docsDir, 'prompts/older.md', 'type: prompt\nstatus: pending\ncreated: 2025-01-01', 'a\n');
    writeDoc(docsDir, 'prompts/parked.md', 'type: prompt\nstatus: held\ncreated: 2024-01-01', 'c\n');
    writeDoc(docsDir, 'prompts/archived/gone.md', 'type: prompt\nstatus: pending\ncreated: 2024-01-01', 'd\n');
    writeDoc(docsDir, 'prompts/not-a-prompt.md', 'type: doc\nstatus: active\ncreated: 2024-01-01', 'e\n');
    const r = runCli(['hud']);
    strictEqual(r.status, 0, r.stderr);
    ok(r.stdout.includes('2 pending prompts'), r.stdout);
    const j = JSON.parse(runCli(['hud', '--json']).stdout);
    strictEqual(JSON.stringify(j.prompts), JSON.stringify(['docs/prompts/older.md', 'docs/prompts/newer.md']));
  });
});

describe('hud dead claims', () => {
  it('names a plan claimed by a session that is gone, with the command that releases it', async () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'plans'), { recursive: true });
    writeDoc(docsDir, 'plans/wedged.md', 'type: plan\nstatus: active\ntitle: wedged\nupdated: 2025-01-01T00:00:00Z\ncurrent_state: testing', '# wedged\n\n## Version History\n\n- **2025-01-01T00:00:00Z** Created.\n');

    const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    const claim = spawnSync('node', [bin, 'use', 'docs/plans/wedged.md', '--config', path.join(tmpDir, 'dotmd.config.mjs')], {
      cwd: tmpDir, encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', CLAUDE_CODE_SESSION_ID: 'gone', DOTMD_SESSION_PID: String(victim.pid) },
    });
    strictEqual(claim.status, 0, claim.stderr);

    ok(!runCli(['hud']).stdout.includes('claimed by a session that is gone'), 'a live owner is not reported');

    await new Promise(resolve => { victim.on('exit', resolve); victim.kill('SIGKILL'); });

    const text = runCli(['hud']).stdout;
    ok(text.includes('1 plan is claimed by a session that is gone (docs/plans/wedged.md)'), text);
    ok(text.includes('runlist doctor --claims --apply'), text);
    const j = JSON.parse(runCli(['hud', '--json']).stdout);
    strictEqual(j.deadClaims.length, 1);
    strictEqual(j.deadClaims[0].plan, 'docs/plans/wedged.md');
  });
});

describe('handoff phrase classification', () => {
  for (const [label, phrases] of [['SAVE', saveRequests], ['PICKUP', pickupRequests], ['silent', [...silentRequests, ...relayReports]]]) {
    it(`classifies ${label} phrases, including uppercase and curly apostrophes`, () => {
      for (const phrase of phrases) {
        for (const text of [phrase, phrase.toUpperCase(), phrase.replaceAll("'", '’')]) {
          strictEqual(isHandoffAsk(text), label === 'SAVE', text);
          strictEqual(isPickupAsk(text), label === 'PICKUP', text);
        }
      }
    });
  }
});
