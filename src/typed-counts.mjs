import { readFileSync } from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, normalizeEol } from './frontmatter.mjs';
import { fencedLines } from './anchors.mjs';

// A heading that ends in a typed count, `### Open items (7)`, promises how
// many things its section lists. What is counted, read from how plans use it:
// - every list item (`-`, `*`, `+`, `1.`, `1)`, a box or not) that is not
//   nested under another item, so a sub-bullet adds nothing; and
// - every body row of a Markdown table (the header and `|---|` rows are not
//   counted), since a findings table is the commonest counted list.
// The section runs to the next heading of the same or a higher level, so the
// items of its subheadings count toward it, as a total over groups does. Lines
// in fenced code are not counted.
// A count is 1 to 3 digits after a space; `(2027)` is a year, a longer number
// is a commit, and `28(3)` is a clause number, none of them a count. A count over a section with nothing countable is reported
// too, since the reader cannot check it against anything either.
const COUNTED = /^ {0,3}(#{1,6})[ \t]+(.*?\s\((\d{1,3})\))[ \t]*#*[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const TABLE_ROW = /^ {0,3}\|/;
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const LIST_ITEM = /^(\s*)(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

export function countSectionItems(lines, fenced, from, to) {
  let items = 0;
  let rows = 0;
  let listIndent = null;
  for (let i = from; i < to; i++) {
    if (fenced[i]) continue;
    const line = lines[i];
    if (TABLE_ROW.test(line)) {
      listIndent = null;
      if (TABLE_RULE.test(line) || TABLE_RULE.test(lines[i + 1] ?? '')) continue;
      rows++;
      continue;
    }
    const item = line.match(LIST_ITEM);
    if (item) {
      const indent = item[1].replace(/\t/g, '    ').length;
      if (listIndent === null || indent <= listIndent) {
        listIndent = indent;
        items++;
      }
      continue;
    }
    if (HEADING.test(line) || /^\S/.test(line)) listIndent = null;
  }
  return { items, rows };
}

export function typedCountFindings(raw) {
  const text = normalizeEol(raw);
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const { bodyLineOffset } = extractFrontmatter(text);
  const headings = [];
  for (let i = bodyLineOffset; i < lines.length; i++) {
    if (fenced[i]) continue;
    const h = lines[i].match(HEADING);
    if (h) headings.push({ index: i, level: h[1].length, counted: lines[i].match(COUNTED) });
  }
  const findings = [];
  headings.forEach((h, k) => {
    if (!h.counted) return;
    const next = headings.slice(k + 1).find(o => o.level <= h.level);
    const end = next ? next.index : lines.length;
    const { items, rows } = countSectionItems(lines, fenced, h.index + 1, end);
    const count = Number(h.counted[3]);
    if (items + rows === count) return;
    findings.push({ line: h.index + 1, heading: h.counted[2], count, items, rows, endLine: end });
  });
  return findings;
}

function describeFound({ items, rows }) {
  if (items + rows === 0) return 'no list items or table rows';
  const parts = [];
  if (items) parts.push(`${items} list item${items === 1 ? '' : 's'}`);
  if (rows) parts.push(`${rows} table row${rows === 1 ? '' : 's'}`);
  return parts.join(' and ');
}

export function checkTypedCounts(docs, config, { skip = () => false } = {}) {
  const warnings = [];
  for (const doc of docs) {
    if (skip(doc)) continue;
    let raw;
    try { raw = readFileSync(path.join(config.repoRoot, doc.path), 'utf8'); } catch { continue; }
    if (!raw.includes(')')) continue;
    for (const f of typedCountFindings(raw)) {
      const flag = `heading \`${f.heading}\` counts ${f.count}, and its section holds ${describeFound(f)}`;
      warnings.push({
        path: doc.path,
        line: f.line,
        level: 'warning',
        message: `${doc.path}:${f.line} ${flag} (lines ${f.line + 1} to ${f.endLine}).`,
        meta: { kind: 'typed-count', flag, line: f.line, count: f.count, items: f.items, rows: f.rows },
      });
    }
  }
  return warnings;
}
