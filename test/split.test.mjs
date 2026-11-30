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
    match(child, /## From Tasks \(2\)\n\n- \[ \] Plant beans\n- \[ \] Stake tomatoes\n/);
    const plan = read('docs/plans/garden.md');
    match(plan, /related_plans:\n  - orchard\.md\n  - garden-tasks\.md\n/);
    match(plan, /## Tasks \(0\)\n\nMoved to \[garden-tasks\]\(garden-tasks\.md#from-tasks-2\)\.\n\n---\n/);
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
});
