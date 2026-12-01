import { describe, it } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { detectMarker, findActivePhase, isPhaseHeading, matchSections, phaseTally, phaseMarkerConflict, summarizePhases, walkChecklist, walkSections } from '../src/section.mjs';

// Every heading below is synthetic. Each one preserves the SHAPE of a heading
// form measured against a real plan corpus — marker-before-the-word, a
// qualifier inverting a done-word, commentary-vs-phase, a glyph outranking
// prose, emoji-presentation selectors, sub-section boxes — with a neutral
// vocabulary. The shape is what the reader parses; the words never mattered.

const h3 = heading => ({ level: 3, heading });
const STATUS_GLYPHS = [
  { kind: 'shipped', glyphs: ['✅', '☑', '✔', '✓'] },
  { kind: 'skipped', glyphs: ['⏭'] },
  { kind: 'in-progress', glyphs: ['🟡', '🟨', '🔄'] },
  { kind: 'blocked', glyphs: ['🚧', '🔴'] },
  { kind: 'todo', glyphs: ['⬜', '⬛', '◻', '☐'] },
];

describe('isPhaseHeading', () => {
  it('counts a plain phase heading', () => {
    ok(isPhaseHeading(h3('Phase 1 — Import route')));
    ok(isPhaseHeading(h3('Phase 0: Config loader unification')));
    ok(isPhaseHeading(h3('phase 12 lowercase')));
  });

  it('counts a phase whose marker sits BEFORE the word Phase', () => {
    // The test was anchored at ^phase, so these were not phases at all — an
    // empty phase set, not a miscount; whole plans lost their visible phases.
    ok(isPhaseHeading(h3('⬜ Phase 1 — Import route + schema')));
    ok(isPhaseHeading(h3('✅ Phase 2 — delete the duplicated helpers')));
    ok(isPhaseHeading(h3('🟡 Phase 3 — in flight')));
    ok(isPhaseHeading(h3('🚧 Phase 4')));
    ok(isPhaseHeading(h3('⏭ Phase 5')));
  });

  it('counts a phase led by a glyph in emoji-presentation form', () => {
    // The base codepoint plus a variation selector. `detectMarker` is a
    // substring test so it never noticed, but the decoration strip is a
    // character CLASS — the selector sits between glyph and space, is not \s,
    // and ended the run, so these were not phase headings at all while their
    // bare-codepoint twins were.
    for (const heading of ['⏭️ Phase 3 — superseded', '☑️ Phase 2 — done', '✔️ Phase 4 — done', '✓️ Phase 5 — done']) {
      ok(isPhaseHeading(h3(heading)), heading);
    }
    // The bare forms must keep working.
    for (const heading of ['⏭ Phase 3', '☑ Phase 2', '✔ Phase 4', '✓ Phase 5']) {
      ok(isPhaseHeading(h3(heading)), heading);
    }
  });

  it('keeps leading-decoration and marker glyph vocabularies in parity', () => {
    for (const { kind, glyphs } of STATUS_GLYPHS) {
      for (const glyph of glyphs) {
        const heading = `${glyph} Phase 9`;
        ok(isPhaseHeading(h3(heading)), heading);
        strictEqual(detectMarker(heading), kind, heading);
      }
    }
  });

  it('counts a phase behind emphasis punctuation, alone or with a marker', () => {
    ok(isPhaseHeading(h3('**Phase 6 — bolded**')));
    ok(isPhaseHeading(h3('_Phase 7_')));
    ok(isPhaseHeading(h3('`Phase 8`')));
    ok(isPhaseHeading(h3('**⬜ Phase 9**')));
    ok(isPhaseHeading(h3('⬜ ✅ Phase 10 — two markers')));
  });

  it('rejects commentary ABOUT a phase', () => {
    // Worse than a miscount: findActivePhase ranks blocked above todo, so
    // "Phase 3 smoke findings — BLOCKER" was picked as the active phase over
    // a real unstarted one.
    ok(!isPhaseHeading(h3('Phase 1 outcome (2026-06-12)')));
    ok(!isPhaseHeading(h3('Phase 3 progress (2026-06-12, in-flight)')));
    ok(!isPhaseHeading(h3('Phase 3 smoke findings (2026-06-12) — BLOCKER, decision needed')));
    ok(!isPhaseHeading(h3('Phase 2 notes')));
    ok(!isPhaseHeading(h3('Phase 4 retro')));
    ok(!isPhaseHeading(h3('⬜ Phase 5 outcome')), 'decoration does not smuggle commentary back in');
  });

  it('rejects only corpus-proven compound commentary shapes', () => {
    const commentary = [
      'Phase 2a status snapshot (post-2a.3) — ✅ shipped',
      'Phase 2b gap-check 2026-04-30 — ✅ shipped',
      '✅ Phase 5E execution status — decision answered',
      'Phase 0 audit results — completed ✅',
      'Phase 3 inventory findings (2026-08-03) — ✅ shipped',
      'Phase 1 deviations + open questions — ✅ shipped',
      'Phase 2 deviations and notes — ✅ shipped',
      '✅ Phase 1 design — researched 2026-08-21',
      'Phase 3 shape — worked out 2026-08-23',
      'Phase 1 sub-phases',
    ];
    for (const heading of commentary) ok(!isPhaseHeading(h3(heading)), heading);

    const genuine = [
      'Phase 1 — Status updates and system messages ⬜',
      'Phase 2.7 — Audit cleanup ⬜',
      'Phase 1 — Design the API ⬜',
      'Phase 2 — Shape the event payload ⬜',
      'Phase 4.1 pre-plan — shared compliance records 🟡',
      'Phase 6 — gap-check triage + remediation ⬜',
      'Phase 7 sub-phase plan ⬜',
    ];
    for (const heading of genuine) ok(isPhaseHeading(h3(heading)), heading);
  });

  it('still counts a phase whose TITLE merely contains a commentary word', () => {
    // The exclusion is "phase <id> <noun>", not "the word appears somewhere".
    // Over-excluding hides real work, which is the worse failure.
    ok(isPhaseHeading(h3('Phase 2 — review the query planner')));
    ok(isPhaseHeading(h3('Phase 3 — smoke test harness')));
    ok(isPhaseHeading(h3('Phase 4 — outcome tracking for retries')));
  });

  it('rejects non-phase headings and wrong levels', () => {
    ok(!isPhaseHeading(h3('Problem')));
    ok(!isPhaseHeading(h3('Phasing out the old API')), 'word boundary, not a prefix match');
    ok(!isPhaseHeading({ level: 2, heading: 'Phase 1' }));
    ok(!isPhaseHeading({ level: 4, heading: 'Phase 1' }));
  });

  it('rejects phase-shaped file-manifest entries by H2 ancestry', () => {
    for (const ancestor of ['Files', 'Files Changed (anticipated)', 'Files in scope', 'Files to touch', '**Files Involved**']) {
      const phase = walkSections(`## ${ancestor}\n\n### Phase 1 — Import route\n`)
        .find(section => section.level === 3);
      ok(!isPhaseHeading(phase), ancestor);
    }

    const genuine = walkSections('## Filesystem migration\n\n### Phase 1 — Import route\n')
      .find(section => section.level === 3);
    ok(isPhaseHeading(genuine), 'the Files word boundary must not hide Filesystem work');
  });
});

describe('detectMarker', () => {
  it('reads a marker wherever it sits in the heading', () => {
    strictEqual(detectMarker('Phase 1 ✅'), 'shipped');
    strictEqual(detectMarker('✅ Phase 1'), 'shipped');
    strictEqual(detectMarker('Phase 1 — done (2026-06-12) — notes'), 'shipped');
  });

  it('reads the lightweight success mark emitted by dotmd', () => {
    strictEqual(detectMarker('✓ Phase 1'), 'shipped');
    strictEqual(detectMarker('✓️ Phase 1'), 'shipped');
    strictEqual(detectMarker('Phase 1 ✓'), 'shipped');
    strictEqual(detectMarker('Phase 1 ✓ — not started elsewhere'), 'shipped');
  });

  it('reads prose state words, not only glyphs', () => {
    strictEqual(detectMarker('Phase 0: Config Loader Unification — COMPLETE'), 'shipped');
    strictEqual(detectMarker('Phase 3 — not started'), 'todo');
    strictEqual(detectMarker('Phase 2 — WIP'), 'in-progress');
  });

  it('knows 🟡 for in-progress', () => {
    // Used more than twice as often as 🚧 in the corpus measured.
    strictEqual(detectMarker('Phase 0 — Feed ingestion spike 🟡'), 'in-progress');
  });

  it('returns null when nothing is readable', () => {
    strictEqual(detectMarker('Phase S1: Audit trail groundwork'), null);
    strictEqual(detectMarker('Phase 4'), null);
  });

  describe('a glyph outranks a prose word', () => {
    // All three reproduce a shape found in the corpus. In each the prose word
    // is about something else in the sentence, and interleaved first-match-wins
    // order called them all shipped — so findActivePhase skipped a phase the
    // author had explicitly marked unstarted.
    it('the prose word describes a different noun', () => {
      strictEqual(
        detectMarker('⬜ Phase 4: Retry budget rework (scoping COMPLETE 2026-08-05)'),
        'todo',
        'the SCOPING completed, not the phase',
      );
      strictEqual(
        detectMarker('Phase 2 — schema migrated ⬜ todo (column rename half DONE)'),
        'todo',
        'half a RENAME is done, not the phase',
      );
      strictEqual(
        detectMarker('Phase 3 (original scope) — ⏭ superseded by the shipped Phase 3 above'),
        'skipped',
        'a DIFFERENT phase shipped',
      );
    });

    it('prose still decides when no glyph is present', () => {
      strictEqual(detectMarker('Phase 0: Config Loader Unification — COMPLETE'), 'shipped');
      strictEqual(detectMarker('Phase 9 — blocked on vendor'), 'blocked');
    });

    it('a qualifier inverts the word it modifies', () => {
      // Both read as shipped before these patterns landed, so findActivePhase
      // skipped a phase whose own checklist still had open boxes.
      strictEqual(detectMarker('Phase C: Queue draining & backpressure — Mostly Done'), 'in-progress');
      strictEqual(detectMarker('Phase 2 — Cache tiers & eviction (PARTIALLY COMPLETE)'), 'in-progress');
      strictEqual(detectMarker('Phase 3 — half done'), 'in-progress');
      strictEqual(detectMarker('Phase 4 — not done yet'), 'todo');
      strictEqual(detectMarker('Phase 5 — never shipped'), 'todo');
    });

    it('an unqualified done-word still reads as shipped', () => {
      strictEqual(detectMarker('Phase 1 — COMPLETE'), 'shipped');
      strictEqual(detectMarker('Phase 2 — shipped 2026-05-01'), 'shipped');
    });

    it('priority order still decides within a tier', () => {
      strictEqual(detectMarker('Phase 5 ✅ ⬜'), 'shipped', 'two glyphs: priority order holds');
      strictEqual(detectMarker('Phase 6 — complete, todo cleanup'), 'shipped', 'two prose words: priority order holds');
    });
  });
});

describe('phaseMarkerConflict', () => {
  const phase = (heading, body) => walkSections(`## Phases\n\n### ${heading}\n\n${body}\n`).find(isPhaseHeading);

  it('keeps started boxes unfinished, leaves closed ones out and stops at the next subsection', () => {
    const body = '- [x] Done\n* [~] Partial\n  - [~] Nested partial\n- [ ] Open\n- [-] Closed\n#### Evidence\n- [x] Separate box\n- [~] Separate partial';
    deepStrictEqual(phaseTally(phase('Phase 1 ✅', body)), { checked: 1, unchecked: 3, total: 4 });
    deepStrictEqual(phaseMarkerConflict(phase('Phase 1 ✅', body)), {
      declared: 'shipped', implied: 'in progress', checked: 1, unchecked: 3, total: 4,
    });
    strictEqual(phaseMarkerConflict(phase('Phase 1 ⬜', '- [x] Done\n- [~] Partial')), null);
    strictEqual(phaseMarkerConflict(phase('Phase 1 🟨', '- [~] Partial')), null);
    deepStrictEqual(phaseTally(phase('Phase 1 ⬜', '- [~] Partial')), { checked: 0, unchecked: 1, total: 1 });
  });

  it('flags shipped with an open box', () => {
    const c = phaseMarkerConflict(phase('Phase 2 — Retry backoff ✅ shipped', '- [x] a\n- [x] b\n- [x] c\n- [ ] d'));
    strictEqual(c.declared, 'shipped');
    strictEqual(c.implied, 'in progress');
    strictEqual(c.checked, 3);
    strictEqual(c.total, 4);
  });

  it('flags todo with every box checked', () => {
    const c = phaseMarkerConflict(phase('⬜ Phase 14 — token store', '- [x] a\n- [x] b'));
    strictEqual(c.declared, 'todo');
    strictEqual(c.implied, 'shipped');
  });

  it('is silent when the marker and the tally agree', () => {
    strictEqual(phaseMarkerConflict(phase('Phase 1 ✅', '- [x] a\n- [x] b')), null);
    strictEqual(phaseMarkerConflict(phase('Phase 1 ⬜', '- [ ] a\n- [ ] b')), null);
  });

  it('is silent on judgements a tally cannot refute', () => {
    // blocked at 0/7 is coherent; skipped is a decision; in-progress with
    // everything checked usually means work the checklist does not enumerate.
    // Including these took the count 13 → 19 on a real corpus, every extra
    // one arguable.
    strictEqual(phaseMarkerConflict(phase('Phase 2 🚧 blocked', '- [ ] a\n- [ ] b')), null);
    strictEqual(phaseMarkerConflict(phase('Phase 3 ⏭ skipped', '- [ ] a')), null);
    strictEqual(phaseMarkerConflict(phase('Phase 4 🟡', '- [x] a\n- [x] b')), null);
  });

  it('is silent with no checklist and with no marker', () => {
    strictEqual(phaseMarkerConflict(phase('Phase 5 ✅ shipped', 'prose only, no boxes')), null);
    strictEqual(phaseMarkerConflict(phase('Phase 6 — no marker', '- [x] a\n- [ ] b')), null);
  });

  it('counts only the phase\'s own boxes, not a sub-section\'s', () => {
    const s = walkSections('## Phases\n\n### Phase 1 ✅\n\n- [x] mine\n\n#### Sub\n\n- [ ] not mine\n').find(isPhaseHeading);
    strictEqual(phaseMarkerConflict(s), null, 'the nested open box is not this phase\'s evidence');
  });
});

describe('summarizePhases and findActivePhase', () => {
  const body = [
    '## Phases',
    '',
    '### ✅ Phase 1 — shipped work',
    '',
    '### Phase 2 outcome (2026-06-12) — BLOCKER',
    '',
    '### ⬜ Phase 3 — the real next one',
    '',
  ].join('\n');

  it('counts marker-led phases and skips commentary', () => {
    const summary = summarizePhases(walkSections(body));
    strictEqual(summary.total, 2, 'the outcome heading is not a phase');
    deepStrictEqual(summary.counts, { shipped: 1, todo: 1 });
  });

  it('picks the real unstarted phase over a blocked-looking retrospective', () => {
    const active = findActivePhase(walkSections(body));
    strictEqual(active.heading, '⬜ Phase 3 — the real next one');
  });

  it('treats a phase with no readable marker as todo', () => {
    const summary = summarizePhases(walkSections('## Phases\n\n### Phase S1: Audit trail groundwork\n'));
    deepStrictEqual(summary.counts, { todo: 1 });
  });

  it('ignores manifest copies in summaries and active-phase selection', () => {
    const sections = walkSections([
      '## Phases',
      '',
      '### Phase 1 — shipped work ✅',
      '',
      '### Phase 2 — real next work ⬜',
      '',
      '## Files Changed (anticipated)',
      '',
      '### Phase 1 — files already changed',
      '',
      '### Phase 2 — files to change 🚧',
      '',
    ].join('\n'));
    const summary = summarizePhases(sections);
    strictEqual(summary.total, 2);
    deepStrictEqual(summary.counts, { shipped: 1, todo: 1 });
    strictEqual(findActivePhase(sections).heading, 'Phase 2 — real next work ⬜');
  });
});

it('excludes dated execution receipts while retaining executable phase names', () => {
  for (const title of [
    'Phase 1 execution, October 9, 2026 PDT',
    'Phase 5 completed-work record, October 9, 2026 PDT',
    'Phase 5 personal billing acceptance, October 10, 2026 PDT',
    'Phase 5 portal attempt, closed October 10, 2026 PDT',
  ]) ok(!isPhaseHeading({ level: 3, heading: title }), title);
  for (const title of ['Phase 1 execution', 'Phase 5 portal attempt', 'Phase 2: billing acceptance']) {
    ok(isPhaseHeading({ level: 3, heading: title }), title);
  }
});


it('excludes dated receipts and recorded mechanics without hiding executable work', () => {
  const receipts = [
    'Phase 1 receipts, 2026-10-19',
    'Phase 2 state, 2026-10-19',
    'Phase 3 verification, October 19, 2026',
    'Phase 4 build, 2026-10-19',
    'Phase 5 shaping walk, 2026-10-19',
    'Phase 6 mechanics, recorded',
    '🟨 Phase 7 receipts, 2026-10-19',
  ];
  for (const heading of receipts) ok(!isPhaseHeading(h3(heading)), heading);
  for (const heading of [
    'Phase 1 receipts',
    'Phase 2 state',
    'Phase 3 verification',
    'Phase 4 build',
    'Phase 5 shaping walk',
    'Phase 6 mechanics',
    'Phase 7 build, validate and ship',
    'Phase 8 verification, 2026 integration cases',
    'Phase 9 — build, 2026-10-19',
    'Phase 10 mechanics, record the result',
  ]) ok(isPhaseHeading(h3(heading)), heading);

  const sections = walkSections([
    '## Phases',
    '### Phase 0: Previous work ✅',
    ...receipts.map(heading => `### ${heading}`),
    '### Phase 8: Next work ⬜',
  ].join('\n'));
  deepStrictEqual(summarizePhases(sections).counts, { shipped: 1, todo: 1 });
  strictEqual(summarizePhases(sections).total, 2);
  strictEqual(findActivePhase(sections).heading, 'Phase 8: Next work ⬜');
});

it('keeps a partial glyph unfinished even when its prose says local work is complete', () => {
  for (const heading of [
    '🟨 Phase 1: Local code verified',
    '🟨️ Phase 1: Local code complete',
    'Phase 1: Boundary 🟨 local code complete',
  ]) {
    ok(isPhaseHeading(h3(heading)), heading);
    strictEqual(detectMarker(heading), 'in-progress', heading);
  }
  const sections = walkSections([
    '### Phase 0: Previous work ✅',
    '### Phase 1: Unstarted ⬜',
    '### 🟨 Phase 2: Local code complete',
  ].join('\n'));
  deepStrictEqual(summarizePhases(sections).counts, { shipped: 1, todo: 1, 'in-progress': 1 });
  strictEqual(findActivePhase(sections).heading, '🟨 Phase 2: Local code complete');
});

describe('matchSections', () => {
  const sections = walkSections(['## Phase 10 — Paint', '## Phase 1', '## Phase 1 — Prime ⬜', '## Notes on phase 1'].join('\n'));

  it('ranks exact, then the same leading number, then prefix, then substring, in document order within each', () => {
    deepStrictEqual(matchSections(sections, 'phase 1').map(s => s.heading),
      ['Phase 1', 'Phase 1 — Prime ⬜', 'Phase 10 — Paint', 'Notes on phase 1']);
  });

  it('ranks a heading with the same leading number above longer numbers it prefixes', () => {
    const numbered = walkSections(['## 6.4 Lawn', '## 6.4.1 Edges', '## 6.41 Hoses', '## ✅ Phase 6.4: later'].join('\n'));
    deepStrictEqual(matchSections(numbered, '6.4.').map(s => s.heading), ['6.4 Lawn', '✅ Phase 6.4: later', '6.4.1 Edges', '6.41 Hoses']);
    deepStrictEqual(matchSections(numbered, 'Phase 6.4').map(s => s.heading), ['✅ Phase 6.4: later']);
  });

  it('ignores trailing box tallies, one or two of them', () => {
    const tallied = walkSections('## ✅ Phase 3: deck  [2/2]');
    strictEqual(matchSections(tallied, '✅ Phase 3: deck  [2/2]  [2/2]')[0].heading, '✅ Phase 3: deck  [2/2]');
    strictEqual(matchSections(tallied, 'Phase 3: deck').length, 1);
  });

  it('ignores leading hashes in the query and trailing markers on the heading', () => {
    strictEqual(matchSections(sections, '## Phase 1 — Prime')[0].heading, 'Phase 1 — Prime ⬜');
  });

  it('matches nothing for an empty query', () => {
    deepStrictEqual(matchSections(sections, '  '), []);
  });
});

describe('walkChecklist', () => {
  it('reads boxes outside fences; [x] is done and [ ] and [~] are open', () => {
    const boxes = walkChecklist(['- [x] Sand', '* [ ] Prime', '  - [~] Paint', '~~~', '- [ ] fenced', '~~~', '- [X]', '- [] not a box'].join('\n'));
    deepStrictEqual(boxes, [
      { line: 1, mark: 'x', state: 'done', open: false, counted: true, odd: false, text: 'Sand' },
      { line: 2, mark: ' ', state: 'open', open: true, counted: true, odd: false, text: 'Prime' },
      { line: 3, mark: '~', state: 'started', open: true, counted: true, odd: false, text: 'Paint' },
      { line: 7, mark: 'X', state: 'done', open: false, counted: true, odd: false, text: '' },
    ]);
  });
});

describe('walkSections section bounds', () => {
  // The bounds and bodies as the original nested scan computed them.
  function reference(body) {
    const lines = body.split('\n');
    const sections = walkSections(body).map(({ level, heading, h2Ancestor, lineStart, bodyLineStart }) => ({ level, heading, h2Ancestor, lineStart, bodyLineStart }));
    for (let i = 0; i < sections.length; i++) {
      const next = sections.find((s, j) => j > i && s.level <= sections[i].level);
      sections[i].lineEnd = next ? next.lineStart - 1 : lines.length;
      sections[i].body = lines.slice(sections[i].bodyLineStart - 1, sections[i].lineEnd).join('\n').trim();
    }
    return sections;
  }

  it('ends each section at the next heading at its level or higher, fences ignored', () => {
    const body = [
      '# Title', 'intro', '## A', 'a text', '### A1', 'a1', '#### A1x', 'deep', '### A2', '```', '## not a heading', '```',
      '## B', '### B1', 'b1', '# Second', '### Orphan', 'orphan', '## C', 'c', '',
    ].join('\n');
    const actual = walkSections(body).map(s => ({ ...s }));
    deepStrictEqual(actual.map(({ level, heading, h2Ancestor, lineStart, bodyLineStart, lineEnd, body: text }) => ({ level, heading, h2Ancestor, lineStart, bodyLineStart, lineEnd, body: text })), reference(body));
    deepStrictEqual(actual.map(s => [s.heading, s.lineEnd]), [
      ['Title', 15], ['A', 12], ['A1', 8], ['A1x', 8], ['A2', 12], ['B', 15], ['B1', 15], ['Second', 21], ['Orphan', 18], ['C', 21],
    ]);
  });

  it('reads each body on first use and keeps an assigned one', () => {
    const [section] = walkSections('## A\n\ntext\n');
    strictEqual(section.body, 'text');
    strictEqual(JSON.parse(JSON.stringify(section)).body, 'text');
    section.body = 'replaced';
    strictEqual(section.body, 'replaced');
  });
});
