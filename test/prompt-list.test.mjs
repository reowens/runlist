import { describe, it } from 'node:test';
import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { stripVTControlCharacters } from 'node:util';
import { dayWords, daysAgo, promptListLines } from '../src/prompt-list.mjs';

const now = new Date(2025, 5, 15, 12, 0, 0);
const at = (day, hour = 9) => new Date(2025, 5, day, hour).toISOString();
const list = (entries, options) => promptListLines(entries, { now, ...options }).map(stripVTControlCharacters);

describe('promptListLines', () => {
  it('groups by the day of the last save, newest first', () => {
    const lines = list([
      { name: 'resume-old', savedAt: '2025-01-02', created: '2025-01-02' },
      { name: 'resume-early', savedAt: at(15, 1), created: at(15, 1) },
      { name: 'resume-late', savedAt: at(15, 11), created: at(12), plan: 'checkout', next: 'Wire the retry path.' },
      { name: 'resume-yesterday', savedAt: at(14, 23), created: at(14, 23), tags: ['[+2 subagent]', 'branch fix/one'] },
      { name: 'resume-week', savedAt: at(8), created: at(8) },
      { name: 'resume-undated' },
    ]);
    deepStrictEqual(lines, [
      'TODAY',
      '  resume-late  checkout',
      '    Wire the retry path.',
      '    started Jun 12 · updated today',
      '  resume-early',
      '',
      'YESTERDAY',
      '  resume-yesterday  [+2 subagent]  branch fix/one',
      '',
      'LAST 7 DAYS',
      '  resume-week',
      '    saved Jun 8',
      '',
      'OLDER THAN A WEEK',
      '  resume-old',
      '    saved Jan 2',
      '',
      'NO DATE',
      '  resume-undated',
      '    no date',
    ]);
  });

  it('keeps every line inside the terminal and cuts the next move at a word', () => {
    const entry = { name: 'resume-checkout', plan: 'checkout-totals-and-refunds', next: 'Wire the retry path, then run the totals check against the saved receipts', savedAt: at(15), created: at(15) };
    for (const columns of [34, 40, 60, 90]) {
      const lines = list([entry], { columns });
      for (const line of lines) ok(line.length <= columns, `${columns}: ${line}`);
      ok(lines.some(line => line.includes('checkout-totals')), lines.join('\n'));
    }
    ok(list([entry], { columns: 40 }).includes('    Wire the retry path, then run the…'));
  });

  it('prints nothing from a file that could act on the terminal', () => {
    const lines = promptListLines([{ name: 'resume-x', next: 'go \x1b[2Jnow\x07\rthen', savedAt: at(15) }], { now });
    const next = lines.find(line => line.includes('go'));
    strictEqual(next, '    go now then');

    const titled = promptListLines([{ name: 'resume-x', next: 'go \x1b]0;title\x07now \x1b[31mthen\x1b[0m \x9b2Jstop', savedAt: at(15) }], { now })
      .find(line => line.includes('go'));
    strictEqual(titled, '    go now then stop');
  });

  it('reads a bare date as that calendar day', () => {
    strictEqual(daysAgo('2025-06-15', now), 0);
    strictEqual(daysAgo('2025-06-14', now), 1);
    strictEqual(daysAgo('not a date', now), null);
    strictEqual(dayWords('2024-12-31', now), 'Dec 31, 2024');
  });
});
