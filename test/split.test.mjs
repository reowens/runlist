import { describe, it, afterEach } from 'node:test';
import { strictEqual, match, ok, doesNotMatch } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { movedLinkProblems } from '../src/split.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let tmpDir;
const temporary = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); tmpDir = null; });

const git = (...args) => { const r = spawnSync('git', args, { cwd: tmpDir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const write = (rel, text) => { mkdirSync(path.dirname(path.join(tmpDir, rel)), { recursive: true }); writeFileSync(path.join(tmpDir, rel), text); };
const read = rel => readFileSync(path.join(tmpDir, rel), 'utf8');
const run = args => spawnSync('node', [BIN, ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const GARDEN = `---
type: plan
status: active
modules:
  - beds
related_plans:
  - orchard.md
---

# Garden

## Next Step

Water the beds; see [Compost](#compost) and [Turn it](#turn-it).

## Compost

Turn the heap weekly.

### Turn it

- [x] Bought a fork ([guide](../ref/fork.md))
- Rake the path

## Tasks (2)

- [ ] Plant beans
- [ ] Stake tomatoes

---

## Version History
`;

function setup(garden = GARDEN) {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-split-'));
  temporary.push(tmpDir);
  git('init', '-q');
  write('runlist.config.mjs', "export const root = 'docs';\n");
  write('docs/plans/garden.md', garden);
  write('docs/plans/orchard.md', '---\ntype: plan\nstatus: active\nrelated_plans:\n  - garden.md\n---\n\n# Orchard\n\n## Notes\n\nPrune in winter.\n\n## Version History\n');
  write('docs/ref/fork.md', '# Fork\n');
  write('docs/ref/notes.md', '# Notes\n\nSee [compost](../plans/garden.md#compost) and `garden.md:18`, `garden.md:27`.\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'start');
}

describe('runlist split', () => {
  it('previews a record move and writes nothing without --apply', () => {
    setup();
    const r = run(['split', 'docs/plans/garden.md', '--section', 'Compost', '--to', 'record', 'compost']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /would move lines 18 to 23/);
    match(r.stdout, /Preview only/);
    ok(!existsSync(path.join(tmpDir, `docs/plans/assets/garden/compost-${today()}.md`)));
  });

  it('moves a section to a record, repoints its links and citations', () => {
    setup();
    const r = run(['split', 'docs/plans/garden.md', '--section', 'Compost', '--to', 'record', 'compost', '--apply']);
    strictEqual(r.status, 0, r.stderr + r.stdout);
    const record = `docs/plans/assets/garden/compost-${today()}.md`;
    const rec = read(record);
    match(rec, /^# garden\.md: Compost\n\nMoved from \[garden\.md\]\(\.\.\/\.\.\/garden\.md\)/);
    match(rec, /## Compost\n\nFrom line 16\n\nTurn the heap weekly\.\n\n### Turn it\n\nFrom line 20\n\n- \[x\] Bought a fork \(\[guide\]\(\.\.\/\.\.\/\.\.\/ref\/fork\.md\)\)/);
    const plan = read('docs/plans/garden.md');
    match(plan, new RegExp(`## Compost\\n\\nDetail moved to \\[the ${today()} record\\]\\(assets/garden/compost-${today()}\\.md#compost\\)\\.\\n\\n## Tasks`));
    match(plan, new RegExp(`\\[Compost\\]\\(assets/garden/compost-${today()}\\.md#compost\\) and \\[Turn it\\]\\(assets/garden/compost-${today()}\\.md#turn-it\\)`));
    const notes = read('docs/ref/notes.md');
    match(notes, new RegExp(`\\(\\.\\./plans/assets/garden/compost-${today()}\\.md#compost\\)`));
    ok(notes.includes(`\`compost-${today()}.md:9\`, \`garden.md:22\``), notes);
  });

  it('rebases links on nested list lines indented 4 or more, and leaves indented code alone', () => {
    setup(GARDEN.replace('- Rake the path\n', [
      '- Rake the path',
      '1. Mulch',
      '   - straw ([three](../ref/fork.md))',
      '     - barley ([five](../ref/fork.md))',
      '- Edge',
      '    - spade ([four](../ref/fork.md))',
      '',
      'Example:',
      '',
      '    [code](../ref/fork.md)',
      '',
    ].join('\n')));
    const r = run(['split', 'docs/plans/garden.md', '--section', 'Compost', '--to', 'record', 'compost', '--apply']);
    strictEqual(r.status, 0, r.stderr + r.stdout);
    const rec = read(`docs/plans/assets/garden/compost-${today()}.md`);
    ok(rec.includes('   - straw ([three](../../../ref/fork.md))'), rec);
    ok(rec.includes('     - barley ([five](../../../ref/fork.md))'), rec);
    ok(rec.includes('    - spade ([four](../../../ref/fork.md))'), rec);
    ok(rec.includes('\n    [code](../ref/fork.md)\n'), rec);
    match(r.stdout, /each moved link reaches what it reached before/);
  });

  it('stops before writing when a moved link no longer reaches its file', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-split-'));
    temporary.push(tmpDir);
    write('docs/ref/fork.md', '# Fork\n');
    const sourceAbs = path.join(tmpDir, 'docs/plans/garden.md');
    const destAbs = path.join(tmpDir, 'docs/plans/assets/garden/compost.md');
    const lines = ['# Garden', '', '## Compost', '', '- [fork](../ref/fork.md) and [here](#compost)', '', 'Example:', '', '    [code](../ref/fork.md)', ''];
    const outputs = new Map([[sourceAbs, []], [destAbs, [
      { text: '- [fork](../ref/fork.md) and [here](#compost)', from: { file: sourceAbs, line: 5 } },
      { text: '', from: null },
      { text: 'Example:', from: { file: sourceAbs, line: 7 } },
      { text: '', from: null },
      { text: '    [code](../ref/fork.md)', from: { file: sourceAbs, line: 9 } },
    ]]]);
    const anchorMap = new Map([[sourceAbs, new Map([['compost', { file: destAbs, slug: 'compost' }]])]]);
    const problems = movedLinkProblems({ sourceAbs, lines, outputs, anchorMap, repoRoot: tmpDir });
    strictEqual(problems.length, 1, problems.join('\n'));
    match(problems[0], /compost\.md:1 `\.\.\/ref\/fork\.md` no longer reaches docs\/ref\/fork\.md, which plan line 5 linked/);
  });

  it('refuses an open box bound for a record, and a ruling anywhere', () => {
    setup();
    let r = run(['split', 'docs/plans/garden.md', '--section', 'Tasks', '--to', 'record']);
    strictEqual(r.status, 1);
    match(r.stderr, /open box/);
    match(r.stderr, /garden\.md:27 - \[ \] Plant beans/);
    setup(GARDEN.replace('Turn the heap weekly.', 'RULED: turn the heap weekly.'));
    r = run(['split', 'docs/plans/garden.md', '--section', 'Compost', '--to', 'child', 'compost']);
    strictEqual(r.status, 1);
    match(r.stderr, /a ruling/);
    r = run(['split', 'docs/plans/garden.md', '--section', 'Compost', '--to', 'child', 'compost', '--allow', 'rulings']);
    strictEqual(r.status, 0, r.stderr);
  });

  it('moves a section to a new child made by runlist new, both ways linked, and corrects a count', () => {
    setup();
    const r = run(['split', 'docs/plans/garden.md', '--section', 'Tasks', '--to', 'child', 'garden-tasks', '--apply']);
    strictEqual(r.status, 0, r.stderr + r.stdout);
    const child = read('docs/plans/garden-tasks.md');
    match(child, /parent_plan: garden\.md/);
    match(child, /related_plans:\n  - garden\.md/);
    match(child, /modules:\n  - beds/);
    match(child, /## Work\n\n- \[ \] Plant beans\n- \[ \] Stake tomatoes\n/);
    const plan = read('docs/plans/garden.md');
    match(plan, /related_plans:\n  - orchard\.md\n  - garden-tasks\.md\n/);
    match(plan, /## Tasks \(0\)\n\nMoved to \[garden-tasks\]\(garden-tasks\.md#tasks\)\.\n\n---\n/);
    // the frontmatter line shifted the plan by 1; the citation follows
    match(read('docs/ref/notes.md'), /`garden\.md:19`, `garden-tasks\.md:\d+`/);
  });

  it('appends to an existing plan before its Version History', () => {
    setup();
    const r = run(['split', 'docs/plans/garden.md', '--section', 'Compost', '--to', 'docs/plans/orchard.md', '--apply']);
    strictEqual(r.status, 0, r.stderr + r.stdout);
    const orchard = read('docs/plans/orchard.md');
    match(orchard, /Prune in winter\.\n\n## From Compost\n\nMoved here unchanged on .* from \[garden\.md\]\(garden\.md\)\.\n\nTurn the heap weekly\.\n\n### Turn it\n[\s\S]*- Rake the path\n\n## Version History/);
    doesNotMatch(read('docs/plans/garden.md'), /Rake the path/);
  });

  // One test for each gap found splitting plans by hand in a large repository.
  const commit = () => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'more'); };
  const split = (section, ...rest) => {
    const r = run(['split', 'docs/plans/garden.md', '--section', section, '--to', ...rest, '--apply']);
    strictEqual(r.status, 0, r.stderr + r.stdout);
    return r;
  };

  it('gives a new child its own status, title, summary, state, next step and a line saying what it owns', () => {
    setup();
    split('Tasks', 'child', 'spring-jobs');
    const child = read('docs/plans/spring-jobs.md');
    match(child, /^status: active$/m);
    match(child, /^summary: "?Tasks, split from Garden\."?$/m);
    match(child, new RegExp(`^current_state: .*Split from garden\\.md on ${today()} with 2 of 2 boxes open\\.`, 'm'));
    match(child, /^next_step: "?Plant beans"?$/m);
    match(child, new RegExp(`\\n# Tasks\\n\\nOwns "Tasks", split from \\[Garden\\]\\(garden\\.md\\) on ${today()}\\.\\n\\n## Work\\n`));
  });

  it('takes a status the child can hold from the parent', () => {
    for (const [parent, expected] of [['planned', 'planned'], ['blocked', 'blocked'], ['in-session', 'active'], ['partial', 'planned']]) {
      setup(GARDEN.replace('status: active', `status: ${parent}`));
      split('Tasks', 'child', 'spring-jobs');
      match(read('docs/plans/spring-jobs.md'), new RegExp(`^status: ${expected}$`, 'm'), parent);
    }
  });

  it('keeps a title and next step holding YAML punctuation readable', () => {
    setup(GARDEN.replace('## Tasks (2)', '### ⬜ Phase 2: Beds "north": plan (2)').replace('Plant beans', 'Plant **beans**: see [guide](../ref/fork.md) # "now"'));
    split('Phase 2', 'child', 'north-beds');
    const card = JSON.parse(run(['query', '--type', 'plan', '--keyword', 'north-beds', '--json']).stdout);
    const doc = (card.docs ?? card.results ?? card).find(d => d.path === 'docs/plans/north-beds.md');
    strictEqual(doc.title, 'Beds "north": plan');
    strictEqual(doc.nextStep, 'Plant beans: see guide # "now"');
  });

  it('lists each child under Child plans in the parent, with what it owns', () => {
    setup();
    split('Tasks', 'child', 'spring-jobs');
    match(read('docs/plans/garden.md'), new RegExp(`## Child plans\\n\\n- \\[Tasks\\]\\(spring-jobs\\.md\\) owns "Tasks", split ${today()}\\.\\n\\n## Version History`));
    split('Compost', 'child', 'compost-heap');
    const plan = read('docs/plans/garden.md');
    match(plan, /- \[Tasks\]\(spring-jobs\.md\) owns .*\n- \[Compost\]\(compost-heap\.md\) owns "Compost", split .*\n\n## Version History/);
    strictEqual(plan.match(/## Child plans/g).length, 1);
  });

  it('renames a repointed link whose text named the parent, and leaves other link text alone', () => {
    setup();
    write('docs/ref/names.md', '# Names\n\n[garden.md](../plans/garden.md#compost), [Garden § Compost](../plans/garden.md#compost), [garden](../plans/garden.md#compost)\n\n[our garden compost](../plans/garden.md#compost) and [garden.md](../plans/garden.md#tasks-2)\n');
    commit();
    split('Compost', 'child', 'compost-heap');
    const names = read('docs/ref/names.md');
    match(names, /\[compost-heap\.md\]\(\.\.\/plans\/compost-heap\.md#compost\), \[Compost\]\(\.\.\/plans\/compost-heap\.md#compost\), \[compost-heap\]\(/);
    match(names, /\[our garden compost\]\(\.\.\/plans\/compost-heap\.md#compost\) and \[garden\.md\]\(\.\.\/plans\/garden\.md#tasks-2\)/);
  });

  it('relates the child both ways to the plans its lines link, and to a parent\'s parent that lists the parent', () => {
    setup(GARDEN.replace('related_plans:', 'parent_plan: estate.md\nrelated_plans:').replace('- [ ] Plant beans', '- [ ] Plant beans by [the wall](wall.md), see [old](../archived/old.md)'));
    write('docs/plans/estate.md', '---\ntype: plan\nstatus: active\nrelated_plans: [garden.md]\n---\n\n# Estate\n');
    write('docs/plans/wall.md', '---\ntype: plan\nstatus: active\n---\n\n# Wall\n\nBrick.\n');
    write('docs/archived/old.md', '---\ntype: plan\nstatus: archived\n---\n\n# Old\n');
    write('docs/ref/cites.md', '# Cites\n\n`wall.md:8` and [garden](../plans/garden.md)\n');
    commit();
    split('Tasks', 'child', 'spring-jobs');
    match(read('docs/plans/spring-jobs.md'), /related_plans:\n  - garden\.md\n  - wall\.md\n  - estate\.md\n/);
    match(read('docs/plans/wall.md'), /related_plans:\n  - spring-jobs\.md\n/);
    match(read('docs/plans/estate.md'), /related_plans: \[garden\.md, spring-jobs\.md\]/);
    doesNotMatch(read('docs/archived/old.md'), /spring-jobs/);
    match(read('docs/ref/cites.md'), /`wall\.md:10`/);
    doesNotMatch(run(['check', '--verbose']).stdout, /spring-jobs.*does not reference back|references `docs\/plans\/spring-jobs/);
  });

  const BEDS = GARDEN.replace('- [ ] Plant beans\n- [ ] Stake tomatoes', '- **North bed**, by the wall\n  and the gate:\n\n  - [ ] Plant beans ([guide](../ref/fork.md))\n    - soak first\n\n  Water daily.\n- **South bed**\n  - [ ] Stake tomatoes');
  it('moves the lines nested under a list item named by its line, dedented', () => {
    setup(BEDS);
    const line = BEDS.split('\n').findIndex(l => l.includes('**North bed**')) + 1;
    split(String(line), 'child', 'north-bed');
    const child = read('docs/plans/north-bed.md');
    match(child, /\n# North bed\n/);
    match(child, /## Work\n\n- \[ \] Plant beans \(\[guide\]\(\.\.\/ref\/fork\.md\)\)\n  - soak first\n\nWater daily\.\n/);
    match(read('docs/plans/garden.md'), /## Tasks \(2\)\n\n- \*\*North bed\*\*, by the wall\n  and the gate:\n  - Moved to \[north-bed\]\(north-bed\.md#north-bed\)\.\n- \*\*South bed\*\*\n  - \[ \] Stake tomatoes\n/);
  });

  it('refuses a list item with nothing nested under it, and says how to name one', () => {
    setup(BEDS);
    const line = BEDS.split('\n').findIndex(l => l.includes('soak first')) + 1;
    const r = run(['split', 'docs/plans/garden.md', '--section', String(line), '--to', 'child', 'x']);
    strictEqual(r.status, 1);
    match(r.stderr, /list item .*by its line/);
  });

  it('puts the moved lines under one heading, with no From wrappers, at the levels a plan uses', () => {
    setup(GARDEN.replace('### Turn it', '### Turn it\n\n#### Tools\n\nA fork.\n\n##### Care\n\nOil it.\n'));
    split('Turn it', 'child', 'turn-it');
    const child = read('docs/plans/turn-it.md');
    doesNotMatch(child, /From /);
    match(child, /## Work\n\n### Tools\n\nA fork\.\n\n#### Care\n/);
    match(read('docs/plans/garden.md'), /\[Turn it\]\(turn-it\.md#turn-it\)/);
  });

  it('follows a line number in prose on a line that moves, and leaves one git cannot place', () => {
    setup(GARDEN.replace('Turn the heap weekly.', 'Turn the heap weekly, before garden.md line 28.'));
    write('docs/ref/loose.md', '# Loose\n\ngarden.md line 18\n');
    const r = split('Compost', 'child', 'compost-heap');
    const plan = read('docs/plans/garden.md').split('\n');
    match(read('docs/plans/compost-heap.md'), new RegExp(`before garden\\.md line ${plan.indexOf('- [ ] Stake tomatoes') + 1}\\.`));
    match(read('docs/ref/loose.md'), /garden\.md line 18/);
    match(r.stdout, /left docs\/ref\/loose\.md:3 `garden\.md line 18`: the citing line is not committed/);
  });

  it('says how to order the child when the parent is an ordered hub, and what a section with no open box needs', () => {
    setup(GARDEN.replace('related_plans:', 'hub:\n  - orchard.md\nrelated_plans:'));
    match(split('Compost', 'child', 'compost-heap').stdout, /runlist hub add docs\/plans\/garden\.md docs\/plans\/compost-heap\.md/);
    match(read('docs/plans/compost-heap.md'), /^next_step: .*every box it came with is done/m);
  });

  it('follows a plan named with a line number in prose', () => {
    setup();
    write('docs/ref/prose.md', '# Prose\n\nSee garden.md line 20 and lines 20-22 of `garden.md`.\n\nGarden, line 28 stays; [Garden](../plans/garden.md) line 22 moves; the garden lines the path.\n');
    commit();
    const r = split('Compost', 'child', 'compost-heap');
    const prose = read('docs/ref/prose.md');
    const child = read('docs/plans/compost-heap.md').split('\n');
    const plan = read('docs/plans/garden.md').split('\n');
    const at = (lines, text) => lines.findIndex(l => l.includes(text)) + 1;
    ok(prose.includes(`See compost-heap.md line ${at(child, 'Turn it')} and lines ${at(child, 'Turn it')}-${at(child, 'Bought a fork')} of \`compost-heap.md\`.`), prose + r.stdout);
    ok(prose.includes(`Garden, line ${at(plan, 'Stake tomatoes')} stays; [Compost](../plans/compost-heap.md) line ${at(child, 'Bought a fork')} moves; the garden lines the path.`), prose + r.stdout);
  });
});
