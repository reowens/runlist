import { describe, it, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, match, ok } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { findLineCitations, mapLine, parseZeroContextHunks, formatSuffix, citingFileSkipped, citationSettings } from '../src/line-citations.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

function git(...args) {
  const r = spawnSync('git', args, { cwd: tmpDir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

function write(rel, text) {
  mkdirSync(path.dirname(path.join(tmpDir, rel)), { recursive: true });
  writeFileSync(path.join(tmpDir, rel), text);
}

function read(rel) {
  return readFileSync(path.join(tmpDir, rel), 'utf8');
}

function commit(message) {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
}

function run(args) {
  return spawnSync('node', [BIN, ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

const doc = (title, body) => `---
type: doc
status: active
updated: 2025-01-01
---

# ${title}

${body}
`;

// garden.md, line by line: frontmatter is lines 1-5, the title line 7.
const GARDEN = [
  'Intro paragraph about the garden.', // 9
  '',                                  // 10
  '- Water the roses every morning.',  // 11
  '- Prune the hedge in spring.',      // 12
  '- Rake the gravel path.',           // 13
  '',                                  // 14
  '## Compost',                        // 15
  '',                                  // 16
  'Turn the compost heap weekly.',     // 17
  'Keep the lid on when it rains.',    // 18
].join('\n');

function setup() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-cite-'));
  git('init', '-q');
  write('runlist.config.mjs', "export const root = 'docs';\n");
  write('docs/garden.md', doc('Garden', GARDEN));
  commit('garden');
}

function citations(json) {
  return JSON.parse(json).warnings.filter(w => w.meta?.kind === 'line-citation');
}

describe('findLineCitations', () => {
  it('reads every citation form and skips URLs and fenced code', () => {
    const text = [
      'See `garden.md:11` and docs/garden.md:12-13, also `shed.md:4,9-10`.',
      'A [link](garden.md#L17-L18) and garden.md#L9.',
      'Restated `garden.md:11`, `:15`, `:17-18`.',
      'Elsewhere https://example.com/x/README.md#L3 and www.example.org/a.md:4.',
      '```',
      'garden.md:11 in a fence',
      '```',
    ].join('\n');
    const found = findLineCitations(text);
    deepStrictEqual(found.map(f => f.line), [1, 2, 3]);
    deepStrictEqual(found[0].cites.map(c => [c.token, c.items]), [
      ['garden.md', [{ from: 11, to: 11 }]],
      ['docs/garden.md', [{ from: 12, to: 13 }]],
      ['shed.md', [{ from: 4, to: 4 }, { from: 9, to: 10 }]],
    ]);
    deepStrictEqual(found[1].cites.map(c => [c.form, c.items, c.secondL]), [
      ['hash', [{ from: 17, to: 18 }], true],
      ['hash', [{ from: 9, to: 9 }], false],
    ]);
    deepStrictEqual(found[2].cites.map(c => [c.token, c.continuation ?? false, c.raw]), [
      ['garden.md', false, 'garden.md:11'],
      ['garden.md', true, ':15'],
      ['garden.md', true, ':17-18'],
    ]);
  });

  it('formats a suffix the way it was written', () => {
    const [{ cites }] = findLineCitations('a garden.md#L3-L5 b garden.md#L3-5 c garden.md:3,7-8');
    strictEqual(formatSuffix(cites[0], [{ from: 6, to: 8 }]), '#L6-L8');
    strictEqual(formatSuffix(cites[1], [{ from: 6, to: 8 }]), '#L6-8');
    strictEqual(formatSuffix(cites[2], [{ from: 4, to: 4 }, { from: 9, to: 10 }]), ':4,9-10');
  });
});

describe('mapLine', () => {
  it('places a kept line through -U0 hunks and names a changed one', () => {
    const hunks = parseZeroContextHunks('@@ -3,0 +4,2 @@\n@@ -10,2 +12 @@\n@@ -20 +20,0 @@\n');
    strictEqual(mapLine(hunks, 3).line, 3);
    strictEqual(mapLine(hunks, 4).line, 6);
    ok(mapLine(hunks, 10).hunk);
    ok(mapLine(hunks, 11).hunk);
    strictEqual(mapLine(hunks, 12).line, 13);
    ok(mapLine(hunks, 20).hunk);
    strictEqual(mapLine(hunks, 21).line, 21);
  });
});

describe('citation settings', () => {
  it('skips archived and dated citing files by default, and configured globs', () => {
    const config = { archiveDir: 'archived', citations: { skip: ['docs/notes/**'] } };
    const settings = citationSettings(config);
    ok(citingFileSkipped('docs/archived/old.md', settings, config));
    ok(citingFileSkipped('docs/review-2025-03-01.md', settings, config));
    ok(citingFileSkipped('docs/notes/a.md', settings, config));
    ok(!citingFileSkipped('docs/live.md', settings, config));
    strictEqual(citationSettings({ citations: false }), null);
  });
});

describe('runlist check line citations', () => {
  it('reports and rewrites a citation the diff places at a new line, blank lines included', () => {
    setup();
    write('docs/shed.md', doc('Shed', 'Roses: `garden.md:11`. Gap: `garden.md:14`. Compost: `garden.md:17-18`.'));
    commit('shed');
    write('docs/garden.md', doc('Garden', `New first line.\nAnother.\nA third.\n${GARDEN}`));
    commit('garden grows');

    const report = run(['check', '--json']);
    const found = citations(report.stdout);
    deepStrictEqual(found.map(w => [w.meta.status, w.meta.from, w.meta.now]), [
      ['shifted', 11, 14], ['shifted', 14, 17], ['shifted', 17, 20],
    ]);
    match(found[0].message, /now at line 14 of `docs\/garden\.md`/);

    const fixed = run(['check', '--fix-citations']);
    match(fixed.stdout, /Rewrote docs\/shed\.md:9 `garden\.md:11` → `:14`/);
    match(read('docs/shed.md'), /`garden\.md:14`\. Gap: `garden\.md:17`\. Compost: `garden\.md:20-21`/);
  });

  it('finds text a move sent to another file and leaves the line for a person', () => {
    setup();
    write('docs/shed.md', doc('Shed', 'Roses `garden.md:11` and compost `garden.md:17`.'));
    commit('shed');
    const moved = GARDEN.split('\n').slice(0, 6).join('\n');
    write('docs/garden.md', doc('Garden', `${moved}\n## Compost\n\nDetail moved to [the record](compost-record.md).`));
    write('docs/compost-record.md', doc('Compost record', 'Turn the compost heap weekly.\nKeep the lid on when it rains.'));

    const found = citations(run(['check', '--json']).stdout);
    deepStrictEqual(found.map(w => [w.meta.status, w.meta.file ?? null, w.meta.now]), [
      ['moved', 'docs/compost-record.md', 9],
    ]);
    const before = read('docs/shed.md');
    run(['check', '--fix-citations']);
    strictEqual(read('docs/shed.md'), before);
  });

  it('names an edited line, a gone line, an ambiguous one and one past the end', () => {
    setup();
    write('docs/shed.md', doc('Shed', [
      'Edit `garden.md:12`.',
      'Gone `garden.md:13`.',
      'Twice `garden.md:17`.',
      'Past `garden.md:40`.',
    ].join('\n')));
    commit('shed');
    const lines = GARDEN.split('\n').slice(0, 5);
    lines[3] = '- Prune the hedge in early spring.';
    lines.splice(4, 1);
    write('docs/garden.md', doc('Garden', lines.join('\n')));
    write('docs/a.md', doc('A', 'Turn the compost heap weekly.'));
    write('docs/b.md', doc('B', 'Turn the compost heap weekly.'));
    commit('garden edits');

    const found = citations(run(['check', '--json']).stdout);
    deepStrictEqual(found.map(w => w.meta.status), ['edited', 'gone', 'ambiguous', 'past-end']);
  });

  it('rewrites no line while any citation on it cannot be placed', () => {
    setup();
    write('docs/shed.md', doc('Shed', 'Both `garden.md:11` and `garden.md:13`.'));
    commit('shed');
    const lines = GARDEN.split('\n');
    lines.splice(4, 1);
    write('docs/garden.md', doc('Garden', `Top.\n${lines.join('\n')}`));
    commit('garden');
    const before = read('docs/shed.md');
    const result = run(['check', '--fix-citations', '--json']);
    strictEqual(read('docs/shed.md'), before);
    deepStrictEqual(citations(result.stdout).map(w => w.meta.status), ['shifted', 'gone']);
  });

  it('reads a citation written after the target changed against that later target', () => {
    setup();
    write('docs/garden.md', doc('Garden', `Top.\n${GARDEN}`));
    commit('garden');
    write('docs/shed.md', doc('Shed', 'Roses `garden.md:12`.'));
    commit('shed');
    strictEqual(citations(run(['check', '--json']).stdout).length, 0);
  });

  it('leaves uncommitted lines, dated files and configured globs unread', () => {
    setup();
    write('runlist.config.mjs', "export const root = 'docs';\nexport const citations = { skip: ['docs/notes/**'] };\n");
    write('docs/notes/a.md', doc('A', 'Roses `garden.md:11`.'));
    write('docs/visit-2025-02-01.md', doc('Visit', 'Roses `garden.md:11`.'));
    commit('notes');
    write('docs/garden.md', doc('Garden', `Top.\n${GARDEN}`));
    write('docs/shed.md', doc('Shed', 'Roses `garden.md:12`.'));
    commit('garden');
    write('docs/shed.md', doc('Shed', 'Roses `garden.md:12`.\nAnd `garden.md:9`.'));
    const report = JSON.parse(run(['check', '--json']).stdout);
    strictEqual(report.warnings.filter(w => w.meta?.kind === 'line-citation').length, 0);
    strictEqual(report.lineCitations.files, 1);
    strictEqual(report.lineCitations.uncommitted, 1);
    strictEqual(report.lineCitations.fresh, 1);
  });

  it('previews with --dry-run and writes nothing', () => {
    setup();
    write('docs/shed.md', doc('Shed', 'Roses `garden.md:11`.'));
    commit('shed');
    write('docs/garden.md', doc('Garden', `Top.\n${GARDEN}`));
    commit('garden');
    const before = read('docs/shed.md');
    const result = run(['check', '--fix-citations', '--dry-run']);
    match(result.stdout, /\[dry-run\] Would rewrite docs\/shed\.md:9/);
    strictEqual(read('docs/shed.md'), before);
  });
});
