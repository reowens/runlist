import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { extractFrontmatter } from './frontmatter.mjs';
import { maskInlineCodeLine } from './markdown-code-spans.mjs';

function slash(value) { return value.split(path.sep).join('/'); }

function canonicalExisting(filePath, memo = null) {
  const key = memo ? path.resolve(filePath) : null;
  if (memo) {
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
  }
  const identity = resolveCanonical(filePath);
  if (memo) memo.set(key, identity);
  return identity;
}

function resolveCanonical(filePath) {
  try { return realpathSync(filePath); }
  catch {
    const suffix = [];
    let cursor = path.resolve(filePath);
    while (true) {
      try { return path.join(realpathSync(cursor), ...suffix); }
      catch {
        const parent = path.dirname(cursor);
        if (parent === cursor) return path.resolve(filePath);
        suffix.unshift(path.basename(cursor));
        cursor = parent;
      }
    }
  }
}

export class AmbiguousReferenceError extends Error {
  constructor(token, sourcePath, local, repository) {
    super(`Ambiguous reference '${token}' in ${sourcePath}: document-relative resolves to ${local}, repository-relative resolves to ${repository}. Use an explicit unambiguous path.`);
    this.name = 'AmbiguousReferenceError';
    this.code = 'RUNLIST_AMBIGUOUS_REFERENCE';
  }
}

export function configuredReferenceFields(config) {
  return [...new Set([
    ...(config.referenceFields?.bidirectional ?? []),
    ...(config.referenceFields?.unidirectional ?? []),
    config.dependencyField ?? 'depends_on',
  ])];
}

// Marks a case fold shared by two corpus documents. On a case-sensitive
// filesystem those are genuinely two files, and nothing may collapse them.
const AMBIGUOUS_FOLD = Symbol('ambiguous case fold');

// The set carries four indexes beside the identities themselves:
//   canonical — memoized path resolution. Resolving one reference costs two
//     `canonicalExisting` calls, and the repository-relative spelling usually
//     does NOT exist, which sends it up the tree doing a realpath per ancestor.
//     Over a corpus-wide sweep that is tens of thousands of syscalls across a
//     few hundred distinct paths, and it dominated the reference rewrite. The
//     memo lives here so it is scoped to one sweep and cannot outlive a
//     mutation — `runlist bulk` builds a fresh set per move. Within a sweep it is
//     also more consistent than re-resolving per token, which could observe the
//     filesystem changing midway.
//   paths     — identity to the spelling the corpus used.
//   names     — identity to every basename it answers to (symlink aliases).
//   folded    — case fold to identity, for filesystems that fold case.
export function createReferenceIdentitySet(filePaths) {
  const identities = new Set();
  identities.paths = new Map();
  identities.canonical = new Map();
  identities.names = new Map();
  identities.folded = new Map();
  identities.symlinked = false;
  for (const filePath of filePaths) registerIdentity(identities, filePath);
  return identities;
}

export function registerIdentity(identities, filePath) {
  const resolved = path.resolve(filePath);
  const identity = canonicalExisting(filePath, identities.canonical);
  // A corpus path whose realpath differs is a symlink, so one document can be
  // reachable under more than one name. `names` records every one of them —
  // and `symlinked` warns the candidate prefilter that names are not a
  // reliable signal in this repo at all.
  if (identity !== resolved) identities.symlinked = true;
  identities.add(identity);
  identities.paths.set(identity, resolved);
  let names = identities.names.get(identity);
  if (!names) identities.names.set(identity, names = new Set());
  names.add(path.basename(resolved).toLowerCase());
  const key = identity.toLowerCase();
  const seen = identities.folded.get(key);
  identities.folded.set(key, seen === undefined || seen === identity ? identity : AMBIGUOUS_FOLD);
  return identity;
}

// Can this document possibly hold a reference to `oldIdentity`? Every token the
// rewriter will touch has to survive `/\.md$/i` and then resolve to the moved
// file, so the document must spell one of that file's names somewhere. Checking
// that first skips the fence-aware walk for the ~99% of a corpus that never
// mentions the file — the measured difference on a 2,000-doc repo is 950ms of
// rewriting versus 120ms.
//
// The comparison mirrors the resolver: case-folded (a case-insensitive
// filesystem resolves `FOO.MD` to `foo.md`, and folding can only over-include),
// and with the same backslash escapes unwound, so `my\ plan.md` still matches
// `my plan.md`. Encoded gate paths bypass this prefilter and reach their
// typed path decoder before identity resolution.
//
// The boundary: a symlink whose name differs from its target's. Aliases inside
// the corpus are covered by `names`; a symlink that is NOT itself a collected
// doc is not, so any repo that symlinks docs at all fails open to the full walk.
function mayReferenceIdentity(content, oldIdentity, oldPath, identities) {
  if (!identities?.names || identities.symlinked) return true;
  const names = identities.names.get(oldIdentity);
  // Encoded gate paths need full identity resolution, including UTF-8 names.
  if (content.includes('%')) return true;
  const haystack = (content.includes('\\') ? content.replace(/\\([\s()[\]<>])/g, '$1') : content).toLowerCase();
  if (haystack.includes(path.basename(oldPath).toLowerCase())) return true;
  if (names) for (const name of names) if (haystack.includes(name)) return true;
  return false;
}

// Both interpretations are evaluated. A local document wins only when the
// repo-relative spelling is absent or names the same identity; disagreement is
// rejected rather than guessed.
export function resolveReferenceIdentity(token, documentPath, repoRoot, identities) {
  if (!token || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(token)) return null;
  const clean = token.replace(/[?#].*$/, '').replace(/\\([\s()[\]<>])/g, '$1');
  const memo = identities?.canonical ?? null;
  const local = matchIdentity(canonicalExisting(path.resolve(path.dirname(documentPath), clean), memo), identities);
  const repository = matchIdentity(canonicalExisting(path.resolve(repoRoot, clean.replace(/^\/+/, '')), memo), identities);
  if (local && repository && local !== repository) {
    throw new AmbiguousReferenceError(token, documentPath, local, repository);
  }
  return local ?? repository ?? null;
}

// `realpath` resolves symlinks but NOT case: on a case-insensitive filesystem
// `realpath("CASING.MD")` hands back the caller's spelling, so an exact compare
// misses a link that names a real document. Validation disagreed — it resolves
// with `existsSync`, which does not care about case — so `runlist check` called
// such a link fine, a move silently left it pointing at the old path, and only
// THEN did check call it broken.
//
// The tie-break is the inode, not a guess about the filesystem: same device and
// inode means the two spellings are one file, which is only ever true where the
// filesystem itself folds case. On a case-sensitive filesystem `Foo.md` and
// `foo.md` are separate inodes and stay separate here, and two corpus documents
// that differ only by case poison their shared fold so neither is guessed at.
function matchIdentity(candidate, identities) {
  if (identities.has(candidate)) return candidate;
  const folded = identities.folded?.get(candidate.toLowerCase());
  if (folded === undefined || folded === AMBIGUOUS_FOLD) return null;
  return sameFileOnDisk(candidate, folded) ? folded : null;
}

function sameFileOnDisk(left, right) {
  try {
    const a = statSync(left);
    const b = statSync(right);
    return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
  } catch { return false; }
}

function rewriteToken(token, sourcePath, outputPath, repoRoot, identities, oldIdentity, newPath, rebaseAll, format = 'plain') {
  const target = resolveReferenceIdentity(token, sourcePath, repoRoot, identities);
  if (!target || (!rebaseAll && target !== oldIdentity)) return token;
  const destination = target === oldIdentity ? path.resolve(newPath) : (identities.paths?.get(target) ?? target);
  const relative = slash(path.relative(path.dirname(outputPath), destination)) || path.basename(destination);
  return format === 'escaped' ? relative.replace(/([\s()[\]<>])/g, '\\$1') : relative;
}

function rewritePathTokens(value, args) {
  let quote = null;
  let commentAt = -1;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote) {
      if (char === quote && value[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && index > 0 && /\s/.test(value[index - 1])) { commentAt = index - 1; break; }
  }
  const editable = commentAt === -1 ? value : value.slice(0, commentAt);
  const comment = commentAt === -1 ? '' : value.slice(commentAt);
  const quoted = editable.replace(/(["'])((?:\\.|(?!\1).)*)\1/g, (match, delimiter, token) => {
    if (!/^.+\.md(?:[?#].*)?$/i.test(token)) return match;
    const suffixAt = token.search(/[?#]/);
    const bare = suffixAt === -1 ? token : token.slice(0, suffixAt);
    const suffix = suffixAt === -1 ? '' : token.slice(suffixAt);
    const rewritten = rewriteToken(bare, ...args);
    return rewritten === bare ? match : `${delimiter}${rewritten}${suffix}${delimiter}`;
  });
  const rewritten = quoted.replace(/[^\s"'<>:[\],()#?]+\.md(?=$|[\s"'<>:[\],()#?])/g, token => rewriteToken(token, ...args));
  return rewritten + comment;
}

function rewriteGateValue(value, args) {
  const match = /^(\s*(?:-\s*)?)(["']?)(.*)$/.exec(value);
  const [, prefix, quote, rest] = match;
  const end = quote ? rest.lastIndexOf(quote) : -1;
  if (quote && end < 0) return value;
  const raw = quote ? rest.slice(0,end) : rest.trimEnd();
  const tail = quote ? rest.slice(end+1) : rest.slice(raw.length);
  const typed = /^(plan|decision):\s*(.+)$/.exec(raw);
  if (!typed && !/^[^:]+\.md(?:[?#].*)?$/.test(raw)) return value;
  const ref = typed ? typed[2] : raw;
  const split = ref.search(/[?#]/);
  const file = split < 0 ? ref : ref.slice(0,split);
  const suffix = split < 0 ? '' : ref.slice(split);
  let decoded;
  try { decoded = decodeURIComponent(file); } catch { return value; }
  const rewritten = rewriteToken(decoded, ...args);
  if (rewritten === decoded) return value;
  const next = file.includes('%') ? encodeURI(rewritten) : rewritten;
  const lead = typed ? raw.slice(0,raw.length-ref.length) : '';
  return prefix + quote + lead + next + suffix + quote + tail;
}

function rewriteFrontmatter(frontmatter, fields, args, dependencyField) {
  const allowed = new Set(fields);
  const lines = frontmatter.split('\n');
  let active = false;
  let gate = false;
  return lines.map(line => {
    const key = /^([A-Za-z_][\w-]*):(?:\s*(.*))?$/.exec(line);
    if (key) {
      active = allowed.has(key[1]);
      gate = active && (key[1] === (dependencyField));
      if (!active) return line;
      const colon = line.indexOf(':');
      return line.slice(0, colon + 1) + (gate ? rewriteGateValue(line.slice(colon + 1), args) : rewritePathTokens(line.slice(colon + 1), args));
    }
    if (/^[^\s#][^:]*:/.test(line)) active = false;
    if (!active || /^\s*#/.test(line)) return line;
    return gate ? rewriteGateValue(line, args) : rewritePathTokens(line, args);
  }).join('\n');
}

function destinationParts(raw) {
  const angle = raw.startsWith('<') && raw.endsWith('>');
  const inner = angle ? raw.slice(1, -1) : raw;
  const suffixAt = inner.search(/[?#]/);
  return {
    angle,
    path: suffixAt === -1 ? inner : inner.slice(0, suffixAt),
    suffix: suffixAt === -1 ? '' : inner.slice(suffixAt),
  };
}

function rewriteDestination(raw, args) {
  const parsed = destinationParts(raw);
  if (!/\.md$/i.test(parsed.path.replace(/\\./g, 'x'))) {
    if (!args[6]) return raw;
    // The moving document carries relative image/directory evidence too.
    // Do not interpret URLs or missing paths as repository documents.
    const clean = parsed.path.replace(/\\([\s()[\]<>])/g, '$1');
    if (!clean || /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i.test(clean)) return raw;
    const [sourcePath, outputPath, repoRoot] = args;
    const target = path.resolve(path.dirname(sourcePath), clean);
    const relativeToRepo = path.relative(repoRoot, target);
    if (relativeToRepo.startsWith('..' + path.sep) || path.isAbsolute(relativeToRepo)) return raw;
    try { statSync(target); } catch { return raw; }
    const next = slash(path.relative(path.dirname(outputPath), target));
    const rendered = (parsed.angle ? next : next.replace(/([\s()[\]<>])/g, '\\$1')) + parsed.suffix;
    return parsed.angle ? `<${rendered}>` : rendered;
  }
  const next = rewriteToken(parsed.path, ...args, parsed.angle ? 'plain' : 'escaped');
  if (next === parsed.path) return raw;
  const rendered = `${next}${parsed.suffix}`;
  return parsed.angle ? `<${rendered}>` : rendered;
}

function rewriteMarkdownLine(line, masked, args) {
  const edits = [];
  const inline = /(\[[^\]]*\]\(\s*)(<[^>\n]+>|(?:\\.|[^\s()])+)(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?(\s*\))/g;
  let match;
  while ((match = inline.exec(masked)) !== null) {
    let escapes = 0;
    for (let index = match.index - 1; index >= 0 && line[index] === '\\'; index--) escapes++;
    if (escapes % 2 === 1) continue;
    const start = match.index + match[1].length;
    const destination = line.slice(start, start + match[2].length);
    const rewritten = rewriteDestination(destination, args);
    if (rewritten !== destination) edits.push({ start, end: start + destination.length, value: rewritten });
  }

  // Reference definitions preserve labels, spacing, destinations, and titles.
  const definition = /^(\s{0,3}\[[^\]]+\]:\s*)(<[^>\n]+>|(?:\\.|[^\s])+)(.*)$/.exec(masked);
  if (definition) {
    const start = definition[1].length;
    const destination = line.slice(start, start + definition[2].length);
    const rewritten = rewriteDestination(destination, args);
    if (rewritten !== destination) edits.push({ start, end: start + destination.length, value: rewritten });
  }

  return edits.sort((left, right) => right.start - left.start)
    .reduce((next, edit) => next.slice(0, edit.start) + edit.value + next.slice(edit.end), line);
}

const INLINE_OPENER = /^<(?:(?:a|abbr|b|bdi|bdo|br|cite|data|del|dfn|em|i|img|input|ins|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|time|u|var|wbr)(?=[\s>/])|https?:|mailto:)/i;

// Which lines of a Markdown body are prose a link can sit in: not fenced
// code, an HTML block or indented code. A list item's content column is the
// left edge its nested lines are measured from, so `     - item` under
// `   - item` is a nested item, not indented code.
export function markdownProseLines(body) {
  const lines = body.split('\n');
  let fence = null;
  let indentedCode = false;
  let htmlBlock = null;
  const lists = { quote: '', columns: [] };
  const containerContext = line => {
    let rest = line;
    let quotePrefix = '';
    while (true) {
      const quote = /^( {0,3}>[ \t]?)/.exec(rest);
      if (!quote) break;
      quotePrefix += quote[1];
      rest = rest.slice(quote[1].length);
    }
    if (quotePrefix !== lists.quote) { lists.quote = quotePrefix; lists.columns = []; }
    const indent = /^ */.exec(rest)[0].length;
    if (rest.trim() !== '') while (lists.columns.length && indent < lists.columns.at(-1)) lists.columns.pop();
    const base = Math.min(lists.columns.at(-1) ?? 0, indent);
    const outer = `${quotePrefix}${rest.slice(0, base)}`;
    rest = rest.slice(base);
    const list = /^( {0,3}(?:[-+*]|\d+[.)]))([ \t]+)/.exec(rest);
    if (list) {
      const padding = !list[2].includes('\t') && list[2].length <= 4 ? list[2] : list[2][0];
      const listPrefix = `${list[1]}${padding}`;
      lists.columns.push(base + listPrefix.length);
      rest = rest.slice(listPrefix.length);
      return { content: rest, prefixes: [`${outer}${listPrefix}`, `${outer}${' '.repeat(listPrefix.length)}`] };
    }
    return { content: rest, prefixes: outer ? [outer] : [''] };
  };
  return lines.map(line => {
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`);
      const compatible = fence.prefixes.find(prefix => line.startsWith(prefix));
      if (compatible !== undefined && close.test(line.slice(compatible.length))) fence = null;
      return false;
    }
    if (htmlBlock) {
      if (htmlBlock === 'comment' && line.includes('-->')) htmlBlock = null;
      else if (htmlBlock !== 'generic' && new RegExp(`</${htmlBlock}\\s*>`, 'i').test(line)) htmlBlock = null;
      else if (htmlBlock === 'generic' && line.trim() === '') htmlBlock = null;
      return false;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) htmlBlock = 'comment';
      return false;
    }
    const rawTag = /^<(pre|code|script|style)(?:\s|>|$)/i.exec(trimmed)?.[1]?.toLowerCase();
    if (rawTag) {
      if (!new RegExp(`</${rawTag}\\s*>`, 'i').test(trimmed)) htmlBlock = rawTag;
      return false;
    }
    if (/^<\/?(?:address|article|aside|base|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|>|\/)/i.test(trimmed)) {
      htmlBlock = 'generic';
      return false;
    }
    // A paragraph may open with an inline tag or an autolink (`<a id="x"></a>`
    // before a link, most often). Other tags could be a custom element whose
    // content is not Markdown, so those lines stay as written.
    if (trimmed.startsWith('<') && !INLINE_OPENER.test(trimmed)) return false;
    const container = containerContext(line);
    if (indentedCode) {
      if (container.content === '' || /^(?: {4}|\t)/.test(container.content)) return false;
      indentedCode = false;
    } else if (/^(?: {4}|\t)/.test(container.content)) {
      indentedCode = true;
      return false;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(container.content);
    if (opener) {
      fence = { char: opener[1][0], length: opener[1].length, prefixes: container.prefixes };
      return false;
    }
    return true;
  });
}

function rewriteMarkdown(body, args) {
  const lines = body.split('\n');
  const prose = markdownProseLines(body);
  const inlineState = { run: null };
  return lines.map((line, i) => (prose[i] ? rewriteMarkdownLine(line, maskInlineCodeLine(line, inlineState), args) : line)).join('\n');
}

export function rewriteDocumentReferences(content, {
  sourcePath,
  outputPath = sourcePath,
  repoRoot,
  identities,
  oldPath,
  newPath,
  referenceFields = [],
  dependencyField = 'depends_on',
  rebaseAll = false,
  // A record (src/record-dirs.mjs) is plain Markdown with no frontmatter, and
  // its links are repointed all the same.
  withoutFrontmatter = false,
}) {
  const { frontmatter, body } = extractFrontmatter(content);
  if (!frontmatter && !withoutFrontmatter) return content;
  const oldIdentity = canonicalExisting(oldPath, identities?.canonical ?? null);
  // `rebaseAll` rewrites every reference the document holds because the
  // document itself moved, so no single name can gate it.
  if (!rebaseAll && !mayReferenceIdentity(content, oldIdentity, oldPath, identities)) return content;
  const args = [sourcePath, outputPath, repoRoot, identities, oldIdentity, newPath, rebaseAll];
  if (!frontmatter) {
    const nextBody = rewriteMarkdown(body, args);
    return nextBody === body ? content : nextBody;
  }
  const nextFrontmatter = rewriteFrontmatter(frontmatter, referenceFields, args, dependencyField);
  const nextBody = rewriteMarkdown(body, args);
  return nextFrontmatter === frontmatter && nextBody === body ? content : `---\n${nextFrontmatter}\n---\n${nextBody}`;
}

export function planReferenceMove({ documents, oldPath, newPath, repoRoot, referenceFields = [], dependencyField = 'depends_on' }) {
  const identities = createReferenceIdentitySet(documents.map(document => document.path));
  // Register rather than bare-add: the case fold and name index have to know
  // about the moved document too, or a differently-cased link to it misses.
  const oldIdentity = registerIdentity(identities, oldPath);
  const source = documents.find(document => path.resolve(document.path) === path.resolve(oldPath));
  if (!source) throw new Error(`Reference move plan is missing source content: ${oldPath}`);
  const movedContent = rewriteDocumentReferences(source.content, {
    sourcePath: oldPath, outputPath: newPath, repoRoot, identities, oldPath, newPath, referenceFields, dependencyField, rebaseAll: true,
  });
  const updates = [];
  for (const document of documents) {
    if (path.resolve(document.path) === path.resolve(oldPath)) continue;
    const content = rewriteDocumentReferences(document.content, {
      sourcePath: document.path, repoRoot, identities, oldPath, newPath, referenceFields, dependencyField,
    });
    if (content !== document.content) updates.push({ path: document.path, expectedContent: document.content, content });
  }
  return { movedContent, updates, identities };
}
