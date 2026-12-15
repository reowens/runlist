import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { extractFrontmatter } from './frontmatter.mjs';
import { documentHeadings, explicitAnchors, fencedLines, maskCode } from './anchors.mjs';
import { typedCountFindings } from './typed-counts.mjs';
import { LIST_MARKER, rankSections } from './section.mjs';
import { citationSettings, citingFileSkipped, findLineCitations, formatSuffix, makeResolver, readLineCitations } from './line-citations.mjs';
import { createReferenceIdentitySet, markdownProseLines, rewriteDocumentReferences } from './reference-planner.mjs';
import { filesWithRecords, recordDirsOf } from './record-dirs.mjs';
import { collectDocFiles, resolveDocArg } from './index.mjs';
import { MutationConflictError, mutateFileSet } from './atomic-mutation.mjs';
import { runNew, slugify } from './new.mjs';
import { dim, green } from './color.mjs';
import { die, toRepoPath, warn } from './util.mjs';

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
const ALLOW_KINDS = ['open-boxes', 'rulings', 'holds'];

const blank = line => line.trim() === '';
const slash = p => p.split(path.sep).join('/');
const relLink = (fromFile, toFile) => slash(path.relative(path.dirname(fromFile), toFile)) || path.basename(toFile);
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

function selectSection(sections, query) {
  if (/^\d+$/.test(query)) {
    const at = sections.find(s => s.line === Number(query));
    if (at) return at;
  }
  const tier = rankSections(sections, query).find(t => t.length);
  if (!tier) return { missing: true };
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
      found.push({ start, end: start + m[2].length });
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

  const picked = selectSection(sections, request.section);
  if (picked.missing) die(`No heading in ${sourceRepo} matches "${request.section}". \`runlist show ${sourceRepo}\` lists them.`);
  if (picked.ambiguous) {
    die(`"${request.section}" matches ${picked.ambiguous.length} headings in ${sourceRepo}; name one by its line:\n${picked.ambiguous.map(s => `  --section ${s.line}   ${'#'.repeat(s.level)} ${s.heading}`).join('\n')}`);
  }
  const section = picked;
  if (section.level === 1) die(`${sourceRepo}:${section.line} is the document's title; split moves a section under it.`);
  if (section.setext) die(`${sourceRepo}:${section.line} is an underlined heading; split moves sections with \`#\` headings.`);

  // What moves: the section's body, less blank lines at either end and a
  // closing thematic break, which stay as the plan's separator.
  const H = section.line;
  let last = section.end;
  while (last > H && blank(lines[last - 1])) last--;
  let keepFrom = section.end + 1;
  if (last > H && THEMATIC_BREAK.test(lines[last - 1])) {
    keepFrom = last;
    last--;
    while (last > H && blank(lines[last - 1])) last--;
  }
  let first = H + 1;
  while (first <= last && blank(lines[first - 1])) first++;
  if (first > last) die(`${sourceRepo}:${H} has nothing under its heading to move.`);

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
  const movedText = lines.slice(first - 1, last);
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
  } else {
    // A plan keeps the heading levels: a section under an `##` brings the
    // headings it sits under, prefixed `From`, without a count they no longer hold.
    ancestors = [];
    for (let level = 2; level < section.level; level++) {
      const above = sections.filter(s => s.line < H && s.level === level && s.end >= H).at(-1);
      if (above) ancestors.push({ level, heading: `From ${above.heading.replace(COUNT_TAIL, '$2').trimEnd()}` });
    }
    block.push(fresh(`${'#'.repeat(section.level)} From ${section.heading}`), fresh(''));
    if (kind === 'plan') block.push(fresh(`Moved here unchanged on ${date} from [${path.basename(sourceAbs)}](${relLink(destAbs, sourceAbs)}).`), fresh(''));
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
    const wrappers = ancestors.flatMap(a => [fresh(`${'#'.repeat(a.level)} ${a.heading}`), fresh('')]);
    destOut = [...wrappers, ...block, fresh('')];
  }

  // A child is the repository's own `runlist new` plan, with the block as body.
  if (kind === 'child') {
    child = { ...child, ...await renderChild(config, request, { sourceAbs, bodyOut: destOut, inherit: settings.inherit ?? [] }) };
    destOut = child.lines;
  }

  // The plan: the heading stays, the pointer goes under it.
  const destTop = destOut.findIndex(l => l.from === null && /^#{1,6} /.test(l.text) && l.text.replace(/^#+ /, '') === (kind === 'record' ? section.heading : `From ${section.heading}`));
  const destHeadings = documentHeadings(textOf(destOut));
  const topSlug = destHeadings.find(h => h.line === destTop + 1)?.slug;
  if (!topSlug) die('Internal: the moved heading is missing from the destination.');
  const href = `${relLink(sourceAbs, destAbs)}#${topSlug}`;
  const pointer = kind === 'record'
    ? `Detail moved to [the ${date} record](${href}).`
    : `Moved to [${path.basename(destAbs, '.md')}](${href}).`;
  const hasNewline = lines.at(-1) === '';
  const total = lines.length - (hasNewline ? 1 : 0);
  const sourceOut = [
    ...carry(sourceAbs, lines, 1, H),
    fresh(''),
    fresh(pointer),
    ...(keepFrom <= total ? [fresh('')] : []),
    ...carry(sourceAbs, lines, keepFrom, total),
    ...(hasNewline ? [fresh('')] : []),
  ];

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
  const lineMap = new Map();
  for (const [file, out] of outputs) out.forEach((l, i) => { if (l.from) lineMap.set(`${l.from.file}\0${l.from.line}`, { file, line: i + 1 }); });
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
      }
      if (!edits.length) return;
      let text = l.text;
      for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.value + text.slice(e.end);
      for (const e of edits) links.push({ file: toRepoPath(file, repoRoot), line: i + 1, from: e.raw, to: e.value });
      out[i] = { ...l, text };
    });
  };
  for (const [file, out] of outputs) fixLinks(file, out);
  const others = new Map();
  const names = [path.basename(sourceAbs), ...(destOld != null ? [path.basename(destAbs)] : [])];
  if (anchorMap.size) {
    for (const file of filesWithRecords(config)) {
      if (outputs.has(file)) continue;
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
  const citations = await planCitations(config, {
    sourceAbs, destAbs, destOld, outputs, others, where, names,
  });

  // The move itself, checked before anything is written.
  const problems = [
    ...verifyMove({ sourceAbs, destAbs, lines, destOld, first, last, H, keepFrom, total, outputs }),
    ...movedLinkProblems({ sourceAbs, lines, first, last, outputs, anchorMap, repoRoot }),
  ];
  if (problems.length) die(`runlist split stopped before writing: the result did not check out.\n${problems.slice(0, 20).map(p => `  ${p}`).join('\n')}`);

  const codeMentions = codeFilesNaming(repoRoot, sourceAbs, anchorMap.get(sourceAbs));

  const updates = [];
  const creations = [];
  const finalText = out => textOf(out);
  updates.push({ path: sourceAbs, expectedContent: oldSource, content: finalText(sourceOut) });
  if (destOld != null) updates.push({ path: destAbs, expectedContent: destOld, content: finalText(destOut) });
  else creations.push({ path: destAbs, content: finalText(destOut) });
  for (const [file, { old, out }] of others) updates.push({ path: file, expectedContent: old, content: finalText(out) });

  const report = {
    plan: sourceRepo,
    section: { heading: section.heading, line: H, end: section.end },
    moved: { from: first, to: last, lines: last - first + 1 },
    to: { kind, path: destRepo, exists: destExists, ...(topic ? { topic } : {}) },
    pointer,
    frontmatter,
    links,
    citations: citations.report,
    counts,
    codeMentions,
    files: [...updates.map(u => toRepoPath(u.path, repoRoot)), ...creations.map(c => toRepoPath(c.path, repoRoot))],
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
async function renderChild(config, request, { sourceAbs, bodyOut, inherit }) {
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
  const fm = [`parent_plan: ${parentRef}`, 'related_plans:', `  - ${parentRef}`, ...copied].join('\n');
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
  return { lines: out, approximate };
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
  const targets = new Set([sourceRepo, ...(ctx.destOld != null ? [destRepo] : [])]);
  const citing = all.filter(p => !citingFileSkipped(p, settings, config)).filter(p => {
    if (p === sourceRepo || p === destRepo) return true;
    try { const t = readFileSync(path.join(repoRoot, p), 'utf8'); return ctx.names.some(n => t.includes(n)); } catch { return false; }
  });
  if (!citing.includes(sourceRepo)) citing.push(sourceRepo);
  const { results } = await readLineCitations(config, citing, { indexedPaths: all });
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
    const found = findLineCitations(current.text)[0]?.cites ?? [];
    const edits = [];
    for (const e of changes) {
      const oldCites = findLineCitations(e.r.lineText)[0]?.cites ?? [];
      const index = oldCites.findIndex(c => c.start === e.r.cite.start && c.raw === e.r.cite.raw);
      const now = found[index];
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
function comparable(text) {
  const masked = maskCode([text])[0];
  let out = text;
  for (const d of destinationsOn(text, masked).sort((a, b) => b.start - a.start)) out = out.slice(0, d.start) + out.slice(d.end);
  const cites = findLineCitations(out)[0]?.cites ?? [];
  for (const c of [...cites].sort((a, b) => b.start - a.start)) out = out.slice(0, c.start) + out.slice(c.end);
  if (ATX_PREFIX.test(out)) out = out.replace(ATX_PREFIX, '$1#').replace(COUNT_TAIL, '$2');
  return out;
}

function verifyMove({ sourceAbs, destAbs, lines, destOld, first, last, H, keepFrom, total, outputs }) {
  const problems = [];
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
      if (comparable(before) !== comparable(l.text)) problems.push(`${path.basename(file)}:${i + 1} differs from ${path.basename(l.from.file)}:${l.from.line} beyond its links and citations`);
      const earlier = previous.get(l.from.file);
      if (earlier != null && l.from.line < earlier) problems.push(`${path.basename(file)}:${i + 1} is out of order`);
      previous.set(l.from.file, l.from.line);
    });
  }
  const moved = n => n >= first && n <= last;
  const dropped = n => (n > H && n < first) || (n > last && n < keepFrom);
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
  for (let n = H + 1; n < first; n++) if (!blank(lines[n - 1])) problems.push(`plan line ${n} is not blank but was dropped`);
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
    try { config.hooks?.onNew?.({ path: report.to.path, status: 'planned', type: 'plan' }); } catch (err) { warn(`Hook 'onNew' threw: ${err.message}`); }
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
  for (const f of r.frontmatter) w(`  ${f}`);
  if (r.links.length) {
    w(`  links: ${r.links.length} ${done('repointed')}`);
    for (const l of r.links) w(`    ${l.file}:${l.line} \`${l.from}\` → \`${l.to}\``);
  }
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
  if (r.approximate) w(dim('  The plan template is the repository\'s own code, which a preview does not run; the child\'s line numbers above count from the draft.'));
  w('  checked: each moved line lands once, unchanged but for link paths and citations, each moved link reaches what it reached before, and the plan keeps every other line.');
}
