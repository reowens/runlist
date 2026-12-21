import { extractFrontmatter, normalizeEol } from './frontmatter.mjs';
import { detectMarker, findActivePhase, isPhaseHeading, phaseMarkerConflict, phaseTally, rankSections, walkChecklist, walkSections } from './section.mjs';

// A document in a few KB, for an agent to read in place of the whole file: a
// heading outline and the open checklist boxes, both with file line numbers,
// and one section on request. Pure: callers read the file and render.

export const LIMITS = {
  outline: 60, // headings shown; the deepest levels drop first
  boxes: 30, // open boxes shown without --all
  width: 140, // a heading, box or frontmatter line is cut to this
  listItems: 8, // a frontmatter list longer than this is collapsed
  textLines: 4, // and a multi-line frontmatter value cut to this many lines
  sectionLines: 500, // lines of one section read
  sectionBytes: 60 * 1024,
};

// Several files at once is a survey; each one gets less.
export const SURVEY_LIMITS = { ...LIMITS, outline: 20, boxes: 10, listItems: 4 };

export const cut = (text, width = LIMITS.width) =>
  text.length > width ? `${text.slice(0, width - 3)}...` : text;

// The file split into lines, without the empty one a final newline leaves.
function fileLines(text) {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function fileLineCount(raw) {
  return fileLines(raw).length;
}

// Each line belongs to its nearest preceding heading. A single wrapping
// title would otherwise compete with the sections the author can move.
export function sectionMeasurements(raw) {
  const { body, bodyLineOffset } = extractFrontmatter(raw);
  const sections = walkSections(body);
  const lines = fileLines(raw);
  if (sections.length > 1 && sections[0].level === 1 && sections[0].lineEnd === sections.at(-1).lineEnd) {
    sections.shift();
  }
  return sections.map(({ heading, lineStart }, i) => {
    const line = lineStart + bodyLineOffset;
    const next = sections[i + 1];
    const end = next ? next.lineStart + bodyLineOffset - 1 : lines.length;
    // fileLines retains the CR of a CRLF pair. Count each actual LF too.
    let bytes = 0;
    for (let n = line - 1; n < end; n++) bytes += Buffer.byteLength(lines[n]) + 1;
    if (!next && !raw.endsWith('\n')) bytes--;
    return { heading, line, lines: end - line + 1, bytes };
  });
}

// Headings with file coordinates: `line` is the heading, `end` the last line of
// its section (the line before the next heading at the same or a higher level).
// A phase heading also carries `phase`: its marker, its own checklist tally,
// whether it is the active phase (the rule the `use` pickup card applies), and
// a contradiction between marker and boxes when there is one.
function headingsOf(body, bodyLineOffset, lastLine) {
  const sections = walkSections(body);
  const active = findActivePhase(sections);
  return sections.map(s => {
    const h = {
      line: s.lineStart + bodyLineOffset,
      end: Math.min(s.lineEnd + bodyLineOffset, lastLine),
      level: s.level,
      heading: s.heading,
    };
    if (isPhaseHeading(s)) {
      const tally = phaseTally(s);
      const conflict = phaseMarkerConflict(s);
      h.phase = {
        marker: detectMarker(s.heading),
        done: tally.checked,
        total: tally.total,
        active: s === active,
        conflict: conflict ? { declared: conflict.declared, implied: conflict.implied } : null,
      };
    }
    return h;
  });
}

// The phase heading a body line sits under, if any.
function phaseAt(headings, line) {
  let found = null;
  for (const h of headings) if (h.phase && h.line <= line && line <= h.end) found = h;
  return found;
}

// Drop the deepest heading levels until the outline fits, then cut the tail.
function boundOutline(headings, cap) {
  let shown = headings;
  while (shown.length > cap) {
    const deepest = Math.max(...shown.map(h => h.level));
    if (deepest <= 1) break;
    shown = shown.filter(h => h.level < deepest);
  }
  shown = shown.slice(0, cap);
  return { shown, omitted: headings.length - shown.length };
}

// Frontmatter as written, with long values cut and long lists collapsed.
export function collapseFrontmatter(frontmatter, limits = LIMITS) {
  if (!frontmatter) return [];
  const out = [];
  let listRun = 0;
  let textRun = 0;
  const flush = () => {
    if (listRun > limits.listItems) out.push(`  (+${listRun - limits.listItems} more)`);
    if (textRun > limits.textLines) out.push(`  (+${textRun - limits.textLines} more lines)`);
    listRun = 0;
    textRun = 0;
  };
  for (const line of frontmatter.split('\n')) {
    if (/^\s+-\s/.test(line)) {
      if (++listRun <= limits.listItems) out.push(cut(line, limits.width));
      continue;
    }
    if (/^\s+\S/.test(line)) {
      if (++textRun <= limits.textLines) out.push(cut(line, limits.width));
      continue;
    }
    flush();
    out.push(cut(line, limits.width));
  }
  flush();
  return out;
}

/**
 * The brief of one document's raw text: its size, a bounded outline and the
 * open boxes. `all` lists every open box. Counts are of what sits outside code
 * fences, so a template's example checklist is not reported as work.
 */
export function buildBrief(raw, { all = false, limits = LIMITS } = {}) {
  const text = normalizeEol(raw);
  const { frontmatter, body, bodyLineOffset } = extractFrontmatter(text);
  const lines = fileLines(text);
  const headings = headingsOf(body, bodyLineOffset, lines.length);
  const { shown, omitted } = boundOutline(headings, limits.outline);
  const boxes = walkChecklist(body).map(b => ({ ...b, line: b.line + bodyLineOffset }));
  const open = boxes.filter(b => b.open)
    .map(({ line, text: t, state }) => ({ line, text: t, ...(state === 'started' || state === 'blocked' ? { state } : {}), phase: phaseAt(headings, line)?.heading ?? null }));
  const active = headings.find(h => h.phase?.active) ?? null;
  const listed = all ? open : open.slice(0, limits.boxes);
  return {
    lines: lines.length,
    bytes: Buffer.byteLength(text),
    frontmatterLines: frontmatter ? bodyLineOffset : 0,
    outline: shown,
    outlineOmitted: omitted,
    activePhase: active ? { line: active.line, heading: active.heading } : null,
    boxes: { open: open.length, done: boxes.filter(b => b.counted && !b.open).length },
    open: listed,
    openOmitted: open.length - listed.length,
  };
}

// Headings nested under the one before them that is shallower.
function headingTree(headings) {
  const roots = [];
  const stack = [];
  for (const h of headings) {
    const node = { ...h, children: [] };
    while (stack.length && stack.at(-1).level >= h.level) stack.pop();
    (stack.length ? stack.at(-1).children : roots).push(node);
    stack.push(node);
  }
  return roots;
}

/**
 * The sections of a document by size in bytes, largest first, measured on the
 * same lines `show` numbers. A section over `splitOver` bytes that has
 * subsections is listed as its subsections instead, plus its own text before
 * the first of them, so a single wrapping heading never hides where the bulk
 * sits. Text before the first heading is not a section.
 */
export function sectionSizes(raw, { splitOver = Infinity } = {}) {
  const text = normalizeEol(raw);
  const { body, bodyLineOffset } = extractFrontmatter(text);
  const lines = fileLines(text);
  const before = [0];
  for (const line of lines) before.push(before.at(-1) + Buffer.byteLength(line) + 1);
  const bytes = (from, to) => before[Math.min(to, lines.length)] - before[from - 1];
  const sections = [];
  const visit = nodes => {
    for (const node of nodes) {
      const size = bytes(node.line, node.end);
      if (size > splitOver && node.children.length) {
        const own = bytes(node.line, node.children[0].line - 1);
        if (own > 0) sections.push({ heading: node.heading, level: node.level, line: node.line, bytes: own });
        visit(node.children);
      } else {
        sections.push({ heading: node.heading, level: node.level, line: node.line, bytes: size });
      }
    }
  };
  visit(headingTree(headingsOf(body, bodyLineOffset, lines.length)));
  return sections.sort((a, b) => b.bytes - a.bytes || a.line - b.line);
}

/**
 * One section of a document by heading: its lines from `from` (default the
 * heading) to the section's end, cut at `limits.sectionLines` lines or
 * `limits.sectionBytes`. `next` is the first line not printed when cut.
 * Returns { found: false, headings } when nothing matches.
 */
// The file from line `from` on, under the same caps as a section read.
export function readFrom(raw, from, { limits = LIMITS } = {}) {
  const lines = fileLines(normalizeEol(raw));
  const total = lines.length;
  if (from > total) return { past: true, from, total };
  const rows = [];
  let bytes = 0;
  for (let n = from; n <= total; n++) {
    bytes += Buffer.byteLength(lines[n - 1]) + 1;
    if (rows.length >= limits.sectionLines || (rows.length && bytes > limits.sectionBytes)) break;
    rows.push({ line: n, text: lines[n - 1] });
  }
  const to = rows.length ? rows[rows.length - 1].line : from - 1;
  return { from, to, total, next: to < total ? to + 1 : null, rows };
}

export function readSection(raw, query, { from = null, limits = LIMITS } = {}) {
  const text = normalizeEol(raw);
  const { body, bodyLineOffset } = extractFrontmatter(text);
  const lines = fileLines(text);
  const headings = headingsOf(body, bodyLineOffset, lines.length);
  const tiers = rankSections(headings, query);
  const best = tiers.find(tier => tier.length);
  if (!best) return { found: false, query, headings };
  // Repeated exact headings read the first; anything looser has to be unique.
  if (best !== tiers[0] && best.length > 1) return { found: false, ambiguous: true, query, headings, candidates: best };

  const match = best[0];
  const others = tiers.flat().filter(h => h !== match);
  const start = from == null ? match.line : Math.max(from, match.line);
  if (start > match.end) {
    return { found: true, past: true, query, heading: match, from: start, others };
  }
  const rows = [];
  let bytes = 0;
  for (let n = start; n <= match.end; n++) {
    bytes += Buffer.byteLength(lines[n - 1]) + 1;
    if (rows.length >= limits.sectionLines || (rows.length && bytes > limits.sectionBytes)) break;
    rows.push({ line: n, text: lines[n - 1] });
  }
  const to = rows.length ? rows[rows.length - 1].line : start - 1;
  return {
    found: true,
    query,
    heading: match,
    from: start,
    to,
    next: to < match.end ? to + 1 : null,
    rows,
    others,
  };
}
