import { describe, it, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, match, doesNotMatch } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { walkChecklist, phaseTally } from '../src/section.mjs';
import { extractChecklistCounts } from '../src/extractors.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
const BODY = [
  '- [ ] open', '- [x] done', '- [~] **Partway 2026-11-20:** wired the API', '- [~] no lead',
  '- [!] waits, blocked: decision: D1 picks the shape', '- [!] also, blocked: decision: D1 picks the shape', '- [!] no tail',
  '- [-] overtaken by the root move', '- [-]', '- [>] moved: [owner](owner.md#phase-3)', '- [>] moved: [gone](nowhere.md)', '- [?] odd',
  '', '<!-- note', '- [ ] commented', '-->', '<!-- - [ ] inline -->', '```', '- [ ] fenced', '```', '',
].join('\n');
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function repo() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-marks-'));
  spawnSync('git', ['init', '-q'], { cwd: tmpDir });
  mkdirSync(path.join(tmpDir, 'docs', 'plans', 'archived'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), `export const root = 'docs';\n`);
  const doc = (title, status, body) => `---\ntype: plan\nstatus: ${status}\ntitle: ${title}\nupdated: 2026-12-01\n---\n# ${title}\n\n${body}`;
  writeFileSync(path.join(tmpDir, 'docs', 'plans', 'owner.md'), doc('Owner', 'planned', '## Phase 3\n\n- [ ] owned\n'));
  writeFileSync(path.join(tmpDir, 'docs', 'plans', 'live.md'), doc('Live', 'planned', BODY));
  writeFileSync(path.join(tmpDir, 'docs', 'plans', 'archived', 'old.md'), doc('Old', 'archived', BODY));
  return args => spawnSync('node', [BIN, ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

describe('checkbox marks', () => {
  it('reads the 6 marks: started and blocked open, closed and moved out of the count, any other mark open', () => {
    deepStrictEqual(walkChecklist(BODY).map(b => [b.mark, b.state, b.open, b.counted, b.odd]), [
      [' ', 'open', true, true, false], ['x', 'done', false, true, false],
      ['~', 'started', true, true, false], ['~', 'started', true, true, false],
      ['!', 'blocked', true, true, false], ['!', 'blocked', true, true, false], ['!', 'blocked', true, true, false],
      ['-', 'closed', false, false, false], ['-', 'closed', false, false, false],
      ['>', 'moved', false, false, false], ['>', 'moved', false, false, false],
      ['?', 'open', true, true, true],
    ]);
  });

  it('counts and tallies by the same rule, skipping comments and fences', () => {
    deepStrictEqual(extractChecklistCounts(BODY), { completed: 1, open: 7, total: 8 });
    deepStrictEqual(phaseTally({ body: BODY }), { checked: 1, unchecked: 7, total: 8 });
  });

  it('warns on a missing tail, a dead moved link and an other mark in a live plan, not an archived one', () => {
    const run = repo();
    const out = run(['check', '--verbose']).stdout;
    match(out, /live\.md: 1 checkbox marked \[~\] without a Partway <date>: lead \(line 12 \[~\]\)/);
    match(out, /live\.md: 1 checkbox marked \[!\] without a blocker \(line 15 \[!\]\)/);
    match(out, /live\.md: 1 checkbox marked \[-\] without a reason \(line 17 \[-\]\)/);
    match(out, /live\.md: 1 checkbox marked \[>\] whose moved: link does not resolve \(line 19 \[>\]\)/);
    match(out, /live\.md: 1 checkbox marked other than .* \(line 20 \[\?\]\)/);
    doesNotMatch(out, /old\.md: \d+ checkbox/);
  });

  it('blockers groups blocked boxes in live documents by blocker, most boxes first', () => {
    const run = repo();
    const r = run(['blockers', '--json']);
    strictEqual(r.status, 0, r.stderr);
    const { count, blockers } = JSON.parse(r.stdout);
    strictEqual(count, 3);
    deepStrictEqual(blockers.map(g => [g.blocker, g.boxes.length]), [['decision: D1 picks the shape', 2], ['(no blocker named)', 1]]);
    deepStrictEqual(blockers[0].boxes.map(b => `${b.path}:${b.line}`), ['docs/plans/live.md:13', 'docs/plans/live.md:14']);
    match(run(['blockers']).stdout, /^Blockers \(2, holding 3 boxes\)$/m);
  });
});
