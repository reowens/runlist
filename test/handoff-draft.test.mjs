import { describe, it, beforeEach, afterEach } from 'node:test';
import { ok, strictEqual, deepStrictEqual, match } from 'node:assert';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HANDOFF_TEMPLATES, HANDOFFS_ONLY_LINES } from '../src/prompt-handoff.mjs';
import { handoffNext, handoffPlan, renderResumeTemplate } from '../src/handoff-draft.mjs';

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let dir;

const file = (...parts) => path.join(dir, ...parts);
const prompts = () => readdirSync(file('docs/prompts')).filter(name => name.endsWith('.md')).sort();
const read = name => readFileSync(file('docs/prompts', `${name}.md`), 'utf8');

function run(args, { cwd = dir, sid } = {}) {
  return spawnSync('node', [bin, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...(sid ? { CLAUDE_CODE_SESSION_ID: sid } : {}) } });
}
function good(result) { strictEqual(result.status, 0, result.stderr + result.stdout); return result; }
function refused(result, pattern) { ok(result.status !== 0, result.stdout); match(result.stderr, pattern); return result; }

function plan(name, extra = 'next_step: "Wire the retry path."\n') {
  writeFileSync(file('docs/plans', `${name}.md`), `---\ntype: plan\nstatus: active\ntitle: ${name}\n${extra}---\n# ${name}\n`);
}
function waiting(name, body, fields = '') {
  writeFileSync(file('docs/prompts', `${name}.md`), `---\ntype: prompt\nstatus: pending\ncreated: 2025-01-01T08:00:00Z\nupdated: 2025-01-02T08:00:00Z\n${fields}---\n${body}\n`);
}
function start(...args) {
  const out = JSON.parse(good(run(['baton', '--start', ...args, '--json'])).stdout);
  return { ...out, text: readFileSync(out.draft, 'utf8') };
}
// What an agent does: something under every heading and field, the older text gone.
function fill(draft, { next = 'Ship it.', planLine } = {}) {
  let text = readFileSync(draft, 'utf8').replace(/\n<!-- runlist: older handoff below[\s\S]*$/, '\n');
  text = text.replace(/^# *(?:<!--.*-->)?$/m, '# Checkout totals').replace(/^Next:.*$/m, `Next: ${next}`)
    .replace(/^(## .+)$/gm, '$1\n\nNone.');
  if (planLine !== undefined) text = text.replace(/^Plan:.*$/m, `Plan: ${planLine}`);
  writeFileSync(draft, text);
}
const saveWith = out => run(out.save.replace(/^runlist /, '').split(' ').map(arg => arg.replace(/^'|'$/g, '')));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'runlist-start-')));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  for (const [key, value] of [['user.email', 'test@test.com'], ['user.name', 'Test']]) spawnSync('git', ['config', key, value], { cwd: dir });
  mkdirSync(file('docs/prompts'), { recursive: true });
  mkdirSync(file('docs/plans'), { recursive: true });
  writeFileSync(file('runlist.config.mjs'), "export const root = 'docs';\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('runlist baton --start', () => {
  it('writes a draft with the plan and its next step, and changes nothing else', () => {
    plan('checkout');
    const before = readFileSync(file('docs/plans/checkout.md'), 'utf8');
    const out = start('docs/plans/checkout.md');
    match(out.text, /^Plan: docs\/plans\/checkout\.md$/m);
    match(out.text, /Wire the retry path\./);
    ok(!out.text.includes('{{'), out.text);
    strictEqual(readFileSync(file('docs/plans/checkout.md'), 'utf8'), before);
    deepStrictEqual(prompts(), []);
    ok(out.draft.startsWith(file('.runlist/drafts/')), out.draft);
    ok(!spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout.includes('.runlist'), 'Git ignores the draft');
  });

  it('names what is blank, keeps the draft, then saves it without the hints and removes it', () => {
    const out = start('totals');
    const early = refused(saveWith(out), /Nothing saved: .*Next.*Waiting on the user.* are blank/s);
    ok(early.stderr.includes(out.draft));
    ok(existsSync(out.draft));
    deepStrictEqual(prompts(), []);
    fill(out.draft, { planLine: 'None' });
    good(saveWith(out));
    const saved = read('resume-totals');
    match(saved, /^Next: Ship it\.$/m);
    ok(!saved.includes('<!--'), saved);
    ok(!existsSync(path.dirname(out.draft)), 'the saved draft is gone');
  });

  it('keeps the draft on a dry run', () => {
    const out = start('totals');
    fill(out.draft, { planLine: 'None' });
    good(run(['baton', 'totals', `@${out.draft}`, '--dry-run']));
    ok(existsSync(out.draft));
    deepStrictEqual(prompts(), []);
  });

  it('puts the waiting handoff at the end, refuses until it is dealt with, and keeps the start date', () => {
    waiting('resume-totals', '# Totals\n\nOld open item: the refund check.');
    const out = start('totals');
    match(out.save, / --replace$/);
    match(out.text, /older handoff below[\s\S]*Old open item: the refund check\./);
    const whole = readFileSync(out.draft, 'utf8');
    refused(saveWith(out), /older handoff's text is still at the end/);
    writeFileSync(out.draft, whole.replace(/<!-- runlist: older.*-->\n/, ''));
    refused(saveWith(out), /older handoff's text is still at the end/);
    writeFileSync(out.draft, whole);
    fill(out.draft, { planLine: 'None' });
    good(saveWith(out));
    deepStrictEqual(prompts(), ['resume-totals.md']);
    const saved = read('resume-totals');
    match(saved, /^created: "?2025-01-01T08:00:00Z"?$/m);
    ok(!/^updated: "?2025-01-02/m.test(saved), saved);
    match(readFileSync(file('docs/prompts/archived/resume-totals.md'), 'utf8'), /Old open item/);
  });

  it('follows the project template with nothing to reinstall', () => {
    const { source } = HANDOFF_TEMPLATES['handoff:resume'];
    writeFileSync(file('runlist.templates.json'), JSON.stringify({ version: 1, templates: { 'handoff:resume': { source: `${source.trimEnd()}\n\n## On their mind\n\n<!-- What they care about. -->\n` } } }));
    const out = start('totals');
    match(out.text, /^## On their mind$/m);
    fill(out.draft, { planLine: 'None' });
    writeFileSync(out.draft, readFileSync(out.draft, 'utf8').replace(/## On their mind\n\nNone\./, '## On their mind\n'));
    refused(saveWith(out), /On their mind is blank/);
  });

  it('refreshes a handoff linked to a plan by the plan, even when started by name', () => {
    plan('checkout');
    waiting('resume-payments', '# Payments', 'plan: ../plans/checkout.md\n');
    const out = start('payments');
    match(out.save, /^runlist baton docs\/plans\/checkout\.md /);
    fill(out.draft);
    good(saveWith(out));
    deepStrictEqual(prompts(), ['resume-payments.md']);
  });

  it('works before any setup, in the temporary folder, and refuses flags that belong to the save', () => {
    rmSync(file('runlist.config.mjs'));
    rmSync(file('docs'), { recursive: true });
    const out = start('totals');
    ok(!existsSync(file('.runlist')) && !existsSync(file('docs')) && !existsSync(file('runlist.config.mjs')), 'nothing is set up yet');
    ok(!/^Plan:/m.test(out.text), out.text);
    fill(out.draft);
    good(saveWith(out));
    deepStrictEqual(prompts(), ['resume-totals.md']);
    rmSync(path.dirname(out.draft), { recursive: true, force: true });
    for (const flags of [['--replace'], ['--done'], ['--note', 'why'], ['--message', 'x'], ['--subagent']]) ok(run(['baton', '--start', 'totals', ...flags]).status !== 0, flags.join(' '));
  });

  it('saves a file of your own as it is', () => {
    writeFileSync(file('mine.md'), '<!-- keep me -->\nGo on.\n');
    good(run(['baton', 'totals', `@${file('mine.md')}`]));
    match(read('resume-totals'), /<!-- keep me -->\nGo on\./);
  });
});

describe('a save finds the handoff waiting for the same plan', () => {
  const about = '# Totals\n\nOwning plan: docs/plans/checkout.md § Phase 2.\n\nOld text.';
  beforeEach(() => { plan('checkout'); plan('search'); });

  it('refuses another name, and offers both ways on', () => {
    waiting('resume-totals-drawings', about);
    const r = refused(run(['baton', 'totals-redraw', '--message', 'Plan: `docs/plans/checkout.md`\n\nNew text.']), /already pending:\n {2}docs\/prompts\/resume-totals-drawings\.md/);
    match(r.stderr, /runlist baton totals-drawings @<draft-file> --replace/);
    match(r.stderr, /--separate/);
    deepStrictEqual(prompts(), ['resume-totals-drawings.md']);
    good(run(['baton', 'totals-redraw', '--message', 'Plan: docs/plans/checkout.md\n\nNew text.', '--replace']));
    deepStrictEqual(prompts(), ['resume-totals-drawings.md'], 'the refresh keeps the waiting name');
    match(read('resume-totals-drawings'), /New text\./);
  });

  it('refuses when the plan itself is handed off', () => {
    waiting('resume-totals-drawings', about);
    refused(run(['baton', 'docs/plans/checkout.md', '--message', 'New text.']), /already pending:\n {2}docs\/prompts\/resume-totals-drawings\.md/);
    deepStrictEqual(start('docs/plans/checkout.md').waiting, ['docs/prompts/resume-totals-drawings.md']);
  });

  it('--separate leaves both waiting, and picking one up leaves the other', () => {
    waiting('resume-totals-drawings', about);
    good(run(['baton', 'totals-refunds', '--message', 'Plan: docs/plans/checkout.md\n\nOther work.', '--separate']));
    deepStrictEqual(prompts(), ['resume-totals-drawings.md', 'resume-totals-refunds.md']);
    refused(run(['baton', 'totals-refunds', '--message', 'Again.', '--separate']), /already pending/);
    refused(run(['baton', 'x', '--message', 'y', '--separate', '--replace']), /pass one of them/);
    good(run(['use', 'resume-totals-refunds']));
    match(good(run(['use', 'resume-totals-drawings'])).stdout, /Old text\./);
  });

  it('never matches a plan mentioned in passing, a child, or an archived handoff', () => {
    waiting('resume-power', '# Power\n\nThe numbers come from docs/plans/checkout.md, which another session has.');
    waiting('subagent-review', about);
    mkdirSync(file('docs/prompts/archived'), { recursive: true });
    writeFileSync(file('docs/prompts/archived/resume-done.md'), `---\ntype: prompt\nstatus: archived\n---\n${about}\n`);
    good(run(['baton', 'totals', '--message', 'Plan: docs/plans/checkout.md\n\nNew.']));
    good(run(['baton', 'finder', '--message', 'Plan: docs/plans/search.md\n\nSee docs/plans/checkout.md too.']));
    deepStrictEqual(prompts(), ['resume-finder.md', 'resume-power.md', 'resume-totals.md', 'subagent-review.md']);
  });
});

describe('reading a handoff', () => {
  it('finds the plan it names, not one it cites', () => {
    plan('checkout');
    const config = { repoRoot: dir };
    const folder = file('docs/prompts');
    const named = body => handoffPlan(body, folder, config);
    for (const line of ['Plan: docs/plans/checkout.md', '**Plan:** [checkout](../plans/checkout.md)', '- Owning plan: `docs/plans/checkout.md` § 2', 'The work. Owning plans: docs/plans/checkout.md and more']) strictEqual(named(`# T\n\n${line}\n`), 'docs/plans/checkout.md', line);
    for (const line of ['Plan: None', 'Plan: docs/plans/gone.md', 'See docs/plans/checkout.md', 'Read the plan: it is long', '```\nPlan: docs/plans/checkout.md\n```']) strictEqual(named(`# T\n\n${line}\n`), null, line);
  });

  it('finds what is next in the forms handoffs use', () => {
    strictEqual(handoffNext('# T\n\nNext: **Wire** the `retry` path.\n'), 'Wire the retry path.');
    strictEqual(handoffNext('# T\n\n## The exact next move\n\n1. Read [the log](a.md) first.\n'), 'Read the log first.');
    strictEqual(handoffNext('# T\n\n**Next step:** Ship it.\n'), 'Ship it.');
    strictEqual(handoffNext('**Exact next move, on or after 2025-06-20 08:10 UTC.** Read the run.\n'), 'On or after 2025-06-20 08:10 UTC. Read the run.');
    strictEqual(handoffNext('# T\n\nNothing is running. Exact next move: see the 2 checks.\n'), 'See the 2 checks.');
    strictEqual(handoffNext('# T\n\n## State and next move\n\n- Built.\n- **Next move:** ask about it.\n'), 'Ask about it.');
    strictEqual(handoffNext('Resume the import. Owning plan: docs/a.md § 2.\n'), 'Resume the import.');
    strictEqual(handoffNext('**Exact next move**\n\n1. `git status` first.\n'), 'git status first.');
    strictEqual(handoffNext('# T\n\nDone. The next move is to check the build.\n'), 'Check the build.');
    strictEqual(handoffNext('# Only a title\n\nText.\n'), 'Only a title');
    strictEqual(handoffNext('Text.\n'), null);
  });

  it('keeps a plan next step from closing the hint it is shown in', () => {
    const text = renderResumeTemplate(HANDOFF_TEMPLATES['handoff:resume'].source, { plan: 'docs/a.md', nextStep: 'Go --> now\nthen stop' });
    match(text, /Go - now then stop -->/);
    ok(!renderResumeTemplate(HANDOFF_TEMPLATES['handoff:resume'].source).includes('{{'));
  });

  it('finds every line the planning-off templates replace', () => {
    const sources = Object.values(HANDOFF_TEMPLATES).map(template => template.source).join('\n');
    for (const [from] of HANDOFFS_ONLY_LINES) ok(sources.includes(from), from);
  });
});
