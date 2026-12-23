import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { documentHeadings, explicitAnchors, fencedLines, headingText, maskCode } from './anchors.mjs';
import { typedCountFindings } from './typed-counts.mjs';
import { LIST_MARKER, rankSections, walkChecklist } from './section.mjs';
import { citationSettings, citingFileSkipped, findLineCitations, formatSuffix, makeResolver, readLineCitations } from './line-citations.mjs';
import { createReferenceIdentitySet, markdownProseLines, rewriteDocumentReferences } from './reference-planner.mjs';
import { filesWithRecords, recordDirsOf } from './record-dirs.mjs';
import { collectDocFiles, resolveDocArg } from './index.mjs';
import { MutationConflictError, mutateFileSet } from './atomic-mutation.mjs';
import { runNew, slugify } from './new.mjs';
import { dim, green } from './color.mjs';
import { die, escapeRegex, isArchivedPath, normalizeStringList, resolveRefPath, toRepoPath, warn } from './util.mjs';

// `runlist split <plan> --section <heading> --to record [topic] | child <slug> | <plan>`
//
// Moves one section of a plan, whole, to a dated record beside it, to a new
// child plan, or to the end of an existing plan. The heading stays where it was
// with 1 pointer line under it. Nothing is reworded: the moved lines change
// only where a link path must resolve from the new file, where a line citation
// follows the text it cites, and in a heading's level in a record. Every
// reference the move breaks is repaired in the same write:
//
//   - links to a moved heading or `<a id>`, in every document, go to its new
//     anchor, and a link whose heading kept its place but changed its slug
//     (a duplicate renumbered, a count corrected) follows it;
//   - line citations into the plan or the destination are read with git
//     (src/line-citations.mjs) and rewritten to where their text now is,
//     another file included; a line holding a citation git cannot place is
//     left whole and reported;
//   - a typed count `(n)` that matched its section before the move and does
//     not after it is set to the new number (src/typed-counts.mjs).
//
//   - a line number in prose (`garden.md line 20`, `line 20 of Garden`) is
//     read and rewritten the same way, name included;
//   - a repointed link whose text opens with the plan's name takes the new one.
//
// A child is left wired: it takes a status from the parent, a title, summary,
// current state and next step from the section, and a line saying what it owns.
// The parent lists it under `## Child plans`. Each live plan its lines link is
// related to it both ways, as is the parent's own parent when that plan lists
// the parent, so work split out of a plan a hub tracks stays tracked.
//
// Before it writes, it checks that each moved line landed once and unchanged
// but for those repairs, and that the plan kept every other line. By default
// it refuses to send an open box to a record, and to move a block holding a
// ruling or a hold (config `split.rulings`, `split.holds`). Without --apply it
// prints what it would do.

const OPEN_BOX = new RegExp(String.raw`^\s*(?:>\s*)*${LIST_MARKER.source}\s+\[[^\]\nxX>-]\]`);
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ATX_PREFIX = /^( {0,3})(#{1,6})(?=[ \t]|$)/;
const COUNT_TAIL = /\s\((\d{1,3})\)([ \t]*#*[ \t]*)$/;
const INLINE_DESTINATION = /(\[[^\]]*\]\(\s*)(<[^>\n]+>|(?:\\.|[^\s()])+)/g;
const DEFINITION_DESTINATION = /^(\s{0,3}\[[^\]]+\]:\s*)(<[^>\n]+>|(?:\\.|[^\s])+)/;
const LIST_ITEM = new RegExp(String.raw`^([ \t]*)(${LIST_MARKER.source})[ \t]+(.*)$`);
const ITEM_BLOCK = /^\s*(?:`{3,}|~{3,}|\||>|#{1,6}\s)/;
const EDGE_GLYPHS = /^[^\p{L}\p{N}`"'“([]+|\s*[✅☑✔✓⏭🟡🟨🔄🚧🔴⬜⬛◻☐]\uFE0F?\s*$/gu;
const STAGE_LABEL = /^(?:phase|step|stage|part|wave)\s+[^\s:]+\s*[:—–-]\s+(?=\S)/i;
const NEXT_STEP_MAX = 300;
const ALLOW_KINDS = ['open-boxes', 'rulings', 'holds'];

const blank = line => line.trim() === '';
const slash = p => p.split(path.sep).join('/');
const relLink = (fromFile, toFile) => slash(path.relative(path.dirname(fromFile), toFile)) || path.basename(toFile);
// Text as it reads: inline Markdown rendered, and emphasis marks dropped.
const plain = text => headingText(text).replace(/(\*{1,3})(?=\S)(.*?\S)\1/g, '$2');
const escapeLabel = text => text.replace(/([[\]])/g, '\\$1');
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ── arguments ───────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { positional: [], allow: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--section') { out.section = argv[++i]; continue; }
    if (arg === '--to') { out.to = argv[++i]; continue; }
    if (arg === '--title') { out.title = argv[++i]; continue; }
    if (arg === '--allow') {
      for (const kind of String(argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
        if (!ALLOW_KINDS.includes(kind)) die(`--allow takes ${ALLOW_KINDS.join(', ')}; not \`${kind}\`.`);
        out.allow.add(kind);
      }
      continue;
    }
    if (arg === '--apply') { out.apply = true; continue; }
    if (arg === '--json') { out.json = true; continue; }
    if (arg === '--config' || arg === '--root') { i++; continue; }
    if (arg.startsWith('-')) continue;
    out.positional.push(arg);
  }
  return out;
}

const USAGE = 'Usage: runlist split <plan> --section <heading> --to record [topic] | child <slug> | <plan> [--apply]';

// ── the plan's sections ─────────────────────────────────────────────────

// Sections by documentHeadings, so a split agrees with the anchors check on
// what a heading is (setext ones and fences included). Each runs to the line
// before the next heading of its level or higher.
function sectionsOf(lines, raw) {
  const headings = documentHeadings(raw);
  const total = lines.length - (lines.at(-1) === '' ? 1 : 0);
  return headings.map((h, i) => {
    const next = headings.slice(i + 1).find(o => o.level <= h.level);
    const atx = lines[h.line - 1].match(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/);
    return { ...h, heading: atx ? atx[1] : h.text, end: next ? next.line - 1 : total, setext: !atx };
  });
}

// The list item at `line` as a section: its text is the heading, which stays,
// and what is nested under it moves. Null when the line is no list item.
function listItemSection(lines, raw, sections, line) {
  const item = lines[line - 1]?.match(LIST_ITEM);
  if (!item || line <= extractFrontmatter(raw).bodyLineOffset || fencedLines(lines)[line - 1]) return null;
  const total = lines.length - (lines.at(-1) === '' ? 1 : 0);
  const next = sections.find(s => s.line > line);
  const stop = next ? next.line - 1 : total;
  const nested = text => text.match(/^[ \t]*/)[0].length > item[1].length;
  // The item's own paragraph stays with it.
  let keep = line;
  while (keep < stop && !blank(lines[keep]) && nested(lines[keep]) && !LIST_ITEM.test(lines[keep]) && !ITEM_BLOCK.test(lines[keep])) keep++;
  let end = keep;
  while (end < stop && (blank(lines[end]) || nested(lines[end]))) end++;
  while (end > keep && blank(lines[end - 1])) end--;
  if (end === keep) return { item: true, empty: true };
  const words = [item[3].replace(/^\[[^\]]\]\s+/, ''), ...lines.slice(line, keep).map(l => l.trim())].join(' ');
  // An item that opens in bold is named by it.
  const bold = words.match(/^(\*\*|__)(?=\S)(.+?)\1/)?.[2];
  const text = plain(bold ?? words).replace(/[\s:.]+$/, '');
  const host = sections.filter(s => s.line < line && s.end >= line).at(-1);
  return { line, keep, end, item: true, heading: text, text, level: Math.min(6, (host?.level ?? 1) + 1), inner: item[1] + ' '.repeat(item[2].length + 1) };
}

function selectSection(sections, query, itemAt) {
  let item = null;
  if (/^\d+$/.test(query)) {
    const at = sections.find(s => s.line === Number(query));
    if (at) return at;
    item = itemAt(Number(query));
    if (item && !item.empty) return item;
  }
  const tier = rankSections(sections, query).find(t => t.length);
  if (!tier) return { missing: true, emptyItem: Boolean(item) };
  if (tier.length > 1) return { ambiguous: tier };
  return tier[0];
}

// ── link destinations ───────────────────────────────────────────────────

// Each link destination on a line outside code: inline links and images,
// and a reference definition's, with its offsets in the line.
function destinationsOn(line, masked) {
  const found = [];
  if (masked.includes('](')) {
    for (const m of masked.matchAll(INLINE_DESTINATION)) {
      let escapes = 0;
      for (let k = m.index - 1; k >= 0 && line[k] === '\\'; k--) escapes++;
      if (escapes % 2 === 1) continue;
      const start = m.index + m[1].length;
      found.push({ start, end: start + m[2].length, label: { start: m.index + 1, end: m.index + m[1].indexOf('](') } });
    }
  }
  const definition = masked.match(DEFINITION_DESTINATION);
  if (definition) found.push({ start: definition[1].length, end: definition[1].length + definition[2].length });
  return found.map(d => ({ ...d, raw: line.slice(d.start, d.end) }));
}

function maskedLines(lines) {
  const fenced = fencedLines(lines);
  return maskCode(lines.map((l, i) => (fenced[i] ? '' : l)));
}

function parseDestination(raw) {
  const angle = raw.startsWith('<') && raw.endsWith('>');
  const inner = angle ? raw.slice(1, -1) : raw;
  const hash = inner.indexOf('#');
  if (hash === -1) return null;
  const rawPath = inner.slice(0, hash);
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(rawPath)) return null;
  let fragment = inner.slice(hash + 1);
  try { fragment = decodeURIComponent(fragment); } catch { /* as written */ }
  let file = rawPath.replace(/\?.*$/, '').replace(/\\([\s()[\]<>])/g, '$1');
  try { file = decodeURIComponent(file); } catch { /* as written */ }
  return { angle, rawPath, file, fragment: fragment.replace(/^user-content-/, '') };
}

function renderDestination(parsed, newPath, fragment) {
  const shown = parsed.angle ? newPath : newPath.replace(/([\s()[\]<>])/g, '\\$1');
  const value = `${shown}#${fragment}`;
  return parsed.angle ? `<${value}>` : value;
}

// ── output files: lines that remember where they came from ──────────────

// An output line is { text, from }, where `from` is { file, line } of the old
// line it carries (absolute path, 1-based), or null for a line split wrote.
const carry = (file, lines, fromLine, toLine) => {
  const out = [];
  for (let n = fromLine; n <= toLine; n++) out.push({ text: lines[n - 1], from: { file, line: n } });
  return out;
};
const fresh = text => ({ text, from: null });
const textOf = out => out.map(l => l.text).join('\n');

// The frontmatter key's line range in a file's lines (0-based, end exclusive),
// or null when the key is absent.
function frontmatterKey(lines, key) {
  if (lines[0] !== '---') return null;
  const close = lines.indexOf('---', 1);
  if (close === -1) return null;
  for (let i = 1; i < close; i++) {
    if (!lines[i].startsWith(`${key}:`)) continue;
    let end = i + 1;
    while (end < close && /^[ \t]/.test(lines[end])) end++;
    return { start: i, end, close };
  }
  return { start: -1, end: -1, close };
}

const listEntries = (lines, at) => {
  const head = lines[at.start].slice(lines[at.start].indexOf(':') + 1).trim();
  if (head.startsWith('[')) return head.replace(/^\[|\]$/g, '').split(',').map(s => s.trim()).filter(Boolean);
  if (head) return [head];
  return lines.slice(at.start + 1, at.end).map(l => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean);
};

const entryFile = entry => entry.replace(/^["']|["']$/g, '').replace(/^>\s*/, '').replace(/^\.\//, '');

// Add `value` to a list key in an output file's frontmatter, as 1 new line
// where the list is written as one, so the rest of the frontmatter keeps its
// bytes. Returns the entry added, or null when the list already names it.
function addToFrontmatterList(out, key, value, ownerFile) {
  const lines = out.map(l => l.text);
  const at = frontmatterKey(lines, key);
  if (!at) return null;
  const target = path.resolve(path.dirname(ownerFile), value);
  if (at.start !== -1 && listEntries(lines, at).some(e => path.resolve(path.dirname(ownerFile), entryFile(e)) === target)) return null;
  if (at.start === -1) {
    out.splice(at.close, 0, fresh(`${key}:`), fresh(`  - ${value}`));
    return value;
  }
  const head = lines[at.start].slice(lines[at.start].indexOf(':') + 1).trim();
  if (head.startsWith('[')) {
    const items = listEntries(lines, at);
    out[at.start] = { ...out[at.start], text: `${key}: [${[...items, value].join(', ')}]` };
  } else if (head) {
    out.splice(at.start, 1, { ...out[at.start], text: `${key}:` }, fresh(`  - ${head}`), fresh(`  - ${value}`));
  } else {
    const indent = lines[at.end - 1]?.match(/^(\s*)-/)?.[1] ?? '  ';
    out.splice(at.end, 0, fresh(`${indent}- ${value}`));
  }
  return value;
}

// ── what a new child says about itself ──────────────────────────────────

const sectionLabel = section => plain(section.text).replace(COUNT_TAIL, '').replace(EDGE_GLYPHS, '').trim() || section.text;
const childTitle = section => sectionLabel(section).replace(STAGE_LABEL, '');

// The parent's status, where the child can hold it. Nobody is in the child yet,
// so a parent being worked on gives `active`; a `partial` parent's shipped part
// stays behind. Null leaves the plan template's own default.
function childStatus(parentStatus, config) {
  const valid = config.typeStatuses?.get('plan') ?? config.validStatuses;
  if (!parentStatus || parentStatus === 'partial') return null;
  const status = parentStatus === 'in-session' ? 'active' : parentStatus;
  return valid.has(status) && !config.lifecycle.isTerminal(status, 'plan') && !config.lifecycle.isArchive(status) ? status : null;
}

function childFields({ section, title, sourceAbs, sourceName, movedText, date }) {
  const label = sectionLabel(section);
  const boxes = walkChecklist(movedText.join('\n')).filter(b => b.counted);
  const open = boxes.filter(b => b.open);
  const first = open.find(b => b.state !== 'blocked') ?? open[0];
  let next = first ? plain(first.text) : '';
  if (next.length > NEXT_STEP_MAX) next = `${next.slice(0, NEXT_STEP_MAX).replace(/\s+\S*$/, '')}…`;
  const state = boxes.length ? `with ${open.length} of ${boxes.length} boxes open` : 'with no boxes';
  return {
    summary: `${title}, split from ${sourceName.title}.`,
    current_state: `Split from ${path.basename(sourceAbs)} on ${date} ${state}.`,
    next_step: next || (boxes.length ? `Decide what is left of "${label}"; every box it came with is done.` : `Write the first step for "${label}"; it came with no boxes.`),
  };
}

// 1 line for the child in the parent's `## Child plans` list, which is made
// before the closing sections when the plan has none.
function addChildEntry(out, entry) {
  const lines = out.map(l => l.text);
  const sections = sectionsOf(lines, lines.join('\n')).filter(s => s.level === 2);
  const listed = sections.find(s => /^child plans$/i.test(s.text.replace(COUNT_TAIL, '')));
  const closing = sections.find(s => /^(?:closeout|version history)$/i.test(s.text));
  let at = listed ? listed.end : closing ? closing.line - 1 : lines.length - (lines.at(-1) === '' ? 1 : 0);
  const back = () => { while (at > 0 && blank(lines[at - 1])) at--; };
  back();
  if (listed && at > listed.line && THEMATIC_BREAK.test(lines[at - 1])) { at--; back(); }
  if (listed) {
    const joins = at > listed.line && (LIST_ITEM.test(lines[at - 1]) || /^\s/.test(lines[at - 1]));
    out.splice(at, 0, ...(joins ? [] : [fresh('')]), fresh(entry));
    return;
  }
  out.splice(at, 0, fresh(''), fresh('## Child plans'), fresh(''), fresh(entry), ...(at < lines.length && !blank(lines[at]) ? [fresh('')] : []));
}

// The live plans a new child is related to: each one its lines link, and the
// parent's parent when that plan's related_plans lists the parent. Each comes
// back with its file as output lines, the child added to it.
function relatePlans(config, { sourceAbs, destAbs, sourceFields, movedText }) {
  const masked = maskedLines(movedText);
  const linked = movedText.flatMap((line, i) => destinationsOn(line, masked[i]).map(d => linkTarget(d.raw, sourceAbs)?.file));
  const above = normalizeStringList(sourceFields.parent_plan)[0];
  const grandparent = above ? resolveRefPath(entryFile(above), path.dirname(sourceAbs), config.repoRoot) : null;
  const candidates = [...new Set([...linked, grandparent].filter(Boolean))].filter(f => f !== sourceAbs && f !== destAbs && f.endsWith('.md'));
  if (!candidates.length) return new Map();
  const documents = new Set(collectDocFiles(config));
  const related = new Map();
  for (const file of candidates) {
    if (!documents.has(file) || isArchivedPath(toRepoPath(file, config.repoRoot), config)) continue;
    const old = readFileSync(file, 'utf8');
    if (old.includes('\r')) continue;
    const fields = parseSimpleFrontmatter(extractFrontmatter(old).frontmatter ?? '');
    if (fields.type !== 'plan' || config.lifecycle.isTerminal(fields.status, 'plan') || config.lifecycle.isArchive(fields.status)) continue;
    const lists = normalizeStringList(fields.related_plans).some(e => path.resolve(path.dirname(file), entryFile(e)) === sourceAbs);
    if (!linked.includes(file) && !lists) continue;
    const lines = old.split('\n');
    const out = carry(file, lines, 1, lines.length);
    const added = addToFrontmatterList(out, 'related_plans', relLink(file, destAbs), file);
    related.set(file, { old, out, added });
  }
  return related;
}

// ── the plan's name, in link text and in prose ──────────────────────────

function nameOf(file, raw, title = null) {
  const stem = path.basename(file, '.md');
  return { file, base: `${stem}.md`, stem, title: title ?? documentHeadings(raw).find(h => h.level === 1)?.text ?? stem };
}

// Link text that opens with the old plan's name, with the new plan's in its
// place, or null. `owned` is the section a child or record holds alone: a text
// that named the plan and then that section needs only the new name.
function renameLabel(label, was, now, owned) {
  const lead = label.match(/^[`*_"]*/)[0];
  const rest = label.slice(lead.length);
  for (const key of ['base', 'title', 'stem']) {
    if (!was[key] || !rest.startsWith(was[key])) continue;
    const tail = rest.slice(was[key].length);
    if (/^[`*_"]*$/.test(tail)) return lead + now[key] + tail;
    const more = tail.match(/^([`*_"]*)\s*(?:§|#+|:(?!\d)|,|—|–|\()\s*(.*)$/);
    if (!more) continue;
    const named = more[2].replace(/[)`*_"\s]+$/, '');
    return lead + now[key] + (owned && named === owned ? more[1] : tail);
  }
  return null;
}

// Prose that names one of `names` and gives a line number: `garden.md line 20`,
// `[Garden](garden.md), lines 20-22`, `line 20 of Garden`. The result has
// findLineCitations' shape, so git places the numbers the same way.
export function proseCitations(text, names, repoRoot, citingPath = null) {
  const byName = new Map();
  for (const n of names) for (const key of ['base', 'title', 'stem']) if (n[key] && !byName.has(n[key])) byName.set(n[key], { ...n, key });
  const NAME = [...byName.keys()].sort((a, b) => b.length - a.length).map(escapeRegex).join('|');
  const LINK = String.raw`(?:\]\((?<dest><[^>\n]+>|[^\s()]+)\))?`;
  const NUMBERS = String.raw`lines?\s+(?<from>\d+)(?:\s*(?:-|–|to)\s*(?<to>\d+))?`;
  const patterns = [
    new RegExp(String.raw`(?<![\w@+./-])(?<name>${NAME})[\`"*_]*${LINK}(?:['’]s)?(?: plan)?[,:]?\s+(?:at\s+|\()?${NUMBERS}(?!\w)`, 'gd'),
    new RegExp(String.raw`\b${NUMBERS}\s+(?:of|in|from)\s+(?:the\s+)?[\`"*_[]*(?<name>${NAME})(?![\w/-]|\.md)[\`"*_]*${LINK}`, 'gd'),
  ];
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const out = [];
  lines.forEach((line, i) => {
    if (fenced[i] || !/\blines?\s+\d/.test(line)) return;
    const cites = [];
    for (const m of patterns.flatMap(p => [...line.matchAll(p)]).sort((a, b) => a.index - b.index)) {
      if (cites.length && m.index < cites.at(-1).end) continue;
      const { name, dest, from, to } = m.groups;
      const at = byName.get(name);
      const [a, b] = [Number(from), Number(to ?? from)];
      if (a < 1 || b < a) continue;
      if (dest && citingPath && linkTarget(dest, path.join(repoRoot, citingPath))?.file !== at.file) continue;
      const spans = m.indices.groups;
      cites.push({ token: at.key === 'base' && !dest ? name : toRepoPath(at.file, repoRoot), form: 'prose', items: [{ from: a, to: b }], start: m.index, suffixStart: m.index, end: m.index + m[0].length, raw: m[0], key: at.key, spans });
    }
    if (cites.length) out.push({ line: i + 1, text: line, cites });
  });
  return out;
}

// The prose citation as it reads once its lines are at `item` in `now`.
function renderProse(line, cite, item, { target, now, file }) {
  const edits = [[cite.spans.from, String(item.from)]];
  if (cite.spans.to) edits.push([cite.spans.to, String(item.to)]);
  if (now.file !== target) {
    edits.push([cite.spans.name, now[cite.key]]);
    if (cite.spans.dest && linkTarget(line.slice(...cite.spans.dest), file)?.file === target) edits.push([cite.spans.dest, relLink(file, now.file)]);
  }
  let text = line;
  for (const [[start, end], value] of edits.sort((a, b) => b[0][0] - a[0][0])) text = text.slice(0, start) + value + text.slice(end);
  return text.slice(cite.start, text.length - (line.length - cite.end));
}

// ── refusals ────────────────────────────────────────────────────────────

const compile = list => (list ?? []).map(p => (p instanceof RegExp ? p : new RegExp(p)));

function refusals(lines, from, to, { toRecord, settings, allow }) {
  const kinds = [
    { kind: 'open-boxes', label: 'an open box', test: line => OPEN_BOX.test(line), applies: toRecord },
    { kind: 'rulings', label: 'a ruling', patterns: compile(settings.rulings), applies: true },
    { kind: 'holds', label: 'a hold', patterns: compile(settings.holds), applies: true },
  ];
  const found = [];
  for (const k of kinds) {
    if (!k.applies || allow.has(k.kind)) continue;
    const test = k.test ?? (line => k.patterns.some(p => { p.lastIndex = 0; return p.test(line); }));
    const hits = [];
    for (let n = from; n <= to; n++) if (test(lines[n - 1])) hits.push(n);
    if (hits.length) found.push({ ...k, hits });
  }
  return found;
}

// ── git ─────────────────────────────────────────────────────────────────

function git(repoRoot, args) {
  const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : null;
}

function standing(repoRoot, repoPath) {
  const head = git(repoRoot, ['rev-parse', '--short', 'HEAD'])?.trim() ?? null;
  const dirty = head ? Boolean(git(repoRoot, ['status', '--porcelain', '--', repoPath])?.trim()) : false;
  return { head, dirty };
}

function markdownFiles(repoRoot) {
  const out = git(repoRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (out == null) return null;
  return new Set(out.split('\0').filter(p => p.endsWith('.md') && existsSync(path.join(repoRoot, p))));
}

// ── the planner ─────────────────────────────────────────────────────────

/**
 * Work out a split without writing anything. Returns { report, updates,
 * creations, child } for runSplit to print or write.
 */
export async function planSplit(config, request) {
  const repoRoot = config.repoRoot;
  const settings = { ...(config.split ?? {}) };
  const sourceAbs = resolveDocArg(request.plan, config);
  const sourceRepo = toRepoPath(sourceAbs, repoRoot);
  const oldSource = readFileSync(sourceAbs, 'utf8');
  if (oldSource.includes('\r')) die(`${sourceRepo} has CRLF line endings; runlist split reads LF files only.`);
  const lines = oldSource.split('\n');
  const sections = sectionsOf(lines, oldSource);

  const picked = selectSection(sections, request.section, line => listItemSection(lines, oldSource, sections, line));
  if (picked.emptyItem) die(`${sourceRepo}:${request.section} is a list item with nothing nested under it to move. Name a heading, or a list item that has lines nested under it, by its line.`);
  if (picked.missing) die(`No heading in ${sourceRepo} matches "${request.section}". \`runlist show ${sourceRepo}\` lists them. A list item with lines nested under it is named by its line number.`);
  if (picked.ambiguous) {
    die(`"${request.section}" matches ${picked.ambiguous.length} headings in ${sourceRepo}; name one by its line:\n${picked.ambiguous.map(s => `  --section ${s.line}   ${'#'.repeat(s.level)} ${s.heading}`).join('\n')}`);
  }
  const section = picked;
  if (section.level === 1) die(`${sourceRepo}:${section.line} is the document's title; split moves a section under it.`);
  if (section.setext) die(`${sourceRepo}:${section.line} is an underlined heading; split moves sections with \`#\` headings.`);

  // What moves: the section's body, less blank lines at either end and a
  // closing thematic break, which stay as the plan's separator.
  // A list item keeps its own text (lines H to K) and moves what is nested.
  const H = section.line;
  const K = section.keep ?? H;
  let last = section.end;
  while (last > H && blank(lines[last - 1])) last--;
  let keepFrom = section.item ? last + 1 : section.end + 1;
  if (!section.item && last > H && THEMATIC_BREAK.test(lines[last - 1])) {
    keepFrom = last;
    last--;
    while (last > H && blank(lines[last - 1])) last--;
  }
  let first = K + 1;
  while (first <= last && blank(lines[first - 1])) first++;
  if (first > last) die(`${sourceRepo}:${H} has nothing under its heading to move.`);

  // `placed` is the plan with the moved lines as they land: a list item's
  // nested lines lose the indentation they all share.
  const placed = lines.slice();
  if (section.item) {
    const indents = lines.slice(first - 1, last).filter(l => !blank(l)).map(l => l.match(/^[ \t]*/)[0]);
    const shared = indents.reduce((a, b) => (b.length < a.length ? b : a));
    if (!indents.every(i => i.startsWith(shared))) die(`${sourceRepo}:${H} mixes tabs and spaces in the lines nested under it; make them the same first.`);
    for (let n = first; n <= last; n++) placed[n - 1] = blank(lines[n - 1]) ? '' : lines[n - 1].slice(shared.length);
  }
  const sourceFields = parseSimpleFrontmatter(extractFrontmatter(oldSource).frontmatter ?? '');
  const sourceName = nameOf(sourceAbs, oldSource);

  // Where it goes.
  const date = localDate();
  const to = request.to;
  let kind;
  let destAbs;
  let topic = null;
  if (to === 'record') {
    kind = 'record';
    const full = slugify(request.target ?? section.text);
    topic = full.length <= 60 ? full : full.slice(0, 60).replace(/-[^-]*$/, '');
    if (!topic) die('Name the record: --to record <topic>.');
    const planSlug = path.basename(sourceAbs, '.md');
    destAbs = path.join(path.dirname(sourceAbs), recordDirsOf(config)[0], planSlug, `${topic}-${date}.md`);
  } else if (to === 'child') {
    kind = 'child';
    if (!request.target) die('Name the child: --to child <slug>.');
  } else if (to) {
    kind = 'plan';
    destAbs = resolveDocArg(to, config);
    if (destAbs === sourceAbs) die('A section moves to another plan; this one is its own source.');
  } else {
    die(USAGE);
  }

  const toRecord = kind === 'record';
  const refused = refusals(lines, first, last, { toRecord, settings, allow: request.allow });
  if (refused.length) {
    const parts = refused.map(r => `the section holds ${r.label} (--allow ${r.kind} moves it anyway):\n${r.hits.slice(0, 12).map(n => `  ${sourceRepo}:${n} ${lines[n - 1].trim().slice(0, 140)}`).join('\n')}${r.hits.length > 12 ? `\n  and ${r.hits.length - 12} more` : ''}`);
    const advice = refused.some(r => r.kind === 'open-boxes') ? '\nAn open box goes to a child or another plan (--to child <slug>), never to a record.' : '';
    die(`runlist split refuses: ${parts.join('\nand ')}${advice}`);
  }

  // The moved lines, with their link paths made to resolve from the new file.
  // `destAbs` for a child is where `runlist new` puts it, read from its render.
  let child = null;
  if (kind === 'child') {
    request = { ...request, title: request.title ?? childTitle(section) };
    child = await childTarget(config, request);
    destAbs = child.filePath;
  }
  const destRepo = toRepoPath(destAbs, repoRoot);
  const destExists = existsSync(destAbs);
  if (kind === 'plan' && !destExists) die(`${destRepo} does not exist.`);

  const identities = createReferenceIdentitySet(filesWithRecords(config).concat([sourceAbs]));
  const rebase = text => (path.dirname(destAbs) === path.dirname(sourceAbs) ? text : rewriteDocumentReferences(`\n${text}`, {
    sourcePath: sourceAbs, outputPath: destAbs, repoRoot, identities, oldPath: sourceAbs, newPath: sourceAbs, rebaseAll: true, withoutFrontmatter: true,
  }).slice(1));
  const movedText = placed.slice(first - 1, last);
  const rebased = rebase(movedText.join('\n')).split('\n');
  if (rebased.length !== movedText.length) die('Internal: link rebasing changed the number of moved lines.');
  const moved = rebased.map((text, k) => ({ text, from: { file: sourceAbs, line: first + k } }));

  // The block as the destination holds it.
  const headingAt = sections.filter(s => s.line >= first && s.line <= last).map(s => s.line);
  const block = [];
  let ancestors = [];
  if (kind === 'record') {
    const shift = 2 - section.level;
    block.push(fresh(`${'#'.repeat(2)} ${section.heading}`), fresh(''), fresh(`From line ${H}`), fresh(''));
    for (const line of moved) {
      if (headingAt.includes(line.from.line)) {
        const m = line.text.match(ATX_PREFIX);
        if (!m) { block.push(line); continue; }
        const level = Math.max(1, Math.min(6, m[2].length + shift));
        block.push({ ...line, text: line.text.replace(ATX_PREFIX, `$1${'#'.repeat(level)}`) });
        const next = lines[line.from.line] ?? '';
        block.push(fresh(''), fresh(`From line ${line.from.line}`));
        if (!blank(next)) block.push(fresh(''));
        continue;
      }
      block.push(line);
    }
  } else if (kind === 'child') {
    // The child's title stands for the section, so its lines need no heading
    // but the 1 a plan body opens with, and the headings under it move up.
    block.push(fresh(`Owns "${sectionLabel(section)}", split from [${escapeLabel(sourceName.title)}](${relLink(destAbs, sourceAbs)}) on ${date}.`), fresh(''), fresh('## Work'), fresh(''));
    for (const line of moved) {
      const m = headingAt.includes(line.from.line) && line.text.match(ATX_PREFIX);
      block.push(m ? { ...line, text: line.text.replace(ATX_PREFIX, `$1${'#'.repeat(Math.min(6, m[2].length + 2 - section.level))}`) } : line);
    }
  } else {
    // A plan keeps the heading levels: a section under an `##` brings the
    // headings it sits under, prefixed `From`, without a count they no longer hold.
    ancestors = [];
    for (let level = 2; level < section.level; level++) {
      const above = sections.filter(s => s.line < H && s.level === level && s.end >= H).at(-1);
      if (above) ancestors.push({ level, heading: `From ${above.heading.replace(COUNT_TAIL, '$2').trimEnd()}` });
    }
    block.push(fresh(`${'#'.repeat(section.level)} From ${section.heading}`), fresh(''));
    block.push(fresh(`Moved here unchanged on ${date} from [${path.basename(sourceAbs)}](${relLink(destAbs, sourceAbs)}).`), fresh(''));
    block.push(...moved);
  }

  // The destination file.
  let destOut;
  let destOld = null;
  let header = [];
  if (destExists) {
    destOld = readFileSync(destAbs, 'utf8');
    if (destOld.includes('\r')) die(`${destRepo} has CRLF line endings; runlist split reads LF files only.`);
    const destLines = destOld.split('\n');
    const hasNewline = destLines.at(-1) === '';
    const count = destLines.length - (hasNewline ? 1 : 0);
    destOut = carry(destAbs, destLines, 1, count);
    let at = destOut.length;
    let insert = block;
    if (kind === 'plan') {
      const destSections = sectionsOf(destLines, destOld);
      // Ancestors the destination already has take the block at their end.
      let host = null;
      const missing = [];
      let scope = destSections;
      for (const a of ancestors) {
        const found = scope.find(s => s.level === a.level && s.heading === a.heading);
        if (!found) { missing.push(a); continue; }
        host = found;
        scope = destSections.filter(s => s.line > found.line && s.line <= found.end);
      }
      const needed = host ? missing.filter(a => a.level > host.level) : ancestors;
      insert = [...needed.flatMap(a => [fresh(`${'#'.repeat(a.level)} ${a.heading}`), fresh('')]), ...block];
      if (host) at = host.end;
      else {
        const history = destSections.find(s => s.level === 2 && /^version history$/i.test(s.text));
        at = history ? history.line - 1 : count;
      }
    }
    while (at > 0 && blank(destOut[at - 1].text)) at--;
    const after = at < destOut.length && !blank(destOut[at].text) ? [fresh('')] : [];
    destOut.splice(at, 0, ...(at > 0 ? [fresh('')] : []), ...insert, ...after);
    if (hasNewline) destOut.push(fresh(''));
  } else if (kind === 'record') {
    const note = settings.recordNote ? ` (${settings.recordNote})` : '';
    const { head, dirty } = standing(repoRoot, sourceRepo);
    const stood = !head ? 'as it stood when moved' : dirty ? `as it stood in the working tree on \`${head}\`` : `as it stood at \`${head}\``;
    header = [
      fresh(`# ${path.basename(sourceAbs)}: ${section.heading}`),
      fresh(''),
      fresh(`Moved from [${path.basename(sourceAbs)}](${relLink(destAbs, sourceAbs)}) on ${date}${note}. The section is that plan's text ${stood}, whole and in plan order, with link paths changed to resolve from this folder; each \`From line\` names its line there.`),
      fresh(''),
    ];
    destOut = [...header, ...block, fresh('')];
  } else {
    destOut = [...block, fresh('')];
  }

  // A child is the repository's own `runlist new` plan, with the block as body.
  const related = kind === 'child' ? relatePlans(config, { sourceAbs, destAbs, sourceFields, movedText }) : new Map();
  if (kind === 'child') {
    const fields = childFields({ section, title: request.title, sourceAbs, sourceName, movedText, date });
    const status = childStatus(sourceFields.status, config);
    child = { ...child, ...await renderChild(config, request, { sourceAbs, bodyOut: destOut, inherit: settings.inherit ?? [], fields: { ...(status ? { status } : {}), ...fields }, related: [...related.keys()] }) };
    destOut = child.lines;
  }

  // The plan: the heading stays, the pointer goes under it.
  const wanted = kind === 'child' ? 'Work' : kind === 'record' ? section.heading : `From ${section.heading}`;
  const destTop = destOut.findIndex(l => l.from === null && /^#{1,6} /.test(l.text) && l.text.replace(/^#+ /, '') === wanted);
  const destHeadings = documentHeadings(textOf(destOut));
  const topSlug = (kind === 'child' && destHeadings.find(h => h.level === 1) || destHeadings.find(h => h.line === destTop + 1))?.slug;
  if (!topSlug) die('Internal: the moved heading is missing from the destination.');
  const href = `${relLink(sourceAbs, destAbs)}#${topSlug}`;
  const pointer = kind === 'record'
    ? `Detail moved to [the ${date} record](${href}).`
    : `Moved to [${path.basename(destAbs, '.md')}](${href}).`;
  const hasNewline = lines.at(-1) === '';
  const total = lines.length - (hasNewline ? 1 : 0);
  const sourceOut = [
    ...carry(sourceAbs, lines, 1, K),
    ...(section.item ? [fresh(`${section.inner}- ${pointer}`)] : [fresh(''), fresh(pointer), ...(keepFrom <= total ? [fresh('')] : [])]),
    ...carry(sourceAbs, lines, keepFrom, total),
    ...(hasNewline ? [fresh('')] : []),
  ];

  if (kind === 'child') addChildEntry(sourceOut, `- [${escapeLabel(request.title)}](${relLink(sourceAbs, destAbs)}) owns "${sectionLabel(section)}", split ${date}.`);

  // related_plans both ways, and parent_plan (written by the child's render).
  const frontmatter = [];
  if (kind !== 'record') {
    const added = addToFrontmatterList(sourceOut, 'related_plans', relLink(sourceAbs, destAbs), sourceAbs);
    if (added) frontmatter.push(`${sourceRepo} related_plans gains ${added}`);
  }
  if (kind === 'plan') {
    const added = addToFrontmatterList(destOut, 'related_plans', relLink(destAbs, sourceAbs), destAbs);
    if (added) frontmatter.push(`${destRepo} related_plans gains ${added}`);
  }
  for (const [file, { added }] of related) {
    frontmatter.push(`${destRepo} related_plans gains ${relLink(destAbs, file)}`);
    if (added) frontmatter.push(`${toRepoPath(file, repoRoot)} related_plans gains ${added}`);
  }

  // Typed counts the move made untrue, in the plan and the destination.
  const counts = [];
  const oldFindings = new Map([[sourceAbs, new Set(typedCountFindings(oldSource).map(f => f.line))]]);
  if (destOld != null) oldFindings.set(destAbs, new Set(typedCountFindings(destOld).map(f => f.line)));
  for (const [file, out] of [[sourceAbs, sourceOut], [destAbs, destOut]]) {
    for (const f of typedCountFindings(textOf(out))) {
      const from = out[f.line - 1].from;
      if (!from || oldFindings.get(from.file)?.has(from.line)) continue;
      const now = f.items + f.rows;
      const text = out[f.line - 1].text;
      const m = text.match(COUNT_TAIL);
      if (!m || Number(m[1]) !== f.count) continue;
      out[f.line - 1] = { ...out[f.line - 1], text: `${text.slice(0, m.index)} (${now})${m[2]}`, counted: true };
      counts.push({ file: toRepoPath(file, repoRoot), line: f.line, from: f.count, to: now });
    }
  }

  // Where each old line of the plan and the destination is now.
  const outputs = new Map([[sourceAbs, sourceOut], [destAbs, destOut]]);
  const written = new Map([...outputs, ...[...related].map(([file, { out }]) => [file, out])]);
  const lineMap = new Map();
  for (const [file, out] of written) out.forEach((l, i) => { if (l.from) lineMap.set(`${l.from.file}\0${l.from.line}`, { file, line: i + 1 }); });
  const where = (file, line) => lineMap.get(`${file}\0${line}`) ?? null;

  // Anchors: an old heading or id whose place or slug changed.
  const anchorMap = new Map();
  const newHeadings = new Map([...outputs].map(([file, out]) => [file, new Map(documentHeadings(textOf(out)).map(h => [h.line, h.slug]))]));
  const anchorsBefore = [[sourceAbs, oldSource]];
  if (destOld != null) anchorsBefore.push([destAbs, destOld]);
  for (const [file, text] of anchorsBefore) {
    const changed = new Map();
    for (const h of documentHeadings(text)) {
      if (!h.slug) continue;
      if (file === sourceAbs && h.line === H) { changed.set(h.slug, { file: destAbs, slug: topSlug }); continue; }
      const now = where(file, h.line);
      const slug = now && newHeadings.get(now.file)?.get(now.line);
      if (now && slug && (now.file !== file || slug !== h.slug)) changed.set(h.slug, { file: now.file, slug });
    }
    for (const a of explicitAnchors(text)) {
      const now = where(file, a.line);
      if (now && now.file !== file && !changed.has(a.id)) changed.set(a.id, { file: now.file, slug: a.id });
    }
    if (changed.size) anchorMap.set(file, changed);
  }

  // Links, in the 2 files and every other document that names either.
  const links = [];
  const fixLinks = (file, out) => {
    const masked = maskedLines(out.map(l => l.text));
    out.forEach((l, i) => {
      if (!l.text.includes('#')) return;
      const origin = l.from?.file ?? file;
      const edits = [];
      const renames = [];
      for (const d of destinationsOn(l.text, masked[i])) {
        const parsed = parseDestination(d.raw);
        if (!parsed) continue;
        const target = parsed.file ? path.resolve(path.dirname(file), parsed.file) : origin;
        const move = anchorMap.get(target)?.get(parsed.fragment);
        const newTarget = move?.file ?? target;
        const fragment = move?.slug ?? parsed.fragment;
        if (newTarget === target && fragment === parsed.fragment && (parsed.file || origin === file)) continue;
        const newPath = newTarget === file ? '' : newTarget === target && parsed.file ? parsed.rawPath : relLink(file, newTarget);
        const value = renderDestination(parsed, newPath, fragment);
        if (value !== d.raw) edits.push({ ...d, value });
        if (value !== d.raw && newTarget !== target && d.label) renames.push({ value, target, newTarget });
      }
      if (!edits.length) return;
      let text = l.text;
      for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.value + text.slice(e.end);
      for (const e of edits) links.push({ file: toRepoPath(file, repoRoot), line: i + 1, from: e.raw, to: e.value });
      out[i] = { ...l, text, renames };
    });
  };
  for (const [file, out] of written) fixLinks(file, out);
  const others = new Map();
  const names = [path.basename(sourceAbs), ...(destOld != null ? [path.basename(destAbs)] : [])];
  if (anchorMap.size) {
    for (const file of filesWithRecords(config)) {
      if (written.has(file)) continue;
      let text;
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      if (!names.some(n => text.includes(n)) && !text.includes('%')) continue;
      const fileLines = text.split('\n');
      const out = carry(file, fileLines, 1, fileLines.length);
      fixLinks(file, out);
      if (textOf(out) !== text) others.set(file, { old: text, out });
    }
  }

  // Line citations into the plan or the destination, placed by git.
  const destName = kind === 'record' ? { ...nameOf(destAbs, ''), title: path.basename(destAbs, '.md') } : nameOf(destAbs, destOld ?? '', child ? request.title : null);
  const planNames = [sourceName, destName, ...[...related].map(([file, { old }]) => nameOf(file, old))];
  const citations = await planCitations(config, {
    sourceAbs, destAbs, destOld, outputs: written, others, where, planNames,
    targets: [sourceAbs, ...(destOld != null ? [destAbs] : []), ...related.keys()],
  });

  // The move itself, checked before anything is written.
  const problems = [
    ...verifyMove({ sourceAbs, destAbs, lines: placed, destOld, first, last, K, keepFrom, total, outputs, names: planNames, repoRoot }),
    ...movedLinkProblems({ sourceAbs, lines: placed, first, last, outputs, anchorMap, repoRoot }),
  ];
  if (problems.length) die(`runlist split stopped before writing: the result did not check out.\n${problems.slice(0, 20).map(p => `  ${p}`).join('\n')}`);

  // Link text naming the plan the link has left. After the check, which holds
  // each moved line to its old words.
  const nameByFile = new Map(planNames.map(n => [n.file, n]));
  const labels = [];
  for (const [file, out] of [...written, ...[...others].map(([f, o]) => [f, o.out])]) {
    if (!out.some(l => l.renames?.length)) continue;
    const masked = maskedLines(out.map(l => l.text));
    out.forEach((l, i) => {
      if (!l.renames?.length) return;
      let text = l.text;
      for (const d of destinationsOn(l.text, masked[i]).reverse()) {
        const rename = d.label && l.renames.find(r => r.value === d.raw);
        const [was, now] = rename ? [nameByFile.get(rename.target), nameByFile.get(rename.newTarget)] : [];
        if (!was || !now) continue;
        const old = l.text.slice(d.label.start, d.label.end);
        const label = renameLabel(old, was, now, kind === 'plan' ? null : sectionLabel(section));
        if (label == null || label === old) continue;
        text = text.slice(0, d.label.start) + label + text.slice(d.label.end);
        labels.push({ file: toRepoPath(file, repoRoot), line: i + 1, from: old, to: label });
      }
      out[i] = { ...l, text };
    });
  }

  const codeMentions = codeFilesNaming(repoRoot, sourceAbs, anchorMap.get(sourceAbs));

  const updates = [];
  const creations = [];
  const finalText = out => textOf(out);
  updates.push({ path: sourceAbs, expectedContent: oldSource, content: finalText(sourceOut) });
  if (destOld != null) updates.push({ path: destAbs, expectedContent: destOld, content: finalText(destOut) });
  else creations.push({ path: destAbs, content: finalText(destOut) });
  for (const [file, { old, out }] of [...related, ...others]) if (finalText(out) !== old) updates.push({ path: file, expectedContent: old, content: finalText(out) });

  const report = {
    plan: sourceRepo,
    section: { heading: section.heading, line: H, end: section.end },
    moved: { from: first, to: last, lines: last - first + 1 },
    to: { kind, path: destRepo, exists: destExists, ...(topic ? { topic } : {}) },
    pointer,
    frontmatter,
    links,
    labels,
    citations: citations.report,
    counts,
    codeMentions,
    files: [...updates.map(u => toRepoPath(u.path, repoRoot)), ...creations.map(c => toRepoPath(c.path, repoRoot))],
    ...(child ? { child: { title: request.title, status: child.status } } : {}),
    ...(child && (sourceFields.hub?.length || sourceFields.runlist?.length) ? { orderedHub: `runlist hub add ${sourceRepo} ${destRepo}` } : {}),
    ...(child?.approximate ? { approximate: true } : {}),
  };
  return { report, updates, creations, child };
}

// Where `runlist new plan <slug>` puts the child, and its title.
async function childTarget(config, request) {
  return runNew(['plan', request.target, ...(request.title ? ['--title', request.title] : [])], config, { render: request.apply ? 'apply' : 'preview', bodyInput: '## Moved\n' });
}

// The child as `runlist new plan <slug>` renders it, with parent_plan,
// related_plans and the inherited keys as the body's leading frontmatter. A
// preview does not run a template that is the repository's own code, so its
// child is the draft under a stand-in frontmatter, and says so.
async function renderChild(config, request, { sourceAbs, bodyOut, inherit, fields, related }) {
  const fmLines = extractFrontmatter(readFileSync(sourceAbs, 'utf8')).frontmatter.split('\n');
  const copied = [];
  for (const key of inherit) {
    const at = frontmatterKey(['---', ...fmLines, '---'], key);
    if (!at || at.start === -1) continue;
    const block = fmLines.slice(at.start - 1, at.end - 1);
    if (block.length === 1 && block[0].trim() === `${key}:`) continue;
    copied.push(...block);
  }
  const target = await childTarget(config, request);
  const parentRef = relLink(target.filePath, sourceAbs);
  const fm = [
    ...Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    `parent_plan: ${parentRef}`, 'related_plans:', `  - ${parentRef}`, ...related.map(file => `  - ${relLink(target.filePath, file)}`), ...copied,
  ].join('\n');
  const body = textOf(bodyOut);
  const rendered = await runNew(['plan', request.target, ...(request.title ? ['--title', request.title] : [])], config, { render: request.apply ? 'apply' : 'preview', bodyInput: `---\n${fm}\n---\n${body}` });
  const approximate = rendered.content == null;
  const content = rendered.content ?? `---\ntype: plan\n${fm}\n---\n\n# ${rendered.title}\n\n${body.trim()}\n`;
  const out = content.split('\n').map(fresh);
  const ours = [...bodyOut];
  while (ours.length && blank(ours.at(-1).text)) ours.pop();
  const at = out.findIndex((_, i) => ours.every((l, k) => out[i + k]?.text === l.text));
  if (at === -1) die(`The plan template did not keep the moved text whole in ${rendered.repoPath}; split cannot place it.`);
  ours.forEach((l, k) => { out[at + k] = { ...out[at + k], from: l.from }; });
  const status = parseSimpleFrontmatter(extractFrontmatter(content).frontmatter ?? '').status ?? 'planned';
  return { lines: out, approximate, status };
}

// ── line citations ──────────────────────────────────────────────────────

async function planCitations(config, ctx) {
  const repoRoot = config.repoRoot;
  const report = { rewritten: [], left: [], read: false };
  const settings = citationSettings(config);
  if (!settings) return { report: { ...report, off: true } };
  const mdFiles = markdownFiles(repoRoot);
  if (!mdFiles) return { report: { ...report, noGit: true } };
  const all = collectDocFiles(config).map(f => toRepoPath(f, repoRoot));
  const sourceRepo = toRepoPath(ctx.sourceAbs, repoRoot);
  const destRepo = toRepoPath(ctx.destAbs, repoRoot);
  const targets = new Set(ctx.targets.map(f => toRepoPath(f, repoRoot)));
  const nameByFile = new Map(ctx.planNames.map(n => [n.file, n]));
  // A stem or title 2 documents share names neither.
  const stems = new Map();
  for (const p of all) stems.set(path.posix.basename(p, '.md'), (stems.get(path.posix.basename(p, '.md')) ?? 0) + 1);
  const cited = ctx.planNames.filter(n => targets.has(toRepoPath(n.file, repoRoot))).map(n => (stems.get(n.stem) > 1 ? { ...n, stem: null } : n));
  const prose = (text, citing = null) => proseCitations(text, cited, repoRoot, citing);
  const citing = all.filter(p => !citingFileSkipped(p, settings, config)).filter(p => {
    if (p === sourceRepo || p === destRepo) return true;
    try { const t = readFileSync(path.join(repoRoot, p), 'utf8'); return cited.some(n => t.includes(n.base) || (n.stem && t.includes(n.stem)) || t.includes(n.title)); } catch { return false; }
  });
  if (!citing.includes(sourceRepo)) citing.push(sourceRepo);
  const { results } = await readLineCitations(config, citing, { indexedPaths: all });
  const inProse = citing.filter(p => { try { return prose(readFileSync(path.join(repoRoot, p), 'utf8'), p).length > 0; } catch { return false; } });
  if (inProse.length) {
    const read = await readLineCitations(config, inProse, { indexedPaths: all, find: prose, cache: null });
    results.push(...read.results.filter(r => targets.has(r.target)));
  }
  report.read = true;
  const after = new Set([...mdFiles, destRepo]);
  const resolve = makeResolver(after, [new Set(all.filter(p => !p.includes('/archived/'))), new Set(all)]);
  const abs = p => path.join(repoRoot, p);

  // The citing line's place after the move, and what each citation becomes.
  const byLine = new Map();
  for (const r of results) {
    const citingAbs = abs(r.file);
    const lineNow = ctx.where(citingAbs, r.line) ?? (ctx.outputs.has(citingAbs) ? null : { file: citingAbs, line: r.line });
    if (!lineNow) continue;
    const movedLine = lineNow.file !== citingAbs;
    const relevant = targets.has(r.target) || movedLine;
    const key = `${lineNow.file}\0${lineNow.line}`;
    if (!byLine.has(key)) byLine.set(key, { at: lineNow, moved: movedLine, entries: [] });
    const entry = { r, relevant, change: null, problem: null };
    byLine.get(key).entries.push(entry);
    if (r.skipped) { if (relevant) entry.problem = r.skipped === 'uncommitted' ? 'the citing line is not committed, so git cannot say what it cited' : 'git holds no copy of the target as the line was written'; continue; }
    let newFile = null;
    const items = [];
    for (const placed of r.items) {
      const pre = placed.status === 'fresh' ? placed.from : placed.status === 'shifted' ? placed.line : null;
      if (!targets.has(r.target)) { items.push({ from: placed.from, to: placed.to }); if (placed.status !== 'fresh') entry.drifted = true; continue; }
      if (pre == null) { entry.problem = `git places no text for line ${placed.from} (${placed.status})`; break; }
      const width = placed.to - placed.from;
      const startAt = ctx.where(abs(r.target), pre);
      if (!startAt) { entry.problem = `line ${placed.from} was a blank line the move dropped`; break; }
      for (let k = 1; k <= width; k++) {
        const next = ctx.where(abs(r.target), pre + k);
        if (!next || next.file !== startAt.file || next.line !== startAt.line + k) { entry.problem = `lines ${placed.from}-${placed.to} no longer sit together`; break; }
      }
      if (entry.problem) break;
      if (newFile && newFile !== startAt.file) { entry.problem = 'its numbers now sit in 2 files'; break; }
      newFile = startAt.file;
      items.push({ from: startAt.line, to: startAt.line + width });
    }
    if (entry.problem) continue;
    if (r.cite.form === 'prose') {
      const now = nameByFile.get(newFile);
      const [item] = items;
      const same = newFile === abs(r.target) && item.from === r.cite.items[0].from && item.to === r.cite.items[0].to;
      if (!same) entry.change = { original: r.cite.raw, replacement: `${now.base} line ${item.from}`, item, now };
      continue;
    }
    const targetNow = newFile ? toRepoPath(newFile, repoRoot) : r.target;
    const citingNow = toRepoPath(lineNow.file, repoRoot);
    let token = r.cite.token;
    if (resolve(token, citingNow).path !== targetNow) {
      if (r.cite.continuation) { entry.problem = 'a bare `:N` cannot name another file'; continue; }
      token = tokenFor(targetNow, citingNow, r.cite.token, resolve);
    }
    const suffix = formatSuffix(r.cite, items);
    const original = r.cite.raw;
    const replacement = r.cite.continuation ? suffix : `${token}${suffix}`;
    if (replacement !== original) entry.change = { original, replacement };
  }

  for (const { at, moved, entries } of byLine.values()) {
    const out = ctx.outputs.get(at.file) ?? ctx.others.get(at.file)?.out;
    const changes = entries.filter(e => e.change);
    const problems = entries.filter(e => e.problem);
    for (const e of problems) report.left.push({ file: toRepoPath(at.file, repoRoot), line: at.line, cite: e.r.cite.raw, reason: e.problem });
    if (!changes.length) continue;
    // A rewrite makes the line new to blame, which would hide a citation on it
    // git could not place; such a line is left whole, unless it moved anyway.
    const hidden = !moved && entries.some(e => e.problem || (e.drifted && !e.change));
    if (hidden) {
      for (const e of changes) report.left.push({ file: toRepoPath(at.file, repoRoot), line: at.line, cite: e.change.original, reason: 'another citation on its line could not be placed', wanted: e.change.replacement });
      continue;
    }
    let lineOut = out;
    if (!lineOut) {
      const text = readFileSync(at.file, 'utf8');
      const fileLines = text.split('\n');
      lineOut = carry(at.file, fileLines, 1, fileLines.length);
      ctx.others.set(at.file, { old: text, out: lineOut });
    }
    const current = lineOut[at.line - 1];
    const edits = [];
    for (const e of changes) {
      const inWords = e.r.cite.form === 'prose';
      const find = inWords ? prose : findLineCitations;
      const oldCites = find(e.r.lineText)[0]?.cites ?? [];
      const index = oldCites.findIndex(c => c.start === e.r.cite.start && c.raw === e.r.cite.raw);
      const now = find(current.text)[0]?.cites[index];
      if (now && inWords) {
        const value = renderProse(current.text, now, e.change.item, { target: abs(e.r.target), now: e.change.now, file: at.file });
        edits.push({ start: now.start, end: now.end, value, e });
        continue;
      }
      if (!now || now.raw !== e.r.cite.raw) { report.left.push({ file: toRepoPath(at.file, repoRoot), line: at.line, cite: e.change.original, reason: 'its line changed while it was read' }); continue; }
      edits.push({ start: e.r.cite.continuation ? now.suffixStart : now.start, end: now.end, value: e.change.replacement, e });
    }
    let text = current.text;
    for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
    lineOut[at.line - 1] = { ...current, text };
    for (const edit of edits) report.rewritten.push({ file: toRepoPath(at.file, repoRoot), line: at.line, from: edit.e.change.original, to: edit.value });
  }
  return { report };
}

// The shortest token that names `target` from `citing`: its basename when
// that is unique, else a path relative to the citing file, else from the root.
function tokenFor(target, citing, original, resolve) {
  const base = path.posix.basename(target);
  if (!original.includes('/') && resolve(base, citing).path === target) return base;
  const relative = path.posix.relative(path.posix.dirname(citing), target);
  if (resolve(relative, citing).path === target) return relative;
  return target;
}

// ── the check before writing ────────────────────────────────────────────

// A line as the check compares it: link destinations and line citations
// blanked, and a heading's level and count left out, the parts a split may change.
function comparable(text, inProse) {
  let out = text;
  for (const c of [...(inProse(text)[0]?.cites ?? [])].reverse()) out = out.slice(0, c.start) + out.slice(c.end);
  const masked = maskCode([out])[0];
  for (const d of destinationsOn(out, masked).sort((a, b) => b.start - a.start)) out = out.slice(0, d.start) + out.slice(d.end);
  const cites = findLineCitations(out)[0]?.cites ?? [];
  for (const c of [...cites].sort((a, b) => b.start - a.start)) out = out.slice(0, c.start) + out.slice(c.end);
  if (ATX_PREFIX.test(out)) out = out.replace(ATX_PREFIX, '$1#').replace(COUNT_TAIL, '$2');
  return out;
}

function verifyMove({ sourceAbs, destAbs, lines, destOld, first, last, K, keepFrom, total, outputs, names, repoRoot }) {
  const problems = [];
  const inProse = text => proseCitations(text, names, repoRoot);
  const seen = new Map();
  const destLines = destOld?.split('\n') ?? [];
  for (const [file, out] of outputs) {
    const previous = new Map();
    out.forEach((l, i) => {
      if (!l.from) return;
      const key = `${l.from.file}\0${l.from.line}`;
      if (seen.has(key)) problems.push(`${path.basename(l.from.file)}:${l.from.line} landed twice`);
      seen.set(key, { file, line: i + 1 });
      const before = l.from.file === sourceAbs ? lines[l.from.line - 1] : destLines[l.from.line - 1];
      if (comparable(before, inProse) !== comparable(l.text, inProse)) problems.push(`${path.basename(file)}:${i + 1} differs from ${path.basename(l.from.file)}:${l.from.line} beyond its links and citations`);
      const earlier = previous.get(l.from.file);
      if (earlier != null && l.from.line < earlier) problems.push(`${path.basename(file)}:${i + 1} is out of order`);
      previous.set(l.from.file, l.from.line);
    });
  }
  const moved = n => n >= first && n <= last;
  const dropped = n => (n > K && n < first) || (n > last && n < keepFrom);
  for (let n = 1; n <= total; n++) {
    const now = seen.get(`${sourceAbs}\0${n}`);
    if (dropped(n)) { if (now) problems.push(`plan line ${n} should have been replaced by the pointer`); continue; }
    if (!now) { problems.push(`plan line ${n} is missing`); continue; }
    if (moved(n) && now.file !== destAbs) problems.push(`plan line ${n} did not move`);
    if (!moved(n) && now.file !== sourceAbs) problems.push(`plan line ${n} left the plan`);
  }
  if (destOld != null) {
    const count = destLines.length - (destLines.at(-1) === '' ? 1 : 0);
    for (let n = 1; n <= count; n++) if (seen.get(`${destAbs}\0${n}`)?.file !== destAbs) problems.push(`destination line ${n} is missing`);
  }
  for (let n = K + 1; n < first; n++) if (!blank(lines[n - 1])) problems.push(`plan line ${n} is not blank but was dropped`);
  for (let n = last + 1; n < keepFrom; n++) if (!blank(lines[n - 1])) problems.push(`plan line ${n} is not blank but was dropped`);
  return problems;
}

// The file a link destination reaches from `fromFile`, and its fragment, or
// null for a URL or a root-relative path.
function linkTarget(raw, fromFile) {
  const inner = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw;
  const hash = inner.indexOf('#');
  let file = (hash === -1 ? inner : inner.slice(0, hash)).replace(/\?.*$/, '');
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(file)) return null;
  file = file.replace(/\\([\s()[\]<>])/g, '$1');
  try { file = decodeURIComponent(file); } catch { /* as written */ }
  let fragment = hash === -1 ? null : inner.slice(hash + 1);
  try { if (fragment != null) fragment = decodeURIComponent(fragment); } catch { /* as written */ }
  return { file: file ? path.resolve(path.dirname(fromFile), file) : fromFile, fragment };
}

// Each relative link on a line that left the plan reaches, from its new file,
// the file it reached before, or the new place of the anchor it named. Lines
// that are code (fenced, indented or HTML) are left out, read from the moved
// block alone as the link rebasing reads them; a link whose target did not
// exist is not checked.
export function movedLinkProblems({ sourceAbs, lines, first = 1, last = lines.length, outputs, anchorMap, repoRoot }) {
  const blockProse = markdownProseLines(lines.slice(first - 1, last).join('\n'));
  const prose = n => n >= first && n <= last && blockProse[n - first];
  const maskedBefore = maskedLines(lines);
  const problems = [];
  for (const [file, out] of outputs) {
    if (file === sourceAbs) continue;
    const maskedAfter = maskedLines(out.map(l => l.text));
    out.forEach((l, i) => {
      if (l.from?.file !== sourceAbs || !prose(l.from.line)) return;
      const n = l.from.line;
      const before = destinationsOn(lines[n - 1], maskedBefore[n - 1]);
      const after = destinationsOn(l.text, maskedAfter[i]);
      const where = `${toRepoPath(file, repoRoot)}:${i + 1}`;
      if (before.length !== after.length) { problems.push(`${where} holds ${after.length} links where plan line ${n} held ${before.length}`); return; }
      before.forEach((d, k) => {
        const was = linkTarget(d.raw, sourceAbs);
        if (!was || !existsSync(was.file)) return;
        const now = linkTarget(after[k].raw, file);
        if (now?.file === was.file) return;
        const moved = was.fragment != null ? anchorMap.get(was.file)?.get(was.fragment) : null;
        if (moved && now?.file === moved.file) return;
        problems.push(`${where} \`${after[k].raw}\` no longer reaches ${toRepoPath(was.file, repoRoot)}, which plan line ${n} linked`);
      });
    });
  }
  return problems;
}

// Files outside the documents that name a moved anchor: listed, not edited.
function codeFilesNaming(repoRoot, sourceAbs, changed) {
  if (!changed?.size) return [];
  const base = path.basename(sourceAbs);
  const out = git(repoRoot, ['grep', '-n', '-I', '-F', '-e', `${base}#`, '--', '.', ':(exclude)*.md']);
  if (!out) return [];
  return out.split('\n').filter(Boolean).filter(row => [...changed.keys()].some(slug => row.includes(`${base}#${slug}`))).slice(0, 50);
}

// ── the command ─────────────────────────────────────────────────────────

export async function runSplit(argv, config, { dryRun = false } = {}) {
  const args = parseArgs(argv);
  const [plan, target] = args.positional;
  if (!plan || !args.section || !args.to) die(USAGE);
  const apply = args.apply && !dryRun;
  const request = { plan, section: args.section, to: args.to, target, title: args.title, allow: args.allow, apply };
  const planned = await planSplit(config, request);
  const { report } = planned;
  if (args.json) {
    if (apply) await write(config, planned);
    process.stdout.write(`${JSON.stringify({ ...report, applied: apply }, null, 2)}\n`);
    return report;
  }
  printReport(report, apply);
  if (!apply) {
    process.stdout.write(dim('Preview only. Run again with --apply to write.\n'));
    return report;
  }
  await write(config, planned);
  process.stdout.write(`${green('Split')}: ${report.files.join(', ')}\n`);
  return report;
}

async function write(config, { updates, creations, report }) {
  try {
    mutateFileSet({ updates, creations }, { repoRoot: config.repoRoot });
  } catch (err) {
    if (err instanceof MutationConflictError) die(`A file changed while the split was worked out; nothing was written. Run it again.\n${err.message}`);
    throw err;
  }
  try {
    const { regenIndex } = await import('./lifecycle.mjs');
    regenIndex(config);
  } catch (err) { warn(`Index not regenerated: ${err.message}`); }
  if (report.to.kind === 'child') {
    try { config.hooks?.onNew?.({ path: report.to.path, status: report.child.status, type: 'plan' }); } catch (err) { warn(`Hook 'onNew' threw: ${err.message}`); }
  }
}

function printReport(r, apply) {
  const verb = apply ? '' : 'would ';
  const done = word => (apply ? word : `would be ${word}`);
  const w = s => process.stdout.write(`${s}\n`);
  const dest = r.to.kind === 'record' ? `the record ${r.to.path}${r.to.exists ? ' (appended)' : ''}` : r.to.kind === 'child' ? `the new child ${r.to.path}` : `the end of ${r.to.path}`;
  w(`${r.plan}:${r.section.line} § ${r.section.heading}`);
  w(`  ${verb}move lines ${r.moved.from} to ${r.moved.to} (${r.moved.lines}) to ${dest}; the heading stays with:`);
  w(`    ${r.pointer}`);
  if (r.child) w(`  the child is \`${r.child.status}\`, titled "${r.child.title}", and listed under Child plans`);
  for (const f of r.frontmatter) w(`  ${f}`);
  if (r.links.length) {
    w(`  links: ${r.links.length} ${done('repointed')}`);
    for (const l of r.links) w(`    ${l.file}:${l.line} \`${l.from}\` → \`${l.to}\``);
  }
  for (const l of r.labels) w(`    ${l.file}:${l.line} link text "${l.from}" → "${l.to}"`);
  const c = r.citations;
  if (c.off) w('  line citations: off in config');
  else if (c.noGit) w('  line citations: not read (not a git repository)');
  else {
    w(`  line citations: ${c.rewritten.length} ${done('rewritten')}, ${c.left.length} ${done('left')}`);
    for (const x of c.rewritten) w(`    ${x.file}:${x.line} \`${x.from}\` → \`${x.to}\``);
    for (const x of c.left) w(`    left ${x.file}:${x.line} \`${x.cite}\`: ${x.reason}${x.wanted ? `; it would read \`${x.wanted}\`` : ''}`);
  }
  for (const x of r.counts) w(`  typed count: ${x.file}:${x.line} (${x.from}) → (${x.to})`);
  if (r.codeMentions.length) {
    w(`  files outside the documents naming a moved anchor, not edited (${r.codeMentions.length}):`);
    for (const m of r.codeMentions) w(`    ${m.slice(0, 200)}`);
  }
  if (r.orderedHub) w(`  ${r.plan} orders its children; to give this one a place: ${r.orderedHub}`);
  if (r.approximate) w(dim('  The plan template is the repository\'s own code, which a preview does not run; the child\'s line numbers above count from the draft.'));
  w('  checked: each moved line lands once, unchanged but for link paths and citations, each moved link reaches what it reached before, and the plan keeps every other line.');
}
