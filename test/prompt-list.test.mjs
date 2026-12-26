import { describe, it } from 'node:test';
import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { stripVTControlCharacters } from 'node:util';
import { dayWords, daysAgo, promptListLines } from '../src/prompt-list.mjs';

const now = new Date(2025, 5, 15, 12, 0, 0);
const at = (day, hour = 9) => new Date(2025, 5, day, hour).toISOString();
const list = (entries, options) => promptListLines(entries, { now, ...options }).map(stripVTControlCharacters);

describe('promptListLines', () => {
  it('gives each handoff 1 line, grouped by the day of its last save, newest first', () => {
    const lines = list([
      { name: 'resume-old', savedAt: '2025-01-02' },
      { name: 'resume-early', savedAt: at(15, 1) },
      { name: 'resume-late', savedAt: at(15, 11), plan: 'checkout' },
      { name: 'resume-yesterday', savedAt: at(14, 23), tags: ['[+2 subagent]', 'branch fix/one'] },
      { name: 'resume-week', savedAt: at(8), plan: 'receipts', tags: ['main folder'] },
      { name: 'resume-week-longer', savedAt: at(12) },
      { name: 'resume-undated' },
    ]);
    deepStrictEqual(lines, [
      'TODAY',
      '  resume-late   checkout',
      '  resume-early',
      '',
      'YESTERDAY',
      '  resume-yesterday  [+2 subagent]  branch fix/one',
      '',
      'LAST 7 DAYS',
      '  resume-week-longer  Jun 12',
      '  resume-week         Jun 8   receipts  main folder',
      '',
      'OLDER THAN A WEEK',
      '  resume-old  Jan 2',
      '',
      'NO DATE',
      '  resume-undated',
    ]);
  });

  it('drops the plan before a line wraps, and never cuts a name or a tag', () => {
    const entries = [
      { name: 'resume-checkout', plan: 'checkout-totals-and-refunds', savedAt: at(8), tags: ['main folder'] },
      { name: 'resume-a-much-longer-name', savedAt: at(8) },
    ];
    for (const columns of [37, 50, 60, 90]) {
      const lines = list(entries, { columns });
      strictEqual(lines.length, 3, lines.join('\n'));
      for (const line of lines) ok(line.length <= columns, `${columns}: ${line}`);
      ok(lines[2].includes('resume-checkout') && lines[2].includes('main folder'), lines[2]);
      strictEqual(lines[2].includes('checkout-totals-and-refunds'), columns === 90, lines[2]);
    }
    strictEqual(list(entries, { columns: 10 }).length, 3);
  });

  it('prints nothing from a file that could act on the terminal', () => {
    const lines = promptListLines([{ name: 'resume-x', plan: 'go \x1b]0;title\x07now \x1b[31mthen\x1b[0m \x9b2Jstop\x07\rhere', savedAt: at(15) }], { now });
    deepStrictEqual(lines, ['TODAY', '  resume-x  go now then stop here']);
  });

  it('reads a bare date as that calendar day', () => {
    strictEqual(daysAgo('2025-06-15', now), 0);
    strictEqual(daysAgo('2025-06-14', now), 1);
    strictEqual(daysAgo('not a date', now), null);
    strictEqual(dayWords('2024-12-31', now), 'Dec 31, 2024');
  });
});
