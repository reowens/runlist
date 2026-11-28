import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, normalizeEol } from './frontmatter.mjs';
import { maskInlineCodeLine } from './markdown-code-spans.mjs';
import { INLINE_LINK_PATTERN } from './extractors.mjs';
import { bodyLinkRoots, resolveBodyLinkTargetWithin } from './body-link.mjs';
import { suggestCandidates, toRepoPath } from './util.mjs';

// Body links into a Markdown heading: `[x](other.md#some-heading)` and
// `[x](#some-heading)`. GitHub gives every rendered heading an id from its text
// (github-slugger, which GitHub's own renderer agrees with), and an explicit
// `<a id>` or `<a name>` adds one; a link whose fragment names neither opens
// the target at its top. `runlist check` warns for each, naming the link's
// file and line and the target file, with the nearest heading when one is close.
//
// Out of scope here: fragments on non-Markdown targets, external URLs, and
// `#L12` line fragments, which are line citations rather than anchors.

// GitHub keeps letters (Unicode Alphabetic, so circled letters too), marks,
// decimal digits, connector punctuation (`_`), space and `-`, lowercases, and
// turns each space into `-`. Everything else goes: `§`, em and en dashes,
// emoji, `.`, `:`, `/`, backticks. A mark that follows an emoji (U+FE0F) is
// kept, as GitHub keeps it.
const SLUG_STRIP = /[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu;

export function githubSlug(text) {
  return String(text).toLowerCase().replace(SLUG_STRIP, '').replace(/ /g, '-');
}

// GitHub numbers a repeated slug -1, -2, ... and never reuses one a heading
// already took, so `x`, `x`, `x-1` read `x`, `x-1`, `x-1-1`.
export function createSlugger() {
  const occurrences = new Map();
  return (text) => {
    const base = githubSlug(text);
    let result = base;
    while (occurrences.has(result)) {
      const next = occurrences.get(base) + 1;
      occurrences.set(base, next);
      result = `${base}-${next}`;
    }
    occurrences.set(result, 0);
    return result;
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', sect: '§', hellip: '…', rarr: '→', larr: '←', middot: '·', copy: '©', reg: '®', trade: '™' };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return whole; }
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// `_x_` and `__x__` are emphasis when the run opens before a non-space and
// closes after one with no word character outside it; `snake_case` stays.
function stripUnderscoreEmphasis(text) {
  const runs = [...text.matchAll(/_+/g)].map(m => {
    const before = text[m.index - 1] ?? ' ';
    const after = text[m.index + m[0].length] ?? ' ';
    const word = ch => /[\p{L}\p{N}]/u.test(ch);
    const space = ch => /\s/.test(ch);
    return { start: m.index, length: m[0].length, opens: !space(after) && !word(before), closes: !space(before) && !word(after) };
  });
  const drop = new Set();
  const openers = [];
  for (const run of runs) {
    const opener = run.closes ? openers.findLastIndex(o => o.length === run.length) : -1;
    if (opener !== -1) {
      drop.add(openers[opener]);
      drop.add(run);
      openers.splice(opener);
    } else if (run.opens) {
      openers.push(run);
    }
  }
  let out = '';
  let cursor = 0;
  for (const run of runs) {
    if (!drop.has(run)) continue;
    out += text.slice(cursor, run.start);
    cursor = run.start + run.length;
  }
  return out + text.slice(cursor);
}

// The text GitHub renders for a heading's inline Markdown, which is what its
// slug is made from: a link or image keeps its text, a code span its content,
// HTML tags and emphasis markers go, backslash escapes and entities resolve.
export function headingText(source) {
  const code = [];
  const runs = [...source.matchAll(/`+/g)];
  let held = '';
  let cursor = 0;
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i];
    const close = runs.findIndex((r, j) => j > i && r[0].length === open[0].length);
    if (close === -1) continue;
    let content = source.slice(open.index + open[0].length, runs[close].index);
    if (/^ .*[^ ].* $/s.test(content)) content = content.slice(1, -1);
    held += source.slice(cursor, open.index) + `\uE002${code.push(content) - 1}\uE003`;
    cursor = runs[close].index + runs[close][0].length;
    i = close;
  }
  held += source.slice(cursor);
  return renderInline(held).replace(/\uE002(\d+)\uE003/g, (_, n) => code[Number(n)]).trim();
}

function renderInline(text) {
  const escaped = [];
  let out = text.replace(/\\([!-/:-@[-`{-~])/g, (_, ch) => `${escaped.push(ch) - 1}`);
  out = out
    .replace(/<((?:[a-z][a-z0-9+.-]{1,31}):[^\s<>]*)>/gi, '$1')
    .replace(/<([^\s<>@]+@[^\s<>@]+)>/g, '$1')
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi, '')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, '')
    .replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  out = stripUnderscoreEmphasis(out);
  out = decodeEntities(out);
  return out.replace(/(\d+)/g, (_, n) => escaped[Number(n)]);
}

// One flag per line: true inside a fenced code block (``` or ~~~, closed only
// by a run of the same character at least as long), fence lines included.
export function fencedLines(lines) {
  const fenced = new Array(lines.length).fill(false);
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      fenced[i] = true;
      if (fence && fence[1][0] === open.char && fence[1].length >= open.length && !fence[2].trim()) open = null;
      continue;
    }
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      open = { char: fence[1][0], length: fence[1].length };
      fenced[i] = true;
    }
  }
  return fenced;
}

const ATX = /^ {0,3}(?:> ?)*(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const NOT_PARAGRAPH = /^(?: {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)| {0,3}>| {0,3}\||\s*$| {0,3}<| {0,3}#{1,6}(?:\s|$)| {4})/;

// Every heading of a file, with GitHub's slug and its 1-based line in the
// file. Frontmatter renders as a table, so its lines hold no heading.
export function documentHeadings(raw) {
  const text = normalizeEol(raw);
  const { bodyLineOffset } = extractFrontmatter(text);
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const slugger = createSlugger();
  const headings = [];
  for (let i = bodyLineOffset; i < lines.length; i++) {
    if (fenced[i]) continue;
    const atx = lines[i].match(ATX);
    if (atx) {
      const source = (atx[2] ?? '').replace(/(?:^|[ \t]+)#+$/, '');
      const shown = headingText(source);
      headings.push({ level: atx[1].length, text: shown, slug: slugger(shown), line: i + 1 });
      continue;
    }
    const underline = lines[i].match(SETEXT);
    if (!underline || i === bodyLineOffset) continue;
    let start = i;
    while (start > bodyLineOffset && !fenced[start - 1] && !NOT_PARAGRAPH.test(lines[start - 1]) && !SETEXT.test(lines[start - 1])) start--;
    if (start === i) continue;
    const shown = headingText(lines.slice(start, i).map(l => l.trim()).join(' '));
    headings.push({ level: underline[1][0] === '=' ? 1 : 2, text: shown, slug: slugger(shown), line: start + 1 });
  }
  return headings;
}

// Inline code masked line by line. A code span may run over lines only inside
// one paragraph, and a table row is parsed on its own, so an unmatched backtick
// run stops counting as code at a blank line or a row's end instead of hiding
// everything after it.
export function maskCode(lines) {
  let state = { run: null };
  return lines.map(line => {
    if (!line.trim()) { state = { run: null }; return line; }
    if (/^ {0,3}\|/.test(line)) { state = { run: null }; const masked = maskInlineCodeLine(line, state); state = { run: null }; return masked; }
    return maskInlineCodeLine(line, state);
  });
}

// Ids a file sets by hand, `<a id="x">` or `<a name="x">` (any tag), outside
// code, with the line each is on.
export function explicitAnchors(raw) {
  const text = normalizeEol(raw);
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const masked = maskCode(lines.map((l, i) => (fenced[i] ? '' : l)));
  const ids = [];
  for (let i = 0; i < masked.length; i++) {
    if (!masked[i].includes('<')) continue;
    for (const tag of masked[i].matchAll(/<[a-z][a-z0-9-]*\s[^<>]*>/gi)) {
      for (const attr of tag[0].matchAll(/\s(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
        ids.push({ id: attr[1] ?? attr[2] ?? attr[3], line: i + 1 });
      }
    }
  }
  return ids;
}

export function documentAnchors(raw) {
  const anchors = new Map();
  for (const h of documentHeadings(raw)) if (h.slug && !anchors.has(h.slug)) anchors.set(h.slug, { line: h.line, heading: h.text });
  for (const a of explicitAnchors(raw)) if (!anchors.has(a.id)) anchors.set(a.id, { line: a.line, heading: null });
  return anchors;
}

const LINE_FRAGMENT = /^L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/;

// Inline links that carry a `#fragment` into a Markdown file (or into the
// same file), with the 1-based line each sits on. Fenced code and inline code
// are left out, as `extractBodyLinks` leaves them out.
export function fragmentLinks(raw) {
  const text = normalizeEol(raw);
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const { bodyLineOffset } = extractFrontmatter(text);
  const masked = maskCode(lines.map((l, i) => (fenced[i] || i < bodyLineOffset ? '' : l)));
  const links = [];
  for (let i = 0; i < masked.length; i++) {
    if (!masked[i].includes('](')) continue;
    for (const match of masked[i].matchAll(new RegExp(INLINE_LINK_PATTERN.source, 'g'))) {
      const destination = match[2];
      const rawHref = destination.startsWith('<') && destination.endsWith('>') ? destination.slice(1, -1) : destination;
      const hash = rawHref.indexOf('#');
      if (hash === -1 || /^(?:\/|[a-z][a-z\d+.-]*:)/i.test(rawHref)) continue;
      const rawPath = rawHref.slice(0, hash).replace(/\?.*$/, '');
      let fragment = rawHref.slice(hash + 1);
      try { fragment = decodeURIComponent(fragment); } catch { /* keep it as written */ }
      if (!fragment || LINE_FRAGMENT.test(fragment)) continue;
      const unescaped = rawPath.replace(/\\([\s()[\]<>])/g, '$1');
      let href = unescaped;
      try { href = decodeURIComponent(unescaped); } catch { /* keep it as written */ }
      if (href && !/\.md$/i.test(href)) continue;
      links.push({ line: i + 1, rawHref, href, fragment: fragment.replace(/^user-content-/, '') });
    }
  }
  return links;
}

function nearestAnchor(fragment, anchors) {
  const lower = fragment.toLowerCase();
  for (const [slug, where] of anchors) if (slug.toLowerCase() === lower) return { slug, ...where };
  const asSlug = githubSlug(fragment);
  if (asSlug !== fragment && anchors.has(asSlug)) return { slug: asSlug, ...anchors.get(asSlug) };
  const [best] = suggestCandidates(fragment, [...anchors.keys()], 1);
  return best ? { slug: best, ...anchors.get(best) } : null;
}

// Warnings for every live document's links whose fragment names no heading
// or id in the target. A link whose target is missing is already an error of
// its own and is skipped here. The caller's `skip` leaves out documents that
// keep their links as a dated record, such as archived ones.
export function checkBodyLinkAnchors(docs, config, { roots = null, skip = () => false } = {}) {
  const linkRoots = roots ?? bodyLinkRoots(config.repoRoot, config.externalBodyLinkRoots);
  const anchorsByFile = new Map();
  const anchorsOf = (file) => {
    if (!anchorsByFile.has(file)) {
      let anchors = null;
      try { if (statSync(file).isFile()) anchors = documentAnchors(readFileSync(file, 'utf8')); } catch { /* unreadable: nothing to check against */ }
      anchorsByFile.set(file, anchors);
    }
    return anchorsByFile.get(file);
  };
  const warnings = [];
  for (const doc of docs) {
    if (skip(doc)) continue;
    const source = path.join(config.repoRoot, doc.path);
    let raw;
    try { raw = readFileSync(source, 'utf8'); } catch { continue; }
    if (!raw.includes('#')) continue;
    for (const link of fragmentLinks(raw)) {
      let target = source;
      if (link.href) {
        const resolved = resolveBodyLinkTargetWithin(linkRoots, link.href, path.dirname(source));
        if (!resolved.ok) continue;
        target = resolved.path;
      }
      if (target === source && !anchorsByFile.has(source)) anchorsByFile.set(source, documentAnchors(raw));
      const anchors = anchorsOf(target);
      if (!anchors || anchors.has(link.fragment)) continue;
      const targetPath = toRepoPath(target, config.repoRoot);
      const near = nearestAnchor(link.fragment, anchors);
      const flag = `body link \`${link.rawHref}\` names no heading or id \`${link.fragment}\` in ${targetPath}`;
      const hint = near ? `; nearest is \`#${near.slug}\` at ${targetPath}:${near.line}` : '';
      warnings.push({
        path: doc.path,
        line: link.line,
        level: 'warning',
        message: `${doc.path}:${link.line} ${flag}${hint}.`,
        meta: {
          kind: 'body-link-anchor',
          flag,
          line: link.line,
          href: link.rawHref,
          fragment: link.fragment,
          target: targetPath,
          ...(near ? { nearest: { anchor: near.slug, line: near.line } } : {}),
        },
      });
    }
  }
  return warnings;
}
