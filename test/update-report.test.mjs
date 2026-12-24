import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUpdateReport, formatUpdateRows, liveLines, outputTail } from '../src/update-report.mjs';
import { elapsedText, liveFrame, startLiveView } from '../src/update-live.mjs';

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

test('while it runs, every line shows from the start and one says what it is doing', () => {
  const cli = row({ key: 'cli', label: 'Runlist command', before: '1.0.0', after: '1.1.0', done: true });
  const claude = row({ key: 'claude', label: 'Claude Code' }), app = row({ key: 'app', label: 'Mac app' });
  assert.deepEqual(liveLines([cli, claude, app], claude, 'updating the plugin'), [
    'Runlist update', '',
    '  ✓ Runlist command   1.0.0 → 1.1.0',
    { key: 'claude', before: '  ', after: ' Claude Code       updating the plugin' },
    '  · Mac app           waiting',
  ]);
  const frame = plain(liveFrame(liveLines([cli, claude, app], claude, 'updating the plugin'), { elapsed: 64_000 })).replaceAll('\r', '');
  assert.match(frame, /  ⠋ Claude Code       updating the plugin  1m 04s\n/);
  assert.equal(elapsedText(9_900), '9s');
  for (const line of plain(liveFrame(['x'.repeat(200)], { columns: 40 })).split('\n')) assert.ok(line.replace('\r', '').length <= 39, 'a line never wraps, or the next frame lands in the wrong place');
});

test('the timer moves while this process waits for a command, and stop leaves nothing drawing', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runlist-live-')), file = path.join(dir, 'screen');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fd = openSync(file, 'w');
  const view = startLiveView({ fd, columns: 80 });
  view.show([{ key: 'cli', before: '', after: ' downloading' }]);
  spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1500)']);
  assert.equal(view.stop(), 1, 'one line is on screen');
  const drawn = readFileSync(file, 'utf8');
  assert.match(drawn, /⠙ downloading/);
  assert.match(drawn, /downloading  1s/);
  spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
  assert.equal(readFileSync(file, 'utf8').length, drawn.length);
  closeSync(fd);
});

test('only a terminal gets the live view, and the result replaces it', () => {
  const capture = isTTY => { const parts = []; return { isTTY, parts, write: text => parts.push(text) }; };
  for (const [out, verbose, live] of [[capture(true), false, true], [capture(false), false, false], [capture(true), true, false]]) {
    const shown = [];
    const report = createUpdateReport({ out, verbose, view: () => ({ show: lines => shown.push(lines), stop: () => 4 }) });
    report.working(report.row('codex', 'Codex'), 'updating');
    report.row('codex').after = '1.0.0';
    report.finish();
    assert.equal(shown.length, live ? 1 : 0);
    assert.equal(out.parts[0] === '\x1b[4A\x1b[J', live);
    assert.match(plain(out.parts.at(-1)), /✓ Codex   already on 1\.0\.0/);
  }
});
