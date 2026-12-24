// Pure markdown section walker. Regex-walks H1-H6 headings respecting fenced
// code blocks (``` and ~~~). Returns flat list of sections with body content
// and body-relative line numbers (1-indexed). Callers with stripped frontmatter
// add extractFrontmatter().bodyLineOffset before exposing file coordinates.

// Calls visit(line, index) for every line outside a fenced code block. A fence
// closes only on the character that opened it, so ``` inside ~~~ stays code.
function eachUnfencedLine(lines, visit) {
  const fenceRe = /^(`{3,}|~{3,})/;
  let fenceChar = null;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(fenceRe);
    if (fence) {
      const tok = fence[1][0]; // ` or ~
      if (fenceChar === null) fenceChar = tok;
      else if (fenceChar === tok) fenceChar = null;
      continue;
    }
    if (fenceChar === null) visit(lines[i], i);
  }
}

export function walkSections(body) {
  const lines = body.split('\n');
  const headingRe = /^(#{1,6})\s+(.+?)\s*$/;
  const sections = [];
  let h2Ancestor = null;

  eachUnfencedLine(lines, (line, i) => {
    const h = line.match(headingRe);
    if (!h) return;
    const level = h[1].length;
    const heading = h[2];
    if (level === 1) h2Ancestor = null;
    sections.push({
      level,
      heading,
      h2Ancestor: level > 2 ? h2Ancestor : null,
      lineStart: i + 1, // 1-indexed
      lineEnd: lines.length, // patched below
      bodyLineStart: i + 2,
    });
    if (level === 2) h2Ancestor = heading;
  });

  // A section ends where the next heading at its level or higher begins.
  const open = [];
  for (const s of sections) {
    while (open.length && open.at(-1).level >= s.level) open.pop().lineEnd = s.lineStart - 1;
    open.push(s);
  }

  // Most callers read the bodies of a few sections, so each is joined on first read.
  for (const s of sections) {
    let body;
    Object.defineProperty(s, 'body', {
      enumerable: true,
      configurable: true,
      get: () => body ??= lines.slice(s.bodyLineStart - 1, s.lineEnd).join('\n').trim(),
      set: value => { body = value; },
    });
  }

  return sections;
}

// Find a section by heading text, case-insensitive, trims trailing markers.
// Returns the matching section or null.
export function findSection(sections, name) {
  const norm = (s) => s.toLowerCase().replace(/[^\w\s]+$/, '').trim();
  const target = norm(name);
  return sections.find(s => norm(s.heading) === target) ?? null;
}

// A heading as matching sees it: lowercase, no leading `#`s, and no trailing
// markers or `[3/7]` box tallies (the outline prints one after the heading,
// so a heading copied from it may carry two).
const TALLY_TAIL = /(?:\s*\[\d+\/\d+\])+\s*$/;
function headingKey(text) {
  let t = text.toLowerCase().replace(/^#+\s*/, '').trim();
  for (let prev; prev !== t;) {
    prev = t;
    t = t.replace(TALLY_TAIL, '').replace(/[^\w\s]+$/u, '').trim();
  }
  return t.replace(/\s+/g, ' ');
}

export function stripTally(heading) {
  return heading.replace(TALLY_TAIL, '');
}

// The leading number of a heading key: `6.4`, `6.4.`, `Phase 3.5`, `A4`,
// after any glyphs. `word` is the label before it (phase, step), when there is one.
const NUMBER_RE = /^(?:(phase|step|part|section|stage|wave|lane|item)\s+)?([a-z]?\d+(?:\.\d+)*)\.?(?=[\s:)—–-]|$)/u;
function leadingNumber(key) {
  const m = key.replace(/^[^\p{L}\p{N}]+/u, '').match(NUMBER_RE);
  if (!m) return null;
  const rest = key.replace(/^[^\p{L}\p{N}]+/u, '').slice(m[0].length).replace(/^[^\p{L}\p{N}]+/u, '');
  return { word: m[1] ?? null, number: m[2], rest };
}

// Sections whose heading matches `query`, in 4 tiers: exact, the same leading
// number (and the query's words starting the rest), prefix, then substring;
// document order within each, and each section in its best tier only.
export function rankSections(sections, query) {
  const q = headingKey(query);
  const tiers = [[], [], [], []];
  if (!q) return tiers;
  const qn = leadingNumber(q);
  for (const s of sections) {
    const h = headingKey(s.heading);
    const hn = qn && leadingNumber(h);
    if (h === q) tiers[0].push(s);
    else if (hn && hn.number === qn.number && (!qn.word || qn.word === hn.word) && hn.rest.startsWith(qn.rest)) tiers[1].push(s);
    else if (h.startsWith(q)) tiers[2].push(s);
    else if (h.includes(q)) tiers[3].push(s);
  }
  return tiers;
}

// Every section whose heading matches `query`, best first (rankSections).
export function matchSections(sections, query) {
  return rankSections(sections, query).flat();
}

// A box carries 1 of 6 marks. `[ ]` open, `[x]` done, `[~]` started and `[!]`
// blocked count toward the plan's boxes, the last 2 as open; `[-]` closed with
// nothing owed and `[>]` moved to another plan leave the count. Any other
// 1-character mark is still a box and counts as open, so no work is hidden,
// and carries `odd` so `runlist check` can warn on it.
export const BOX_STATES = { ' ': 'open', x: 'done', X: 'done', '~': 'started', '!': 'blocked', '-': 'closed', '>': 'moved' };
export const LIST_MARKER = /(?:[-*+]|\d{1,9}[.)])/;
const BOX_RE = new RegExp(String.raw`^\s*${LIST_MARKER.source}\s+\[([^\]\n])\](?:\s+(.*?))?\s*$`);
export function boxMark(line) {
  const m = line.match(BOX_RE);
  if (!m) return null;
  const mark = m[1];
  const state = BOX_STATES[mark] ?? 'open';
  const counted = state !== 'closed' && state !== 'moved';
  return { mark, state, open: counted && state !== 'done', counted, odd: !(mark in BOX_STATES), text: m[2] ?? '' };
}

// Lines outside code fences and HTML comments: a box in either is not work.
function eachLiveLine(lines, visit, { keepInlineText = false } = {}) {
  let inComment = false;
  eachUnfencedLine(lines, (line, i) => {
    const startsInComment = inComment;
    let rest = line, live = '';
    while (rest) {
      if (inComment) {
        const end = rest.indexOf('-->');
        if (end < 0) { rest = ''; break; }
        inComment = false; rest = rest.slice(end + 3);
      } else {
        const start = rest.indexOf('<!--');
        if (start < 0) { live += rest; break; }
        live += rest.slice(0, start); inComment = true; rest = rest.slice(start + 4);
      }
    }
    if (keepInlineText || live === line) visit(live, i, { startsInComment, endsInComment: inComment });
  });
}

// A plan can use prose or bullets. The new-plan comment and the empty
// labels from archive --closeout-template are instructions, not a result.
function isCloseoutOutcome(line) {
  if (/^#{3,6}\s/.test(line)) return false;
  const text = line.replace(/[*_`]/g, '').trim()
    .replace(/^[-+]\s+/, '').replace(/^(outcomes?|key commits?|deferrals?)\s*:\s*/i, '');
  if (/^>\s*Filled on archiv(?:e|al):/i.test(text)) return false;
  return /[\p{L}\p{N}]/u.test(text) && !/^(?:todo|tbd|pending|fixme)\b[\s.!:…-]*$/i.test(text);
}

// `startLine` and `endLine` bound the first closeout: its heading, and the
// next H1 or H2 (or the end of the body).
export function inspectCloseout(body) {
  let present = false, complete = false, inCloseout = false, historyLine = null, startLine = null, endLine = null;
  const lines = body.split('\n');
  eachLiveLine(lines, (line, i) => {
    if (/^#{1,2}(?:\s|$)/.test(line)) {
      if (inCloseout) endLine ??= i;
      inCloseout = /^##\s+Closeout(?:\s+[-–—]\s+.+|\s*#*)$/i.test(line);
      if (inCloseout) { present = true; startLine ??= i; }
      if (/^##\s+Version History\s*#*\s*$/i.test(line)) historyLine ??= i;
      return;
    }
    if (inCloseout && isCloseoutOutcome(line)) complete = true;
  }, { keepInlineText: true });
  if (present) endLine ??= lines.length;
  return { present, complete, historyLine, startLine, endLine };
}

// A template's own closeout as an unfilled section, or null when it has none.
// Text that would count as an outcome goes in as a comment, so a plan nobody
// has filled in is still refused.
export function closeoutScaffold(templateBody) {
  const body = templateBody.replace(/\r\n?/g, '\n');
  const { present, startLine, endLine } = inspectCloseout(body);
  if (!present) return null;
  const lines = body.split('\n').slice(startLine, endLine);
  const scaffold = [...lines];
  eachLiveLine(lines, (live, i, { startsInComment, endsInComment }) => {
    if (i === 0 || !isCloseoutOutcome(live)) return;
    const text = lines[i].replace(/\s*(?:<!--|-->)\s*/g, ' ').trim();
    scaffold[i] = `${startsInComment ? '' : '<!-- '}${text}${endsInComment ? '' : ' -->'}`;
  }, { keepInlineText: true });
  return `${scaffold.join('\n').trimEnd()}\n`;
}

// Checklist boxes outside code fences and comments, with body-relative
// 1-indexed lines, as in phaseTally and the index's checklist counts.
export function walkChecklist(body) {
  const boxes = [];
  eachLiveLine(body.split('\n'), (line, i) => {
    const box = boxMark(line);
    if (box) boxes.push({ line: i + 1, ...box });
  });
  return boxes;
}

// Status marker detection for phase headings. Returns one of:
//   'shipped' | 'skipped' | 'in-progress' | 'blocked' | 'todo' | null
// Glyphs are checked BEFORE prose, not interleaved with it. A glyph is a
// deliberate mark; a prose word is often about something else in the sentence:
//
//   ⬜ Phase 4: Retry budget rework (scoping COMPLETE)              ← the SCOPING completed
//   Phase 2 — schema migrated ⬜ todo (column rename half DONE)     ← half a RENAME is done
//   Phase 3 (original scope) — ⏭ superseded by the shipped Phase 3  ← a DIFFERENT phase shipped
//
// Interleaved, first-match-wins order called all three shipped, so
// findActivePhase skipped a phase the author had explicitly marked unstarted.
// Within each tier the order is still priority order, which decides a heading
// carrying more than one mark.
const GLYPH_PATTERNS = [
  { kind: 'shipped',     re: /(✅|☑|✔|✓)/ },
  { kind: 'skipped',     re: /(⏭)/ },
  { kind: 'in-progress', re: /(🟡|🟨|🔄)/ },
  { kind: 'blocked',     re: /(🚧|🔴)/ },
  { kind: 'todo',        re: /(⬜|⬛|◻|☐)/ },
];

const PROSE_PATTERNS = [
  // A qualifier inverts the word it modifies, and these run BEFORE the plain
  // `shipped` pattern so the qualifier wins. Otherwise `mostly done` and
  // `(partially complete)` both read as shipped, and findActivePhase skips a
  // phase whose own checklist still has open boxes.
  { kind: 'todo',        re: /\b(?:not|never)[\s-]+(?:complete(?:d)?|done|shipped|started)\b/i },
  { kind: 'in-progress', re: /\b(?:partially|partly|mostly|nearly|almost|half)[\s-]*(?:complete(?:d)?|done|shipped)\b/i },
  { kind: 'shipped',     re: /(\bshipped\b|\bdone\b|\bcomplete\b)/i },
  { kind: 'skipped',     re: /(\bskip(?:ped)?\b)/i },
  { kind: 'in-progress', re: /(\bin[-_ ]?(?:progress|flight)\b|\bwip\b)/i },
  { kind: 'blocked',     re: /(\bblocked\b)/i },
  { kind: 'todo',        re: /(\btodo\b|\bnot[-_ ]?started\b)/i },
];

export function detectMarker(heading) {
  for (const { kind, re } of GLYPH_PATTERNS) {
    if (re.test(heading)) return kind;
  }
  for (const { kind, re } of PROSE_PATTERNS) {
    if (re.test(heading)) return kind;
  }
  return null;
}

// Leading decoration a phase heading may carry before the word "Phase":
// emphasis punctuation and any run of status markers. `detectMarker` already
// reads a marker wherever it sits, but this test was anchored at `^phase`, so
// a plan that writes `### ⬜ Phase 2 — …` had NO phases at all — not a
// miscount, an empty phase set, which drops the pickup card to its
// "no ## Phases section" fallback.
// Several of these glyphs are commonly typed in emoji-presentation form
// (the base codepoint plus a variation selector): the skip mark, the ballot
// box, the check mark. `detectMarker` is a substring test so it never
// noticed. This is a character CLASS, and the selector sits between the glyph
// and the space, is not \s, and ends the run — so a heading led by the
// emoji-presentation form was not a phase heading at all, while the bare
// codepoint was. Reported by the owner, 2026-08-16.
const PHASE_DECORATION = String.raw`[\s>*_~\`#-]*(?:[✅🚧⬜🟡🟨⏭☑✔✓◻☐⬛🔴🔄][︎️]?\s*)*`;
const PHASE_LEAD = new RegExp(`^${PHASE_DECORATION}phase\\b`, 'i');
const FILES_MANIFEST_ANCESTOR = new RegExp(`^${PHASE_DECORATION}files\\b`, 'i');

// "Phase 3 outcome" is commentary ABOUT a phase, not a phase. Counting it
// inflates the phase set, and because `findActivePhase` ranks blocked above
// todo, a heading like "Phase 3 smoke findings — BLOCKER" gets picked as the
// plan's active phase over a real unstarted one.
//
// The noun list is deliberately tight. Wrongly excluding a real phase hides
// work; wrongly including commentary only miscounts — so this errs toward
// counting, and a word is added here only once the corpus shows it standing
// for a retrospective rather than a phase.
const PHASE_COMMENTARY = new RegExp(
  `^${PHASE_DECORATION}phase\\s+\\S+\\s+(outcome|progress|notes?|findings?|smoke|retro|review|recap|summary)\\b`,
  'i',
);

// Compound commentary shapes covered by regression fixtures. Keep
// these anchored immediately after the phase identifier: the individual nouns
// all collide with genuine work. In particular, do not add bare `status`,
// `audit`, `design`, `shape`, `plan`, `pre-plan`, or `gap-check`; the corpus has
// executable phases with each of those names. The dated gap-check form below is
// a status report, while `Phase N — gap-check fixes` remains a real phase.
const PHASE_COMPOUND_COMMENTARY = new RegExp(
  `^${PHASE_DECORATION}phase\\s+\\S+\\s+(?:` +
    `execution\\s+status|` +
    `status\\s+snapshot|` +
    `gap[- ]check\\s+\\d{4}-\\d{2}-\\d{2}|` +
    `audit\\s+results?|` +
    `inventory\\s+findings?|` +
    `deviations\\s*(?:\\+|&|and)\\s*(?:open\\s+questions|notes?)|` +
    `design\\s+[-—:]\\s*researched|` +
    `shape\\s+[-—:]\\s*worked\\s+out|` +
    `sub[- ]phases` +
  `)\\b`,
  'i',
);

// Dated execution receipts describe an attempt or acceptance record, not a work phase.
const PHASE_DATED_RECEIPT = new RegExp(
  `^${PHASE_DECORATION}phase\\s+\\S+\\s+` +
  `(?:execution|completed[- ]work\\s+record|personal\\s+billing\\s+acceptance|portal\\s+attempt|` +
  `receipts?|state|verification|build|shaping\\s+walk)` +
  `\\s*,\\s*(?:closed\\s+)?(?:[A-Z][a-z]+\\s+\\d{1,2},\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2})\\b`,
  'i',
);

const PHASE_RECORDED_MECHANICS = new RegExp(
  `^${PHASE_DECORATION}phase\\s+\\S+\\s+mechanics\\s*,\\s*recorded\\b`,
  'i',
);

export function isPhaseHeading(section) {
  if (section.level !== 3) return false;
  if (FILES_MANIFEST_ANCESTOR.test(section.h2Ancestor ?? '')) return false;
  return PHASE_LEAD.test(section.heading)
    && !PHASE_COMMENTARY.test(section.heading)
    && !PHASE_COMPOUND_COMMENTARY.test(section.heading)
    && !PHASE_DATED_RECEIPT.test(section.heading)
    && !PHASE_RECORDED_MECHANICS.test(section.heading);
}

// A phase's OWN checklist — the boxes directly under its heading, stopping at
// the next heading of any level so a sub-section's checklist is never counted
// as the parent phase's evidence.
export function phaseTally(section) {
  let checked = 0, unchecked = 0, stop = false;
  eachLiveLine(String(section?.body ?? '').split('\n'), (line) => {
    if (stop || /^#{1,6}\s/.test(line)) { stop = true; return; }
    const box = boxMark(line);
    if (box?.counted) box.open ? unchecked++ : checked++;
  });
  return { checked, unchecked, total: checked + unchecked };
}

/**
 * A phase whose declared marker its own checklist contradicts.
 *
 * Only two disagreements are reported, because only two are unambiguous:
 *
 *   shipped + an open box  — the plan's own checklist says otherwise
 *   todo    + every box checked — the work is done, the marker says unstarted
 *
 * `blocked` and `skipped` are judgements a tally cannot refute (blocked at 0/7
 * is perfectly coherent), and `in-progress` with everything checked usually
 * means work the checklist does not enumerate. These ambiguous cases are
 * excluded because checklist counts alone cannot establish a conflict.
 *
 * Returns null when there is no conflict, no marker, or no checklist.
 */
export function phaseMarkerConflict(section) {
  const declared = detectMarker(section?.heading ?? '');
  if (declared !== 'shipped' && declared !== 'todo') return null;
  const tally = phaseTally(section);
  if (tally.total === 0) return null;
  if (declared === 'shipped' && tally.unchecked > 0) return { declared, implied: 'in progress', ...tally };
  if (declared === 'todo' && tally.unchecked === 0) return { declared, implied: 'shipped', ...tally };
  return null;
}

// Summarize a phase set: { 'shipped': 2, 'in-progress': 1, 'todo': 2 }
export function summarizePhases(sections) {
  const phases = sections.filter(isPhaseHeading);
  const counts = {};
  for (const p of phases) {
    const k = detectMarker(p.heading) ?? 'todo';
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return { total: phases.length, counts, phases };
}

// Active phase = first phase whose marker is NOT shipped/skipped.
// Priority within active: in-progress > blocked > todo.
export function findActivePhase(sections) {
  const phases = sections.filter(isPhaseHeading);
  const active = phases.filter(p => {
    const m = detectMarker(p.heading);
    return m !== 'shipped' && m !== 'skipped';
  });
  if (active.length === 0) return null;
  const rank = (m) => ({ 'in-progress': 0, 'blocked': 1, 'todo': 2, [null]: 3 })[m] ?? 3;
  return active.sort((a, b) => rank(detectMarker(a.heading)) - rank(detectMarker(b.heading)))[0];
}
