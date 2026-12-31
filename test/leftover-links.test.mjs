import { describe, it, afterEach } from 'node:test';
import { strictEqual, match, doesNotMatch, ok } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

const git = (...args) => {
  const r = spawnSync('git', args, { cwd: tmpDir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
};
const read = rel => readFileSync(path.join(tmpDir, rel), 'utf8');
function write(rel, text) {
  mkdirSync(path.dirname(path.join(tmpDir, rel)), { recursive: true });
  writeFileSync(path.join(tmpDir, rel), text);
}
function run(...args) {
  const r = spawnSync('node', [BIN, ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
const plan = (title, body) => `---\ntype: plan\nstatus: active\nupdated: 2025-01-01\n---\n\n# ${title}\n\n${body}\n`;

const RECORD = ['# Snapshot', '', 'Of [Lamp](../../lamp.md).', '', '1', '2', '3', '4', '5', 'Copied: [Lamp](../../lamp.md#d1).', ''].join('\n');

function setup({ config = '' } = {}) {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-leftover-'));
  git('init', '-q');
  write('runlist.config.mjs', `export const root = 'docs';\nexport const excludeDirs = ['assets'];\n${config}`);
  write('docs/plans/lamp.md', plan('Lamp', '<a id="shelf"></a>[Shelf](./shelf.md)\n\n## Closeout\n\nInstalled.'));
  write('docs/plans/shelf.md', plan('Shelf', '<a id="lamp"></a>[Lamp](lamp.md#d1)\n<x-card>[Lamp](lamp.md)</x-card>'));
  write('docs/notes.md', '# Notes\n\nNo header here.\n\n1\n2\n3\n4\n5\n6\n\nSee [Lamp](plans/lamp.md).\n');
  write('docs/plans/assets/lamp/snapshot.md', RECORD);
  write('README.md', '# Shop\n\nRead [Lamp](docs/plans/lamp.md) and [other](docs/plans/other-lamp.md).\n');
  write('.claude/commands/lamp.md', 'Open [the plan](../../docs/plans/lamp.md).\n\n`[code](../../docs/plans/lamp.md)`\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'lamp');
}

describe('links a move leaves behind', () => {
  it('repoints a link after an inline tag, both ways, and leaves a custom element alone', () => {
    setup();
    run('archive', 'docs/plans/lamp.md');
    match(read('docs/archived/lamp.md'), /<a id="shelf"><\/a>\[Shelf\]\(\.\.\/plans\/shelf\.md\)/);
    match(read('docs/plans/shelf.md'), /<a id="lamp"><\/a>\[Lamp\]\(\.\.\/archived\/lamp\.md#d1\)/);
    match(read('docs/plans/shelf.md'), /<x-card>\[Lamp\]\(lamp\.md\)<\/x-card>/);
  });

  it('lists them on rename too, and repoints them with --fix-refs', () => {
    setup();
    const notes = read('docs/notes.md');
    match(run('rename', 'docs/plans/lamp.md', 'lantern', '-n'), /docs\/notes\.md:12/);
    match(run('rename', 'docs/plans/lamp.md', 'lantern'), /docs\/notes\.md:12/);
    strictEqual(read('docs/notes.md'), notes, 'Markdown without frontmatter is not edited unasked');
    match(run('rename', 'docs/plans/lantern.md', 'lamp', '--fix-refs'), /Renamed/);
    match(run('rename', 'docs/plans/lamp.md', 'torch', '--fix-refs'), /Repointed links in 4 other files/);
    match(read('docs/notes.md'), /\[Lamp\]\(plans\/torch\.md\)/);
  });

  it('lists the links it does not edit, changes none, and names a command that repoints them', () => {
    setup();
    const readme = read('README.md');
    const dry = run('archive', 'docs/plans/lamp.md', '-n');
    match(dry, /4 links in 4 other files would still point at the old path/);
    const out = run('archive', 'docs/plans/lamp.md');
    match(out, /4 links in 4 other files still point at the old path/);
    for (const place of ['README.md:3', 'docs/notes.md:12', '.claude/commands/lamp.md:1', 'docs/plans/assets/lamp/snapshot.md:10']) ok(out.includes(place), place);
    strictEqual(read('README.md'), readme);
    strictEqual(read('docs/plans/assets/lamp/snapshot.md').split('\n')[9], RECORD.split('\n')[9]);

    const [, args] = /`runlist (refs [^`]+)`/.exec(out);
    match(run(...args.split(' ')), /Repointed links in 4 other files/);
    match(read('README.md'), /\[Lamp\]\(docs\/archived\/lamp\.md\) and \[other\]\(docs\/plans\/other-lamp\.md\)/);
    match(read('.claude/commands/lamp.md'), /\(\.\.\/\.\.\/docs\/archived\/lamp\.md\)\.\n\n`\[code\]\(\.\.\/\.\.\/docs\/plans\/lamp\.md\)`/);
    match(read('docs/plans/assets/lamp/snapshot.md').split('\n')[9], /archived\/lamp\.md#d1/);
    doesNotMatch(run(...args.split(' ')), /other file/);
  });

  it('--fix-refs repoints them in the same run, and a dry run writes nothing', () => {
    setup();
    match(run('archive', 'docs/plans/lamp.md', '--fix-refs', '-n'), /Would repoint links in 4 other files/);
    match(read('README.md'), /docs\/plans\/lamp\.md/);
    const out = run('archive', 'docs/plans/lamp.md', '--fix-refs', '--show-files');
    match(out, /Repointed links in 4 other files/);
    match(read('README.md'), /docs\/archived\/lamp\.md/);
  });

  it('never edits a file whose checksum is recorded, or one listed in codeRefsUntouched', () => {
    setup({ config: "export const codeRoots = ['src'];\nexport const codeRefsUntouched = ['README.md'];\n" });
    // The move repoints the record's header first, so the checksum that must
    // hold is the one of the text it leaves.
    run('archive', 'docs/plans/lamp.md');
    const left = read('docs/plans/assets/lamp/snapshot.md');
    write('docs/plans/assets/lamp/SHA256SUMS', `${createHash('sha256').update(left).digest('hex')}  snapshot.md\n`);
    const out = run('refs', 'docs/plans/lamp.md', 'docs/archived/lamp.md', '--fix');
    match(out, /Not repointed: docs\/plans\/assets\/lamp\/snapshot\.md .*checksum is recorded in .*SHA256SUMS/);
    match(out, /Not repointed: README\.md is listed in codeRefsUntouched/);
    strictEqual(read('docs/plans/assets/lamp/snapshot.md'), left);
    match(read('README.md'), /docs\/plans\/lamp\.md/);
    match(read('.claude/commands/lamp.md'), /docs\/archived\/lamp\.md/);
  });

  it('says so when a plan comes back out of the archive, and works without Git', () => {
    setup();
    run('archive', 'docs/plans/lamp.md', '--fix-refs');
    const back = run('set', 'active', 'docs/archived/lamp.md');
    match(back, /other files still point at the old path/);
    rmSync(path.join(tmpDir, '.git'), { recursive: true, force: true });
    const live = existsSync(path.join(tmpDir, 'docs/plans/lamp.md')) ? 'docs/plans/lamp.md' : 'docs/lamp.md';
    match(run('archive', live), /Archived/);
  });
});
