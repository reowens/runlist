import { describe, it, afterEach } from 'node:test';
import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createSlugger, documentAnchors, documentHeadings, fragmentLinks, githubSlug, headingText } from '../src/anchors.mjs';
import { buildIndex } from '../src/index.mjs';
import { resolveConfig } from '../src/config.mjs';

const cleanup = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop(), { recursive: true, force: true });
});

// Each slug below is what GitHub's renderer (github-slugger 2.0.0) gives the
// heading; the fixture was checked against it.
const HEADINGS = [
  ['# ⚠️ Warn here', '️-warn-here'],
  ['## Done ✅', 'done-'],
  ['## § 4 — The `code_x` part', '-4--the-code_x-part'],
  ['## Phase 2: Lamps — shipped (abc1234)', 'phase-2-lamps--shipped-abc1234'],
  ['## foo_bar _em_ __strong__ *star*', 'foo_bar-em-strong-star'],
  ['## Link [the text](other.md) &amp; more', 'link-the-text--more'],
  ['## Café Über 2', 'café-über-2'],
  ['## Ⓐ circled ² super', 'ⓐ-circled--super'],
  ['## 1. Numbered: a/b (c) [d]', '1-numbered-ab-c-d'],
  ['## Trailing hashes ##', 'trailing-hashes'],
  ['## Escaped \\_under\\_ and \\*star\\*', 'escaped-_under_-and-star'],
  ['## <a id="custom"></a>Anchor inside', 'anchor-inside'],
  ['## A → B · C', 'a--b--c'],
];

describe('githubSlug and headingText', () => {
  for (const [line, slug] of HEADINGS) {
    it(`slugs ${JSON.stringify(line)}`, () => {
      strictEqual(githubSlug(headingText(line.replace(/^#+\s+/, '').replace(/\s+#+$/, ''))), slug);
    });
  }

  it('numbers duplicates as GitHub does, never reusing a taken slug', () => {
    const slug = createSlugger();
    deepStrictEqual(['Repeat', 'Repeat', 'Repeat-1', 'Repeat', 'Other'].map(slug), ['repeat', 'repeat-1', 'repeat-1-1', 'repeat-2', 'other']);
  });
});

describe('documentHeadings', () => {
  it('reads ATX and setext headings outside fences and frontmatter, with file lines', () => {
    const raw = [
      '---', 'title: x', '---', // lines 1-3
      '# Top', // 4
      '', '```', '## Not a heading', '```', // 5-8
      'Setext title', '===', // 9-10
      '', 'Second one', '---', // 11-13
      '', '~~~~', '# fenced', '~~~', '# still fenced', '~~~~', // 14-19
      '## Done ✅', '## Done ✅', // 20-21
    ].join('\n');
    deepStrictEqual(documentHeadings(raw).map(h => [h.slug, h.line]), [
      ['top', 4], ['setext-title', 9], ['second-one', 12], ['done-', 20], ['done--1', 21],
    ]);
  });

  it('does not take a thematic break after a blank line or a list for a heading', () => {
    deepStrictEqual(documentHeadings('para\n\n---\n- item\n---\n').map(h => h.slug), []);
  });

  it('adds explicit ids and names outside code', () => {
    const anchors = documentAnchors('# Title\n<a id="one"></a>\n<span name=\'two\'>x</span>\n`<a id="three">`\n```\n<a id="four">\n```\n');
    deepStrictEqual([...anchors.keys()], ['title', 'one', 'two']);
  });
});

describe('fragmentLinks', () => {
  it('reads links with fragments into Markdown, with lines, and leaves the rest', () => {
    const raw = [
      '---', 'title: x', '---',
      'See [a](other.md#some-part) and [b](#local) and [c](<sp ace.md#x%C3%A9>).',
      '[line](other.md#L12) [lines](other.md#L3-L9) [file](pic.png#frag) [web](https://x.test/a.md#y)',
      '`[code](other.md#skip)`',
      '```', '[fenced](other.md#skip)', '```',
      '[prefixed](other.md#user-content-part) [bare](other.md)',
    ].join('\n');
    deepStrictEqual(fragmentLinks(raw).map(l => [l.line, l.href, l.fragment]), [
      [4, 'other.md', 'some-part'], [4, '', 'local'], [4, 'sp ace.md', 'xé'], [10, 'other.md', 'part'],
    ]);
  });
});

function repo(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'runlist-anchors-'));
  cleanup.push(root);
  mkdirSync(path.join(root, '.git'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const doc = (title, body) => `---\ntype: doc\nstatus: active\nupdated: 2026-01-01\n---\n# ${title}\n\n${body}\n`;

describe('runlist check: body link anchors', () => {
  it('warns for a fragment no heading or id matches, naming both ends', async () => {
    const root = repo({
      'docs/target.md': doc('Target', '## Lamp wiring\n\n<a id="kept"></a>\n\n## Shade colours\n'),
      'docs/source.md': doc('Source', [
        '[ok](target.md#lamp-wiring) [kept](target.md#kept) [self](#source)',
        '[bad](target.md#lamp-wirin)',
        '[gone](target.md#nothing-like-it-at-all) [selfbad](#nope-nope-nope)',
        '[missing file](absent.md#x)',
      ].join('\n')),
    });
    const config = await resolveConfig(root);
    const index = buildIndex(config, { bodyChecks: true });
    const found = index.warnings.filter(w => w.meta?.kind === 'body-link-anchor');
    deepStrictEqual(found.map(w => [w.path, w.line, w.meta.fragment, w.meta.target, w.meta.nearest?.line ?? null]), [
      ['docs/source.md', 9, 'lamp-wirin', 'docs/target.md', 8],
      ['docs/source.md', 10, 'nothing-like-it-at-all', 'docs/target.md', null],
      ['docs/source.md', 10, 'nope-nope-nope', 'docs/source.md', null],
    ]);
    strictEqual(found[0].message, 'docs/source.md:9 body link `target.md#lamp-wirin` names no heading or id `lamp-wirin` in docs/target.md; nearest is `#lamp-wiring` at docs/target.md:8.');
    ok(!/:\d/.test(found[0].meta.flag), 'the flag text carries no line, so an edit above it keeps the same flag');
    ok(index.docs.find(d => d.path === 'docs/source.md').warnings.some(w => w.meta?.kind === 'body-link-anchor'));
  });

  it('leaves an archived document\'s links as written', async () => {
    const root = repo({
      'docs/target.md': doc('Target', ''),
      'docs/archived/old.md': '---\ntype: doc\nstatus: archived\nupdated: 2026-01-01\n---\n# Old\n\n[x](../target.md#gone)\n',
    });
    const config = await resolveConfig(root);
    strictEqual(buildIndex(config, { bodyChecks: true }).warnings.filter(w => w.meta?.kind === 'body-link-anchor').length, 0);
  });
});

describe('runlist check: typed counts', () => {
  it('warns when a counted heading and its list items differ, counting top-level items and table rows', async () => {
    const { typedCountFindings } = await import('../src/typed-counts.mjs');
    const raw = [
      '## Right (2)', '- a', '  - nested, not counted', '- b',
      '## Table (2)', '| h |', '|---|', '| r1 |', '| r2 |',
      '## Wrong (3)', '- only one',
      '## Groups (3)', '### Part one (1)', '- x', '### Part two (2)', '- y', '- z',
      '## Prose only (1)', 'Some words.',
      '## Empty (0)', 'Nothing here.',
      '## Year (2027)', '- a',
      '## Clause 28(3)', '- a',
      '## Fenced (1)', '- real', '```', '- not an item', '```',
    ].join('\n');
    deepStrictEqual(typedCountFindings(raw).map(f => [f.line, f.count, f.items, f.rows]), [[10, 3, 1, 0], [18, 1, 0, 0]]);
  });
});
