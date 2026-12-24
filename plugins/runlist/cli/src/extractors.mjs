import { maskInlineCodeSpans } from './markdown-code-spans.mjs';
import { walkChecklist } from './section.mjs';

export function extractFirstHeading(body) {
  return body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? null;
}

export function extractSummary(body) {
  const blockquoteLines = body
    .split('\n')
    .filter(line => line.startsWith('> '))
    .map(line => line.slice(2).trim())
    .filter(Boolean);

  const nonStatusLine = blockquoteLines.find(line => !/^Status note\b/i.test(line));
  return nonStatusLine ?? blockquoteLines[0] ?? null;
}

export function extractStatusSnapshot(body) {
  const statusNoteMatch = body.match(/^>\s+Status note(?:\s+\([^)]+\))?:\s*(.+)$/m);
  if (statusNoteMatch) return statusNoteMatch[1].trim();

  const boldStatusMatch = body.match(/^\*\*Status:\*\*\s*(.+)$/m);
  if (boldStatusMatch) return boldStatusMatch[1].trim();

  const plainStatusMatch = body.match(/^-\s+Status:\s*(.+)$/m);
  if (plainStatusMatch) return plainStatusMatch[1].trim();

  return null;
}

export function extractNextStep(body) {
  const match = body.match(/^##+\s+(?:Suggested\s+)?Next Step\s*$([\s\S]*?)(?=^##+\s|\Z)/m);
  if (!match) return null;

  const lines = match[1]
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^[-*]\s+/, ''));

  return lines[0] ?? null;
}

// An inline link: its text, then a whitespace-free destination (with Markdown
// backslash escapes) or an angle-bracket one, and an optional title. The
// anchor check (src/anchors.mjs) reads links by the same grammar.
export const INLINE_LINK_PATTERN = /(?<!!)\[([^\]\n]+)\]\(\s*(<[^>\n]+>|(?:\\.|[^\s()])+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^\n)]*\)))?\s*\)/;

export function extractBodyLinks(body) {
  // Every inline link contains `](`, and masking never creates one.
  if (!body || !body.includes('](')) return [];
  // Strip fenced code blocks, then MASK inline code rather than delete it.
  // Deleting it ate the commonest link idiom in a plan hub: [`plan.md`](plan.md)
  // has its link TEXT as a code span, so removing the span left `[](plan.md)`,
  // which the regex below rejects for having empty text. A hub with hundreds of
  // such links reported one — and since this list is what validates body links,
  // every one of them was also never checked for breakage. Masking to same-length
  // filler keeps the link matchable while still neutralizing a link that is
  // itself inside code (`[fake](x.md)` stays unmatched), and preserves offsets.
  const stripped = maskInlineCodeSpans(body.replace(/^```[\s\S]*?^```/gm, ''));
  const links = [];
  // Supported inline destinations are a whitespace-free token (with Markdown
  // backslash escapes) or an angle-bracket destination, plus an optional
  // quoted/parenthesized title. Reference links, HTML links, and nested
  // unescaped parentheses remain deliberately outside this lightweight parser.
  const regex = new RegExp(INLINE_LINK_PATTERN.source, 'g');
  let match;
  while ((match = regex.exec(stripped)) !== null) {
    const destination = match[2];
    const angle = destination.startsWith('<') && destination.endsWith('>');
    const rawHref = angle ? destination.slice(1, -1) : destination;
    // These destinations are meaningful to a renderer or another application,
    // not portable repo-local filesystem targets.
    if (/^(?:#|\/|[a-z][a-z\d+.-]*:)/i.test(rawHref)) continue;

    const rawPath = rawHref.replace(/[?#].*$/, '');
    if (!rawPath) continue;
    const unescaped = rawPath.replace(/\\([\s()[\]<>])/g, '$1');
    let href;
    try { href = decodeURIComponent(unescaped); }
    catch { href = unescaped; }
    const targetKind = /\.md$/i.test(href) ? 'document' : 'file';
    links.push({ text: match[1], rawHref, href, targetKind, angle });
  }
  return links;
}

// Boxes inside a code fence are examples, not work, so they are not counted;
// `runlist show` lists the open ones by the same rule (walkChecklist).
export function extractChecklistCounts(body) {
  const boxes = walkChecklist(body).filter(b => b.counted);
  const open = boxes.filter(b => b.open).length;
  return {
    completed: boxes.length - open,
    open,
    total: boxes.length,
  };
}
