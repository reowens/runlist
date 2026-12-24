import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateReport, formatUpdateRows, outputTail } from '../src/update-report.mjs';

const plain = text => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const row = fields => ({ before: null, after: null, text: null, left: false, failures: [], notes: [], ...fields });

test('each update is one aligned line, with its reason under it when it failed', () => {
  assert.equal(plain(formatUpdateRows([
    row({ label: 'Runlist command', before: '1.0.0', after: '1.0.0', failures: ['npm said no'] }),
    row({ label: 'Codex', before: '1.0.0', after: '1.1.0', notes: ['Warning: trust the hooks'] }),
    row({ label: 'Mac app', before: '1.1.0', after: '1.1.0' }),
    row({ label: 'OpenCode', left: true, text: 'not written by runlist' }),
  ])), [
    '  ✗ Runlist command   still on 1.0.0',
    '      npm said no',
    '  ✓ Codex             1.0.0 → 1.1.0',
    '      trust the hooks',
    '  ✓ Mac app           already on 1.1.0',
    '  – OpenCode          not written by runlist',
    '',
  ].join('\n'));
});

test('a failed command shows the end of what it printed, without its colours', () => {
  const tail = outputTail({ stdout: Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'), stderr: '\x1b[31mreal reason\x1b[0m\n' });
  assert.equal(tail.split('\n').length, 6);
  assert.match(tail, /  real reason$/);
});

test('only a terminal gets the line that says what is running, and it is cleared', () => {
  const capture = isTTY => { const parts = []; return { isTTY, parts, write: text => parts.push(text) }; };
  for (const [out, verbose, shown] of [[capture(true), false, true], [capture(false), false, false], [capture(true), true, false]]) {
    const report = createUpdateReport({ out, verbose });
    report.row('codex', 'Codex').after = '1.0.0';
    report.working('Codex');
    assert.equal(out.parts.some(text => text.includes('… Codex')), shown);
    report.finish();
    assert.equal(out.parts.at(-2) === '\r\x1b[2K', shown);
  }
});
