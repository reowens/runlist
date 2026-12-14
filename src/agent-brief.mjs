import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { getGitFileCommit } from './git.mjs';
import { readsAsHandoffsOnly } from './handoffs-mode.mjs';
import { builtinHandoffTemplate } from './prompt-handoff.mjs';
import { readTemplateStore, templateFile } from './template-store.mjs';
import { shellQuote, toRepoPath } from './util.mjs';

// `runlist show --agent-brief`: the `handoff:brief` outline, with `{{section}}`
// filled by one quoted section and `{{paths}}` by the files that section cites.

const KEY = 'handoff:brief';
export const MAX_CITED_PATHS = 40;

const LINK = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const BACKTICK = /`([^`\s]+)`/g;
const BARE = /(?<![\w./@~-])((?:\.{1,2}\/)?[\w@~-][\w.@~-]*(?:\/[\w.@~-]+)*\/[\w.@~-]*\.[A-Za-z0-9]+(?::\d+(?:-\d+)?)?)/g;
const SUFFIX = /:(\d+)(?:-(\d+))?$/;

function candidates(text) {
  const found = [];
  for (const m of text.matchAll(LINK)) found.push({ at: m.index, token: m[1].replace(/#.*$/, ''), link: true });
  for (const m of text.matchAll(BACKTICK)) found.push({ at: m.index, token: m[1] });
  for (const m of text.matchAll(BARE)) found.push({ at: m.index, token: m[1] });
  return found.sort((a, b) => a.at - b.at);
}

function resolveCited(token, { repoRoot, docDir }) {
  const trimmed = token.replace(/[.,;]+$/, '');
  const suffix = trimmed.match(SUFFIX)?.[0] ?? '';
  let rel = suffix ? trimmed.slice(0, -suffix.length) : trimmed;
  if (!rel || /^[a-z][a-z0-9+.-]*:/i.test(rel) || rel.startsWith('~')) return null;
  try { rel = decodeURI(rel); } catch { /* used as written */ }
  // A leading `/` is the filesystem root when that lands in the repo, and the
  // repo root otherwise, as a site-root link reads.
  const tries = path.isAbsolute(rel) ? [rel, path.join(repoRoot, rel)] : [path.resolve(repoRoot, rel), path.resolve(docDir, rel)];
  for (const abs of tries) {
    const inside = toRepoPath(abs, repoRoot);
    if (!inside || inside.startsWith('../') || inside === '..' || path.isAbsolute(inside)) continue;
    try { if (existsSync(abs) && statSync(abs).isFile()) return `${inside}${suffix}`; } catch { /* unreadable: not cited */ }
  }
  return null;
}

/**
 * The files a section cites that exist on disk, as repo-relative paths:
 * Markdown link targets, backticked tokens, and bare tokens with a `/` and an
 * extension. Each resolves from the repo root first and the document's folder
 * second. One entry per file, at the place it is first cited, carrying its
 * `:line` and `:a-b` suffixes in first-seen order (`a.mjs:1-2, :9`); a file
 * cited only bare stays bare. The document itself is left out, and at most
 * `limit` files are listed.
 */
export function citedPaths(rows, { repoRoot, docPath, limit = MAX_CITED_PATHS }) {
  const docDir = path.dirname(path.resolve(repoRoot, docPath));
  const own = toRepoPath(path.resolve(repoRoot, docPath), repoRoot);
  const files = new Map();
  for (const row of rows) {
    for (const { token } of candidates(row.text)) {
      const cited = resolveCited(token, { repoRoot, docDir });
      if (!cited) continue;
      const suffix = cited.match(SUFFIX)?.[0] ?? '';
      const file = suffix ? cited.slice(0, -suffix.length) : cited;
      if (file === own) continue;
      if (!files.has(file)) {
        if (files.size >= limit) continue;
        files.set(file, new Set());
      }
      if (suffix) files.get(file).add(suffix);
    }
  }
  return [...files].map(([file, suffixes]) => `${file}${[...suffixes].join(', ')}`);
}

function stampLine({ rel, span, heading, git }) {
  const where = `Quoted from ${rel} lines ${span} (${heading})`;
  if (!git.repository) return `${where}. Not in a Git repository, so no commit is named.`;
  if (!git.tracked) return `${where}. The file is not tracked by Git, so no commit is named.`;
  if (!git.commit) return `${where}. The file has no commit yet.`;
  return `${where}, last committed in ${git.commit}.${git.dirty ? ' The file has uncommitted changes since that commit.' : ''}`;
}

function fill(source, values) {
  return source.replace(/\{\{(paths|section)\}\}/g, (_, key) => values[key]);
}

/** The outline as configured: a saved override, else the built-in one. */
export function briefOutline(config) {
  const override = config ? readTemplateStore(config).data.templates[KEY]?.source : null;
  return {
    origin: override ? templateFile : 'Built-in',
    source: override ?? builtinHandoffTemplate(KEY, { planning: !readsAsHandoffsOnly(config) }),
    planning: !readsAsHandoffsOnly(config),
  };
}

/** The bare outline, for a task that comes from no document section. */
export function bareBrief(config) {
  const { origin, source, planning } = briefOutline(config);
  const none = planning
    ? '<!-- No plan section quoted: say where the task comes from. -->'
    : '<!-- No section quoted: say where the task comes from. -->';
  return {
    operation: 'agent-brief', origin, path: null, heading: null, lines: { from: null, to: null }, commit: null, paths: null,
    brief: fill(source, { paths: none, section: none }),
  };
}

/**
 * The outline with one section quoted. `read` is a found `readSection` result
 * for `rel`; the quote is its rows as `show --section` prints them, under a
 * stamp naming the path, lines, heading and last commit.
 */
export function sectionBrief(config, rel, query, read) {
  const { origin, source } = briefOutline(config);
  const h = read.heading;
  const heading = `${'#'.repeat(h.level)} ${h.heading}`;
  const span = read.from === h.line && !read.next ? `${h.line} to ${h.end}` : `${read.from} to ${read.to} of ${h.line} to ${h.end}`;
  const git = getGitFileCommit(rel, config.repoRoot);
  const width = String(read.to).length;
  const quote = [stampLine({ rel, span, heading, git }), ...read.rows.map(row => `${String(row.line).padStart(width)}\t${row.text}`)];
  if (read.next) quote.push(`(cut at line ${read.to}; the section runs to ${h.end}. Next: runlist show ${shellQuote(rel)} --section ${shellQuote(query)} --from ${read.next})`);
  const paths = citedPaths(read.rows, { repoRoot: config.repoRoot, docPath: rel });
  const pathText = paths.length
    ? ['<!-- Cited by the section: confirm each, then add the lines that matter and why. -->', ...paths.map(p => `- \`${p}\``)].join('\n')
    : '<!-- The section cites no file on disk. -->';
  return {
    operation: 'agent-brief', origin, path: rel, heading: h.heading, lines: { from: read.from, to: read.to }, commit: git.commit, paths,
    brief: fill(source, { paths: pathText, section: quote.join('\n') }),
  };
}
