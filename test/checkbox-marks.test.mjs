import { describe, it, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, match, doesNotMatch } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { walkChecklist, phaseTally } from '../src/section.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
const BODY = '- [ ] open\n- [x] done\n- [~] half\n- [/] slash\n\n<!-- note\n- [ ] commented\n-->\n<!-- - [ ] inline -->\n```\n- [ ] fenced\n```\n';
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('checkbox marks', () => {
  it('counts [ ] and any other mark open, [x] done, and skips boxes in comments and fences', () => {
    const boxes = walkChecklist(BODY);
    deepStrictEqual(boxes.map(b => [b.text, b.open, b.odd]), [
      ['open', true, false], ['done', false, false], ['half', true, true], ['slash', true, true],
    ]);
  });

  it('tallies a phase by the same rule', () => {
    deepStrictEqual(phaseTally({ body: BODY }), { checked: 1, unchecked: 3, total: 4 });
  });

  it('warns on other marks in a live plan and not in an archived one', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-marks-'));
    spawnSync('git', ['init', '-q'], { cwd: tmpDir });
    mkdirSync(path.join(tmpDir, 'docs', 'plans', 'archived'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), `export const root = 'docs';\n`);
    const doc = status => `---\ntype: plan\nstatus: ${status}\ntitle: P\nupdated: 2026-11-28\n---\n# P\n\n${BODY}`;
    writeFileSync(path.join(tmpDir, 'docs', 'plans', 'live.md'), doc('planned'));
    writeFileSync(path.join(tmpDir, 'docs', 'plans', 'archived', 'old.md'), doc('archived'));
    const r = spawnSync('node', [BIN, 'check', '--verbose'], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    const out = r.stdout + r.stderr;
    match(out, /live\.md: 2 checkboxes marked other than \[ \] or \[x\], counted open \(line 11 \[~\], 12 \[\/\]\)/);
    doesNotMatch(out, /old\.md: \d+ checkbox/);
  });
});
