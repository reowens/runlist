import { describe, it, beforeEach, afterEach } from 'node:test';
import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
let tmpDir;

function run(args, opts = {}) {
  return spawnSync('node', [BIN, ...args], {
    cwd: tmpDir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    ...opts,
  });
}

function setupProject() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-int-'));

  spawnSync('git', ['init'], { cwd: tmpDir });
  spawnSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tmpDir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });

  const docsDir = path.join(tmpDir, 'docs');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(path.join(docsDir, 'archived'), { recursive: true });

  writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
    export const root = 'docs';
  `);

  return docsDir;
}

function writeDoc(docsDir, filename, fm, body = '') {
  const p = path.join(docsDir, filename);
  writeFileSync(p, `---\n${fm}\n---\n${body}`);
  spawnSync('git', ['add', p], { cwd: tmpDir });
  spawnSync('git', ['commit', '-m', `add ${filename}`], { cwd: tmpDir });
  return p;
}

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('CLI integration', () => {
  it('--version prints version', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-ver-'));
    const result = run(['--version']);
    ok(/^\d+\.\d+\.\d+/.test(result.stdout.trim()), `got: ${result.stdout}`);
  });

  it('--help prints a terse top-level usage with a pointer to the full list', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-help-'));
    const result = run(['--help']);
    ok(result.stdout.includes('Common commands:'), 'has Common commands section');
    ok(result.stdout.includes('prompts'), 'top-level help surfaces prompt queue commands');
    ok(result.stdout.includes('show <file>'), 'top-level help surfaces read-only plan inspection');
    ok(result.stdout.includes('runlist help all'), 'points at full command list');
    // Keep the top-level terse — full categorized list lives under `help all`.
    ok(result.stdout.split('\n').length < 30,
      `top-level --help should stay under 30 lines; got ${result.stdout.split('\n').length}`);
  });

  it('help all prints the full categorized command list', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-help-all-'));
    const result = run(['help', 'all']);
    strictEqual(result.status, 0);
    ok(result.stdout.includes('View & Query:'), 'has View & Query section');
    ok(result.stdout.includes('Analyze:'), 'has Analyze section');
    ok(result.stdout.includes('Lifecycle:'), 'has Lifecycle section');
    ok(result.stdout.includes('use <file>'), 'lists use lifecycle verb');
    ok(result.stdout.includes('set <status>'), 'lists set lifecycle verb');
    ok(result.stdout.includes('archive <file>'), 'lists archive lifecycle verb');
  });

  it('help statuses prints full status vocabulary', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-help-statuses-'));
    const result = run(['help', 'statuses']);
    strictEqual(result.status, 0);
    ok(result.stdout.includes('plan statuses'), 'mentions plan statuses');
    ok(result.stdout.includes('doc statuses'), 'mentions doc statuses');
    ok(result.stdout.includes('prompt statuses'), 'mentions prompt statuses');
    ok(result.stdout.includes('queued-after'), 'covers full plan vocab');
    ok(result.stdout.includes('archived'), 'covers full prompt vocab');
    ok(result.stdout.includes('Canonical transitions'), 'shows transitions');
  });

  it('help with unknown topic exits non-zero and lists available topics', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-help-bad-'));
    const result = run(['help', 'nonexistent']);
    strictEqual(result.status, 1);
    ok(result.stderr.includes('Unknown help topic'), 'reports unknown topic');
    ok(result.stderr.includes('statuses'), 'lists statuses as available');
  });

  it('focused help is bounded and leaves plans, prompts and repository state untouched', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'plans'));
    mkdirSync(path.join(docsDir, 'prompts'));
    const plan = path.join(docsDir, 'plans', 'example.md');
    const prompt = path.join(docsDir, 'prompts', 'resume-example.md');
    const planBody = '---\ntype: plan\nstatus: active\n---\n# Example\n';
    const promptBody = '---\ntype: prompt\nstatus: pending\nplan: ../plans/example.md\n---\nResume\n';
    writeFileSync(plan, planBody);
    writeFileSync(prompt, promptBody);
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';
export function validate() { throw new Error('help must not validate'); }
export function transformDoc() { throw new Error('help must not transform'); }
export const templates = { plan: { body() { throw new Error('help must not render'); } } };
`);
    const before = readdirSync(tmpDir, { recursive: true }).sort();
    const cases = [
      [['new', 'plan'], 'runlist new plan <slug> @<draft-file>'],
      [['new', 'doc'], 'runlist new doc <slug> @<draft-file>'],
      [['new', 'prompt'], 'runlist new prompt <slug> @<draft-file>'],
      [['prompts', 'show', 'resume-example'], 'without consuming'],
      [['baton', '--subagent', 'example', '@/missing-draft.md'], 'preserve the parent'],
      [['baton', '--subagent', '--template'], 'without saving'],
    ];
    for (const [args, expected] of cases) {
      const result = run([...args, '--help']);
      strictEqual(result.status, 0, result.stderr);
      ok(result.stdout.includes(expected), result.stdout);
      ok(result.stdout.split('\n').length <= 30, result.stdout);
      ok(Buffer.byteLength(result.stdout) <= 4096, result.stdout);
    }
    strictEqual(readFileSync(plan, 'utf8'), planBody);
    strictEqual(readFileSync(prompt, 'utf8'), promptBody);
    deepStrictEqual(readdirSync(tmpDir, { recursive: true }).sort(), before);
    ok(!existsSync(path.join(tmpDir, '.runlist')));
  });

  it('focused help resolves aliases and skips option values when choosing a form', () => {
    setupProject();
    const config = path.join(tmpDir, 'dotmd.config.mjs');
    const canonicalBin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
    const canonical = spawnSync(process.execPath, [canonicalBin, 'prompts', 'show', '--help'], {
      cwd: tmpDir, encoding: 'utf8', env: process.env,
    });
    const alias = run(['--config', config, 'prompt', 'peek', '-h']);
    strictEqual(alias.status, 0, alias.stderr);
    strictEqual(alias.stdout, canonical.stdout);
    const reordered = run(['new', '--title', 'prompt', '--root', 'docs', 'doc', '--config', config, '-h']);
    strictEqual(reordered.status, 0, reordered.stderr);
    ok(reordered.stdout.startsWith('runlist new doc <slug>'), reordered.stdout);
    for (const args of [['new', 'custom-type'], ['prompts', 'nonexistent'], ['baton', '--note', '--subagent']]) {
      const fallback = run([...args, '--help']);
      strictEqual(fallback.status, 0, fallback.stderr);
      ok(fallback.stdout.startsWith('No focused help for this request; showing complete'), fallback.stdout);
    }
  });

  it('focused help remains available with broken repository configuration', () => {
    setupProject();
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), "throw new Error('broken config');\n");
    for (const args of [['new', 'plan'], ['prompts', 'show'], ['baton', '--subagent']]) {
      const result = run([...args, '--help']);
      strictEqual(result.status, 0, result.stderr);
      ok(result.stdout.startsWith(`runlist ${args[0]}`), result.stdout);
    }
  });

  it('list shows docs grouped by status', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'alpha.md', `status: active\nupdated: ${today}`, '# Alpha\n> Summary A\n');
    writeDoc(docsDir, 'beta.md', `status: planned\nupdated: ${today}`, '# Beta\n> Summary B\n');

    const result = run(['overview']);
    ok(result.stdout.includes('Alpha'), 'shows Alpha');
    ok(result.stdout.includes('Beta'), 'shows Beta');
  });

  it('json outputs valid JSON', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'doc.md', `status: active\nupdated: ${today}\ntitle: Test Doc`, '# Test Doc\n');

    const result = run(['json']);
    const parsed = JSON.parse(result.stdout);
    ok(parsed.docs.length > 0, 'has docs');
    strictEqual(parsed.docs[0].title, 'Test Doc');
    strictEqual(parsed.docs[0].status, 'active');
  });

  it('check reports errors for missing status', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'bad.md', 'updated: 2025-01-01', '# Bad Doc\n');

    const result = run(['check']);
    ok(result.stdout.includes('Missing frontmatter `status`'), 'reports missing status');
  });

  it('check with positional paths reports only issues from that scope', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'good.md', `status: active\nupdated: ${today}\ntitle: Good\nsummary: A valid doc\ncurrent_state: All good\nnext_step: Keep going`, '# Good\n');
    writeDoc(docsDir, 'bad.md', `status: active\nupdated: ${today}\nrelated_plans:\n  - missing.md`, '# Bad\n');

    const scoped = run(['check', 'docs/good.md']);
    strictEqual(scoped.status, 0, `scoped check should ignore unrelated errors. stdout: ${scoped.stdout}`);
    ok(scoped.stdout.includes('docs scanned: 1'), 'only scans the selected doc');
    ok(!scoped.stdout.includes('missing.md'), 'does not print unrelated errors');

    const full = run(['check']);
    strictEqual(full.status, 1, 'full check still fails on unrelated bad doc');
    ok(full.stdout.includes('missing.md'), 'full check reports the bad ref');
  });

  it('check passes for valid doc', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'good.md', `status: active\nupdated: ${today}\ntitle: Good\nsummary: A valid doc\ncurrent_state: All good\nnext_step: Keep going`, '# Good\n');

    const result = run(['check']);
    ok(result.stdout.includes('0') || result.stdout.includes('No issues') || result.stdout.includes('passed'), `check output: ${result.stdout}`);
  });

  it('query --status filters correctly', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'a.md', `status: active\nupdated: ${today}\ntitle: Active One`, '# Active One\n');
    writeDoc(docsDir, 'p.md', `status: planned\nupdated: ${today}\ntitle: Planned One`, '# Planned One\n');

    const result = run(['query', '--status', 'planned', '--all']);
    ok(result.stdout.includes('Planned One'), 'shows planned doc');
    ok(!result.stdout.includes('Active One'), 'hides active doc');
  });

  it('unknown flags on query-backed commands exit non-zero', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'a.md', `type: plan\nstatus: active\nupdated: ${today}\ntitle: Active One`, '# Active One\n');

    const result = run(['plans', '--zzznotaflag']);
    strictEqual(result.status, 1);
    ok(result.stderr.includes('Unknown flag'), `expected unknown flag error, got:\n${result.stderr}`);
  });

  it('rejects unknown flags, missing values, and extra positionals centrally', () => {
    setupProject();
    const unknown = run(['health', '--wat']);
    strictEqual(unknown.status, 1);
    ok(unknown.stderr.includes('Unknown flag'), unknown.stderr);

    const missing = run(['summary', 'doc', '--model']);
    strictEqual(missing.status, 1);
    ok(missing.stderr.includes('Missing value'), missing.stderr);

    const extra = run(['health', 'extra']);
    strictEqual(extra.status, 1);
    ok(extra.stderr.includes('Usage:'), extra.stderr);
  });

  it('unknown command help fails instead of falling back to top-level help', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-help-unknown-command-'));
    const result = run(['wat-command', '--help']);
    strictEqual(result.status, 1);
    ok(result.stderr.includes('Unknown command'), result.stderr);
  });

  it('generates baseline help for schema commands without hand-authored prose', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-help-schema-'));
    const roadmap = run(['roadmap', '--help']);
    strictEqual(roadmap.status, 0, roadmap.stderr);
    ok(roadmap.stdout.includes('runlist roadmap next [hub]'), roadmap.stdout);
    const use = run(['use', '--help']);
    strictEqual(use.status, 0, use.stderr);
    ok(use.stdout.includes('runlist use [file]'), use.stdout);
  });

  it('context outputs briefing', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'ctx.md', `status: active\nupdated: ${today}\ntitle: Context Doc\nnext_step: Do the thing`, '# Context Doc\n');

    const result = run(['context']);
    ok(result.stdout.includes('BRIEFING'), 'outputs briefing header');
  });

  it('briefing headline counts live plans first, archived in parentheses', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'open.md', 'type: plan\nstatus: active\nupdated: 2025-01-01\ntitle: Open', '# Open\n');
    mkdirSync(path.join(docsDir, 'archived'), { recursive: true });
    writeDoc(docsDir, path.join('archived', 'done.md'), 'type: plan\nstatus: archived\nupdated: 2025-01-01\ntitle: Done', '# Done\n');

    const result = run(['briefing']);
    strictEqual(result.status, 0, result.stderr);
    ok(result.stdout.includes('1 live plans (1 archived): 1 active'), `headline counts live first; got: ${result.stdout.split('\n')[0]}`);
    ok(!/^\d+ plans:/.test(result.stdout), 'old all-plans headline gone');
  });

  it('briefing headline reads `0 live plans` when everything is archived', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'archived'), { recursive: true });
    writeDoc(docsDir, path.join('archived', 'done.md'), 'type: plan\nstatus: archived\nupdated: 2025-01-01\ntitle: Done', '# Done\n');

    const result = run(['briefing']);
    strictEqual(result.status, 0, result.stderr);
    ok(result.stdout.includes('0 live plans (1 archived)'), `got: ${result.stdout.split('\n')[0]}`);
  });

  it('briefing focus follows configured expanded plan statuses', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'partial.md', 'type: plan\nstatus: partial\nupdated: 2025-01-01\ntitle: Partial\nnext_step: Spawn successor', '# Partial\n');
    const result = run(['briefing']);
    strictEqual(result.status, 0, result.stderr);
    ok(result.stdout.includes('> partial (partial) next: Spawn successor'), result.stdout);
  });

  it('context --json --compact emits bounded agent context instead of docsByType', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'ctx.md', `type: plan\nstatus: active\nupdated: ${today}\ntitle: Context Doc\ncurrent_state: Working\nnext_step: Do the thing`, '# Context Doc\n');

    const result = run(['context', '--json', '--compact']);
    strictEqual(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    strictEqual(parsed.schema.name, 'dotmd.agent-context');
    strictEqual(parsed.schema.version, 1);
    ok(parsed.counts.byStatus, 'has counts');
    strictEqual(parsed.plans.focus.total, 1, 'has bounded focus list');
    strictEqual(parsed.plans.focus.shown, 1);
    strictEqual(parsed.plans.focus.truncated, false);
    ok(!('docsByType' in parsed), 'does not dump full docsByType');
  });

  it('agent-context is an alias for compact context JSON', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'ctx.md', `type: plan\nstatus: active\nupdated: ${today}\ntitle: Context Doc\ncurrent_state: Working\nnext_step: Do the thing`, '# Context Doc\n');

    const result = run(['agent-context']);
    strictEqual(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    ok(parsed.plans.focus.items[0].path.endsWith('ctx.md'), 'returns compact plan item');
    const compact = JSON.parse(run(['context', '--json', '--compact']).stdout);
    delete parsed.generatedAt;
    delete compact.generatedAt;
    deepStrictEqual(parsed, compact, 'both commands use the same V1 builder');
  });

  it('--verbose prints config details and doc count', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'v.md', `status: active\nupdated: ${today}`, '# Verbose Doc\n');

    const result = run(['overview', '--verbose']);
    // --verbose is also the list verbose flag; test the dedicated --verbose flag with json
    const result2 = run(['json', '--verbose']);
    ok(result2.stderr.includes('Config:'), 'shows config path');
    ok(result2.stderr.includes('Docs root:'), 'shows docs root');
    ok(result2.stderr.includes('Repo root:'), 'shows repo root');
    ok(result2.stderr.includes('Docs found:'), 'shows doc count');
  });

  it('warns when no config found', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-noconf-'));
    // No config file, no .git — just an empty dir
    const result = run(['json']);
    ok(result.stderr.includes('No runlist config found'), 'shows no-config warning');
  });

  it('focus shows docs for a specific status', () => {
    const docsDir = setupProject();
    const today = new Date().toISOString().slice(0, 10);
    writeDoc(docsDir, 'f.md', `status: ready\nupdated: ${today}\ntitle: Ready Doc\ncurrent_state: Waiting`, '# Ready Doc\n');

    const result = run(['focus', 'ready']);
    ok(result.stdout.includes('Ready Doc'), 'shows the ready doc');
    ok(result.stdout.includes('READY'), 'shows status header');
  });
});

describe('runlist set asked to change a frontmatter field', () => {
  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('points a positional next_step at the flags and leaves the file alone', () => {
    const docsDir = setupProject();
    const file = writeDoc(docsDir, 'field.md', 'type: plan\nstatus: active\nnext_step: First', '# Field\n');
    const before = readFileSync(file, 'utf8');
    for (const args of [
      ['set', 'docs/field.md', 'next_step', 'Second'],
      ['set', 'docs/field.md', 'next_step=Second'],
      ['set', 'next_step=Second', 'docs/field.md'],
    ]) {
      const result = run(args);
      strictEqual(result.status, 1);
      ok(result.stderr.includes('runlist set <file> --next-step'), result.stderr);
      ok(result.stderr.includes('baton --done --next-step'), result.stderr);
    }
    strictEqual(readFileSync(file, 'utf8'), before);
    ok(run(['set', '--help']).stdout.includes('--next-step "<text>"   Write next_step'));
  });

  it('writes next_step and current_state in place, with or without a status change', () => {
    const docsDir = setupProject();
    const file = writeDoc(docsDir, 'field.md', 'type: plan\nstatus: active\nnext_step: >\n  First\n  and more\ncurrent_state: Old', '# Field\n');
    const env = { ...process.env, NO_COLOR: '1', RUNLIST_SESSION_ID: 'writer' };

    const inPlace = run(['set', 'field', '--next-step', 'Second: fit the hinge', '--current-state', 'Frame built'], { env });
    strictEqual(inPlace.status, 0, inPlace.stderr);
    let text = readFileSync(file, 'utf8');
    ok(text.includes('status: active\n'), text);
    ok(text.includes('next_step: >\n  Second: fit the hinge\ncurrent_state: >\n  Frame built\n'), text);
    ok(!text.includes('and more'), text);

    const withStatus = run(['set', 'paused', 'field', '--next-step', 'Third'], { env });
    strictEqual(withStatus.status, 0, withStatus.stderr);
    text = readFileSync(file, 'utf8');
    ok(text.includes('status: paused\n') && text.includes('next_step: >\n  Third\n'), text);

    const sameStatus = run(['set', 'paused', 'field', '--next-step', 'Fourth'], { env });
    strictEqual(sameStatus.status, 0, sameStatus.stderr);
    ok(readFileSync(file, 'utf8').includes('next_step: >\n  Fourth\n'));

    const before = readFileSync(file, 'utf8');
    const preview = run(['set', 'field', '--next-step', 'Fifth', '--dry-run'], { env });
    strictEqual(preview.status, 0, preview.stderr);
    ok(preview.stdout.includes('Would write next_step: Fifth'), preview.stdout);
    for (const args of [
      ['set', 'field', '--next-step', 'x'.repeat(801)],
      ['set', 'field', '--next-step', 'one\ntwo'],
      ['set', 'archived', 'field', '--next-step', 'Done'],
      ['set', 'in-session', 'field', '--next-step', 'Go'],
    ]) {
      const refused = run(args, { env });
      strictEqual(refused.status, 1, `${args.join(' ')} should be refused`);
    }
    strictEqual(readFileSync(file, 'utf8'), before);
  });

  it('keeps a claim through a field write and refuses another session the same way a status change is refused', () => {
    const docsDir = setupProject();
    const file = writeDoc(docsDir, 'held.md', 'type: plan\nstatus: active\nnext_step: First', '# Held\n');
    const as = session => ({ env: { ...process.env, NO_COLOR: '1', RUNLIST_SESSION_ID: session } });
    strictEqual(run(['set', 'in-session', 'held'], as('owner')).status, 0);

    const own = run(['set', 'held', '--next-step', 'Second'], as('owner'));
    strictEqual(own.status, 0, own.stderr);
    ok(readFileSync(file, 'utf8').includes('status: in-session\n'));

    const before = readFileSync(file, 'utf8');
    for (const args of [['set', 'held', '--next-step', 'Peer'], ['set', 'active', 'held', '--next-step', 'Peer']]) {
      const peer = run(args, as('peer'));
      strictEqual(peer.status, 1);
      ok(peer.stderr.includes('busy in another session'), peer.stderr);
    }
    strictEqual(readFileSync(file, 'utf8'), before);
  });

  it('says the status comes first when the arguments are swapped', () => {
    const docsDir = setupProject();
    writeDoc(docsDir, 'order.md', 'type: plan\nstatus: active', '# Order\n');
    const swapped = run(['set', 'order', 'paused']);
    strictEqual(swapped.status, 1);
    ok(swapped.stderr.includes('The status comes first: runlist set paused order'), swapped.stderr);
  });
});
