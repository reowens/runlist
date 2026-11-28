import { describe, it, afterEach } from 'node:test';
import { strictEqual } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('closed stdout', () => {
  it('exits 0 with nothing on stderr when the reader stops early', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-epipe-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs'));
    writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), "export const root = 'docs';\n");
    // Far more than a pipe buffer holds, so the write after `head` exits fails.
    const lines = Array.from({ length: 600 }, (_, i) => `line ${i} ${'x'.repeat(400)}`);
    writeFileSync(path.join(tmpDir, 'docs', 'a.md'), `---\ntype: doc\nstatus: current\n---\n# A\n\n${lines.join('\n')}\n`);

    const result = spawnSync('bash', ['-c', `set -o pipefail; node "${BIN}" show docs/a.md --section A | head -1 >/dev/null`], {
      cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' },
    });
    strictEqual(result.stderr, '');
    strictEqual(result.status, 0);
  });
});
