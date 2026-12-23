import { describe, it, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, doesNotMatch, match } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

function setup() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-show-'));
  mkdirSync(path.join(tmpDir, '.git'));
  mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
  mkdirSync(path.join(tmpDir, 'docs', 'dev'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), "export const root = ['docs/plans', 'docs'];\n");
}

function write(rel, text) {
  writeFileSync(path.join(tmpDir, rel), text);
}

function run(args) {
  return spawnSync('node', [BIN, ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

describe('runlist show', () => {
  it('prints a plan card as data: status, next step, related plans and docs, body links', () => {
    setup();
    write('docs/plans/shelf.md', [
      '---', 'type: plan', 'status: in-session', 'updated: 2025-01-01T00:00:00Z',
      'next_step: Hang the oak shelf.', 'blockers:', '  - "The oak has not arrived."',
      'related_plans:', '  - bins.md', '  - gone.md', 'related_docs:', '  - ../dev/tools.md', '---',
      '# The Shelf', '', 'See [bins](bins.md), [tools](../dev/tools.md) and [hooks](hooks.md).', '',
      '- [x] Measure', '- [ ] Hang', '',
    ].join('\n'));
    write('docs/plans/bins.md', '---\ntype: plan\nstatus: active\nupdated: 2025-01-01T00:00:00Z\nrelated_plans:\n  - shelf.md\n---\n# Bins\n');
    write('docs/plans/hooks.md', '---\ntype: plan\nstatus: planned\nupdated: 2025-01-01T00:00:00Z\n---\n# Hooks\n');
    write('docs/dev/tools.md', '---\ntype: doc\nstatus: active\nupdated: 2025-01-01T00:00:00Z\n---\n# Tools\n');

    const res = run(['show', 'shelf', 'nowhere', '--json']);
    strictEqual(res.status, 0, res.stderr);
    const [card, missing] = JSON.parse(res.stdout);
    strictEqual(card.path, 'docs/plans/shelf.md');
    strictEqual(card.title, 'The Shelf');
    strictEqual(card.status, 'in-session');
    strictEqual(card.nextStep, 'Hang the oak shelf.');
    deepStrictEqual(card.blockers, ['The oak has not arrived.']);
    deepStrictEqual(card.checklist, { completed: 1, open: 1, total: 2 });
    deepStrictEqual(card.related.map(r => [r.field, r.path, r.exists, r.title, r.status]), [
      ['related_plans', 'docs/plans/bins.md', true, 'Bins', 'active'],
      ['related_plans', null, false, null, null],
      ['related_docs', 'docs/dev/tools.md', true, 'Tools', 'active'],
    ]);
    deepStrictEqual(card.links.map(l => [l.path, l.title]), [['docs/plans/hooks.md', 'Hooks']]);
    deepStrictEqual(missing, { path: 'nowhere', error: 'not found' });

    const text = run(['show', 'shelf']);
    match(text.stdout, /^The Shelf {2}\(in-session\)\ndocs\/plans\/shelf\.md\nNext: Hang the oak shelf\./);
  });
  it('follows the card with an outline and open boxes, and names the other fields', () => {
    setup();
    write('docs/plans/porch.md', [
      '---', 'type: plan', 'status: active', 'owner: sam', 'updated: 2025-01-01T00:00:00Z', '---',
      '# Porch', '', '## Steps', '1. [x] Pour footings', '2) [ ] Set joists', '```', '1. [ ] example only', '```', '## Notes', 'Treat the wood.', '',
    ].join('\n'));

    const text = run(['show', 'porch']);
    strictEqual(text.status, 0, text.stderr);
    match(text.stdout, /^Porch {2}\(active\)\ndocs\/plans\/porch\.md\nOne section: runlist show docs\/plans\/porch\.md --section "<heading>"\n\nOpen boxes: 1 of 2, listed after the outline\nOutline: 16 lines, 1 KB \(line, heading\)\n {3}7 {2}# Porch\n {3}9 {2}## Steps\n  15 {2}## Notes\n/);
    match(text.stdout, /Open boxes: 1 of 2 \(line, text\)\n  11 {2}Set joists\n/);
    match(text.stdout, /Other fields: type, owner, updated \(--frontmatter prints them\)/);
    strictEqual(/Checklist:/.test(text.stdout), false);

    const [card] = JSON.parse(run(['show', 'porch', '--json']).stdout);
    deepStrictEqual(card.brief.boxes, { open: 1, done: 1 });
    deepStrictEqual(card.brief.open, [{ line: 11, text: 'Set joists', phase: null }]);
    deepStrictEqual(card.otherFields, ['type', 'owner', 'updated']);

    const cardOnly = run(['show', 'porch', '--card']);
    match(cardOnly.stdout, /Checklist: 1 of 2 done\n$/);
    strictEqual(/Outline:/.test(cardOnly.stdout), false);

    match(run(['show', 'porch', '--frontmatter']).stdout, /Frontmatter \(lines 1 to 6\):\n {2}type: plan\n/);
  });

  it('reads one section with line numbers, and fails listing the headings when none matches', () => {
    setup();
    write('docs/plans/porch.md', '---\ntype: plan\nstatus: active\n---\n# Porch\n## Steps\n- [ ] Set joists\n## Notes\nTreat the wood.\n');

    const res = run(['show', 'porch', '--section', 'steps']);
    strictEqual(res.status, 0, res.stderr);
    strictEqual(res.stdout, 'docs/plans/porch.md lines 6 to 7 (## Steps):\n6\t## Steps\n7\t- [ ] Set joists\n');

    const json = JSON.parse(run(['show', 'porch', '-s', 'notes', '--json']).stdout);
    deepStrictEqual([json.from, json.to, json.next, json.rows.map(r => r.text)], [8, 9, null, ['## Notes', 'Treat the wood.']]);

    const miss = run(['show', 'porch', '--section', 'roof']);
    strictEqual(miss.status, 1);
    match(miss.stderr, /No heading in docs\/plans\/porch\.md matches "roof"\. Headings:\n {2}5 {2}# Porch\n {2}6 {2}## Steps\n/);

    strictEqual(run(['show', 'porch', 'porch', '--section', 'steps']).status, 1);
    strictEqual(run(['show', 'porch', 'porch', '--from', '3']).status, 1);
  });

  it('still needs a file without --agent-brief, and its help names the brief', () => {
    setup();
    const bare = run(['show']);
    strictEqual(bare.status, 1);
    match(bare.stderr, /Usage: runlist show <file\.\.\.>/);
    match(bare.stderr, /runlist show \[<file> --section "<heading>"\] --agent-brief/);
    match(run(['show', '--help']).stdout, /runlist show <file> --section "<heading>" --agent-brief/);

    write('docs/plans/porch.md', '---\ntype: plan\nstatus: active\n---\n# Porch\n## Steps\n## Step two\n');
    const miss = JSON.parse(run(['show', 'porch', '--section', 'roof', '--json']).stdout);
    deepStrictEqual([miss.error, miss.headings.map(h => h.heading)], ['no heading matches', ['Porch', 'Steps', 'Step two']]);
    const ambiguous = JSON.parse(run(['show', 'porch', '--section', 'step', '--json']).stdout);
    deepStrictEqual([ambiguous.error, ambiguous.candidates.map(h => h.heading)], ['more than one heading matches', ['Steps', 'Step two']]);
  });

  it('reads the file from a line with --from alone, and refuses a line past the end', () => {
    setup();
    write('docs/plans/porch.md', '---\ntype: plan\nstatus: active\n---\n# Porch\n## Steps\n- [ ] Set joists\n## Notes\nTreat the wood.\n');
    const r = run(['show', 'porch', '--from', '8']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /^docs\/plans\/porch\.md lines 8 to 9 of 9:\n8\t## Notes\n9\tTreat the wood\.\n$/);
    const json = JSON.parse(run(['show', 'porch', '--from', '8', '--json']).stdout);
    deepStrictEqual([json.from, json.to, json.total, json.next], [8, 9, 9, null]);
    const past = run(['show', 'porch', '--from', '40']);
    strictEqual(past.status, 1);
    match(past.stderr, /has 9 lines; --from 40 is past its end/);
  });

  it('reads a section by its leading number or a heading copied from the outline, and lists candidates when more than one matches', () => {
    setup();
    write('docs/plans/yard.md', [
      '---', 'type: plan', 'status: active', '---', '# Yard', // 1-5
      '## 6. Beds', '## 6.4 Watering the beds and the lawn', '- [ ] Run the hose', // 6-8
      '## 6.41 Hoses', '### ✅ Phase B2: lay the path  [1/1]', '- [x] Gravel', // 9-11
      '## Paths north', '## Paths south', '',
    ].join('\n'));
    const heading = res => res.stdout.split('\n')[0];

    strictEqual(heading(run(['show', 'yard', '--section', '6.4'])), 'docs/plans/yard.md lines 7 to 8 (## 6.4 Watering the beds and the lawn):');
    strictEqual(heading(run(['show', 'yard', '--section', '6.4. Watering'])), 'docs/plans/yard.md lines 7 to 8 (## 6.4 Watering the beds and the lawn):');
    strictEqual(heading(run(['show', 'yard', '--section', 'Phase B2'])), 'docs/plans/yard.md lines 10 to 11 (### ✅ Phase B2: lay the path  [1/1]):');

    const outline = run(['show', 'yard']).stdout;
    match(outline, /10 {2}### ✅ Phase B2: lay the path {2}\[1\/1\]\n/);
    strictEqual(heading(run(['show', 'yard', '--section', '✅ Phase B2: lay the path  [1/1]  [1/1]'])), 'docs/plans/yard.md lines 10 to 11 (### ✅ Phase B2: lay the path  [1/1]):');

    const many = run(['show', 'yard', '--section', 'paths']);
    strictEqual(many.status, 1);
    match(many.stderr, /^"paths" matches 2 headings in docs\/plans\/yard\.md; name one:\n {2}12 {2}## Paths north\n {2}13 {2}## Paths south\n/);
    const json = JSON.parse(run(['show', 'yard', '--section', 'paths', '--json']).stdout);
    deepStrictEqual(json.candidates.map(c => c.line), [12, 13]);
  });

  it('reads any Markdown file in the repo, with or without frontmatter', () => {
    setup();
    write('NOTES.md', '# Notes\n\n- [ ] Call the roofer\n');
    const res = run(['show', 'NOTES.md']);
    strictEqual(res.status, 0, res.stderr);
    match(res.stdout, /Open boxes: 1 of 1 \(line, text\)\n {2}3 {2}Call the roofer\n/);
  });
  it('points at the active phase, groups open boxes by phase, and flags a contradicted marker', () => {
    setup();
    write('docs/plans/deck.md', [
      '---', 'type: plan', 'status: active', '---', '# Deck', '## Phases',
      '### Phase 1 — Frame ✅', '- [x] Joists', '- [ ] Blocking',
      '### Phase 2 — Boards ⬜', '- [ ] Lay boards', '',
    ].join('\n'));
    const res = run(['show', 'deck']);
    strictEqual(res.status, 0, res.stderr);
    match(res.stdout, /\n {3}7 {2}### Phase 1 — Frame ✅ {2}\[1\/2\] {2}\(marked shipped; 1 open\)\n→ 10 {2}### Phase 2 — Boards ⬜ {2}\[0\/1\]\n/);
    match(res.stdout, /Open boxes: 2 of 3 \(line, text\)\n {2}Phase 1 — Frame ✅\n {5}9 {2}Blocking\n {2}Phase 2 — Boards ⬜\n {4}11 {2}Lay boards\n/);
    match(res.stdout, /^Deck {2}\(active\)\ndocs\/plans\/deck\.md\nNext: runlist show docs\/plans\/deck\.md --section "Phase 2 — Boards"\n\nOpen boxes: 2 of 3, listed after the outline\nOutline:/);
    const [card] = JSON.parse(run(['show', 'deck', '--json']).stdout);
    deepStrictEqual(card.brief.activePhase, { line: 10, heading: 'Phase 2 — Boards ⬜' });
  });
  it('caps each related field and the body links in the brief; --card lists them all', () => {
    setup();
    const refs = Array.from({ length: 11 }, (_, i) => `room-${i}.md`);
    for (const r of refs) write(`docs/plans/${r}`, '---\ntype: plan\nstatus: active\n---\n# Room\n');
    write('docs/plans/house.md', ['---', 'type: plan', 'status: active', `next_step: ${'Paint every wall. '.repeat(30)}`, 'related_plans:', ...refs.map(r => `  - ${r}`), '---', '# House', '', ...refs.map(r => `See [room](${r}).`), ''].join('\n'));
    const brief = run(['show', 'house']).stdout;
    strictEqual((brief.match(/^related_plans: docs/gm) ?? []).length, 8);
    match(brief, /^related_plans: \+3 more \(--card lists all\)$/m);
    match(brief, /^Next: (Paint every wall\. )+.*\.\.\.$/m);
    strictEqual(brief.split('\n').find(l => l.startsWith('Next: ')).length, 'Next: '.length + 300);
    const card = run(['show', 'house', '--card']).stdout;
    strictEqual((card.match(/^related_plans: docs/gm) ?? []).length, 11);
  });
  it('lists the open questions with the boxes each holds, by the questions rule', () => {
    setup();
    write('docs/plans/porch.md', [
      '---', 'type: plan', 'status: active', 'question_code: POR', 'next_step: Build the steps once POR-Q2 is answered.', '---',
      '# Porch', '', '## Work', '',
      '- [ ] Lay the boards (POR-Q1).', '- [ ] Paint them, after POR-Q1 and POR-Q2.', '- [x] Measure, POR-Q1.', '',
      '```', '- [ ] A box in a fence, POR-Q1.', '```', '',
      '## Questions', '',
      '1. POR-Q1 **Which wood?** Oak or pine.',
      '2. POR-Q2 **How many steps?** 2 or 3.',
      '3. POR-Q3 **Which colour?** Ruled 2025-01-02: grey.',
      ...Array.from({ length: 9 }, (_, i) => `${i + 4}. POR-Q${i + 4} **Spare ${i + 4}?**`), '',
    ].join('\n'));
    const [card] = JSON.parse(run(['show', 'porch', '--json']).stdout);
    deepStrictEqual(card.questions.slice(0, 3).map(q => [q.id, q.title, q.boxes, q.nextStep, q.held.map(b => b.line)]), [
      ['POR-Q1', 'Which wood?', 2, false, [11, 12]],
      ['POR-Q2', 'How many steps?', 1, true, [12]],
      ['POR-Q4', 'Spare 4?', 0, false, []],
    ]);
    strictEqual(card.questions.length, 11);
    const text = run(['show', 'porch']).stdout;
    match(text, /^Open questions: 11 \(line, ID, title\)$/m);
    match(text, /^ {2}21 {2}POR-Q1 {2}Which wood\? {2}\(holds 2 boxes\)$/m);
    match(text, /^ {2}22 {2}POR-Q2 {2}How many steps\? {2}\(holds 1 box; named by next_step\)$/m);
    match(text, /^ {2}\(\+3 more: add --all\)$/m);
    strictEqual((run(['show', 'porch', '--all']).stdout.match(/^ {2}\d+ {2}POR-Q/gm) ?? []).length, 11);
  });

  it('reads a bare name as the plan file when a folder of that name sits in another root', () => {
    setup();
    write('runlist.config.mjs', "export const root = ['docs/plans', 'docs/modules'];\n");
    for (const dir of ['gallery', 'kiosk', 'lobby']) mkdirSync(path.join(tmpDir, 'docs', 'modules', dir), { recursive: true });
    mkdirSync(path.join(tmpDir, 'docs', 'plans', 'lobby'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'gallery'));
    const doc = (type, title) => `---\ntype: ${type}\nstatus: active\nupdated: 2025-01-01T00:00:00Z\n---\n# ${title}\n`;
    write('docs/plans/gallery.md', doc('plan', 'Gallery Plan'));
    write('docs/modules/gallery/gallery.md', doc('doc', 'Gallery Module'));
    write('docs/modules/kiosk/kiosk.md', doc('doc', 'Kiosk Module'));
    write('docs/modules/lobby/lobby.md', doc('doc', 'Lobby Module'));
    write('docs/plans/lobby/lobby.md', doc('plan', 'Lobby Plan'));

    const res = run(['show', 'gallery', 'kiosk', '--json']);
    strictEqual(res.status, 0, res.stderr);
    doesNotMatch(res.stderr, /EISDIR/);
    deepStrictEqual(JSON.parse(res.stdout).map(card => card.path), ['docs/plans/gallery.md', 'docs/modules/kiosk/kiosk.md']);

    const ambiguous = run(['show', 'lobby']);
    strictEqual(ambiguous.status, 1);
    strictEqual(ambiguous.stderr.trim(), 'Multiple docs match "lobby" by basename: docs/modules/lobby/lobby.md, docs/plans/lobby/lobby.md');
  });

  it('reads the docs folder once for a plan with dependencies, however many files are named', () => {
    setup();
    write('runlist.config.mjs', "export const root = 'docs';\n");
    const plan = (title, extra = '') => `---\ntype: plan\nstatus: active\nupdated: 2025-01-01T00:00:00Z\n${extra}---\n# ${title}\n`;
    write('docs/plans/bins.md', plan('Bins'));
    write('docs/plans/shelf.md', plan('Shelf', 'depends_on:\n  - bins.md\n'));
    write('docs/plans/rail.md', plan('Rail', 'depends_on:\n  - bins.md\n'));
    write('docs/plans/hook.md', plan('Hook', 'parent_plan: shelf.md\n'));
    write('count.mjs', `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.readdirSync;
let listed = 0;
fs.readdirSync = (dir, ...rest) => { if (String(dir).endsWith('plans')) listed++; return original(dir, ...rest); };
syncBuiltinESMExports();
process.on('exit', () => process.stderr.write('listed ' + listed + '\\n'));
`);
    for (const files of [['docs/plans/shelf.md'], ['docs/plans/shelf.md', 'docs/plans/rail.md']]) {
      const res = spawnSync('node', ['--import', pathToFileURL(path.join(tmpDir, 'count.mjs')).href, BIN, 'show', ...files, '--json'],
        { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
      strictEqual(res.status, 0, res.stderr);
      match(res.stderr, /^listed 1$/m);
      const [card] = JSON.parse(res.stdout);
      strictEqual(JSON.stringify(card.gates).includes('bins.md'), true);
      if (files.length === 1) deepStrictEqual(card.children.map(child => child.path), ['docs/plans/hook.md']);
    }
  });
});
