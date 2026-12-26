import { normalizeEol } from './frontmatter.mjs';
import { boxesIn, cutBoxText, isLiveDoc, liveBoxes } from './blockers.mjs';
import { BLOCKED_RE } from './validate.mjs';
import { resolveDocArg } from './index.mjs';
import { insideGitRepo, lastCommitBefore, markdownAtCommit } from './git.mjs';
import { die, escapeRegex, toRepoPath } from './util.mjs';
import { bold, dim } from './color.mjs';

// What may stand before a box's own words, each taken off in any order.
const LEADS = [
  /^[\s*_]+/,
  /^<\/?a\b[^>]*>/i,
  /^\[[\p{L}\p{N}._-]*\d[\p{L}\p{N}._-]*(?:, ?[\p{L}\p{N}._-]*\d[\p{L}\p{N}._-]*)*\](?!\()/u,
  /^(?:Partway|Pinned) \d{4}-\d{2}-\d{2}:/i,
  /^(?=[^\s:]*\d)[\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+)*:(?=[\s*_]|$)/u,
];
const HEDGES = 'suspected|possible|probable|likely|potential|known';
const START_LENGTH = 60;

// `blocked: <kind>: <reason>` ends at its first sentence, or where BLOCKED_RE does.
function blockedLead(text) {
  const m = text.match(BLOCKED_RE);
  if (m?.index !== 0) return 0;
  const stop = m[0].search(/\.(?=\s|\*\*)/);
  return stop < 0 ? m[0].length : stop + 1;
}

function wordForms(word) {
  const singular = [word];
  if (/[^aeiou]ies$/.test(word)) singular.push(`${word.slice(0, -3)}y`);
  if (/(?:s|x|z|ch|sh)es$/.test(word)) singular.push(word.slice(0, -2));
  if (/[^s]s$/.test(word)) singular.push(word.slice(0, -1));
  const plural = singular.map(w => (/[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : /(?:s|x|z|ch|sh)$/.test(w) ? `${w}es` : `${w}s`));
  return [...new Set([...singular, ...plural])];
}

// The label a word asks for: the project's own group (`boxLabels`) when the
// word is in one, otherwise the word by itself.
export function resolveLabel(asked, config) {
  const word = asked.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!word) die('`--label` needs a word: `runlist boxes --label bug`.');
  const forms = new Set(wordForms(word));
  for (const [label, listed] of Object.entries(config.boxLabels ?? {})) {
    if (!Array.isArray(listed)) continue;
    const words = [...new Set([label, ...listed.filter(w => typeof w === 'string' && w.trim())].map(w => w.trim().toLowerCase()))];
    if (words.some(w => forms.has(w))) return { label, words };
  }
  return { label: word, words: [word] };
}

/**
 * A reader of box texts: `read(text)` returns null for a box that does not
 * start with the label, and otherwise the start of what it says, without the
 * label, markup or letter case, which is how `--since` knows a box again.
 * With no words every box is read.
 */
export function boxReader(words) {
  const forms = words ? [...new Set(words.flatMap(wordForms))] : null;
  const label = forms && new RegExp(
    `^(?:(?:${HEDGES})[\\s*_]+)?(?:${forms.map(w => escapeRegex(w).replaceAll(' ', '\\s+')).join('|')})(?![\\p{L}\\p{N}]|[-_'’]\\p{L})`, 'iu');
  const read = text => {
    let rest = text;
    for (;;) {
      const named = label && rest.match(label);
      // A short note before the colon, such as a date, is not what the box says.
      if (named) return startOf(rest.slice(named[0].length).replace(/^[\s*_]*(?:[,(][^:.`]{0,60})?:/, ''));
      const length = LEADS.reduce((found, lead) => found || (rest.match(lead)?.[0].length ?? 0), 0) || blockedLead(rest);
      if (!length) return label ? null : startOf(rest);
      rest = rest.slice(length);
    }
  };
  return { forms, read };
}

function startOf(text) {
  return text.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, START_LENGTH);
}

function parseSince(value) {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const day = m && new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (!day || day.getMonth() !== Number(m[2]) - 1 || day.getDate() !== Number(m[3])) {
    die(`\`--since\` needs a date as YYYY-MM-DD, not \`${value}\`.`);
  }
  return day;
}

// The boxes, under any mark, that every tracked Markdown file held at the last
// commit before `since`: how many had each start, and each file's open ones.
function boxesBefore(since, reader, config) {
  const day = parseSince(since);
  if (!insideGitRepo(config.repoRoot)) die(`\`--since\` reads Git history, and ${config.repoRoot} is not in a Git repository.`);
  const commit = lastCommitBefore(day, config.repoRoot);
  if (!commit) die(`This branch has no commit before ${since}, so \`--since\` has nothing to compare with.`);
  // Git folds the case of ASCII only here, so any other label is looked for by its box.
  const plain = reader.forms?.every(form => /^[\x21-\x7e]+$/.test(form));
  const files = markdownAtCommit(commit, plain ? reader.forms : ['^[[:space:]]*([-*+]|[0-9]+[.)])[[:space:]]+[[][^]][]]'], config.repoRoot, { fixed: plain });
  const counts = new Map();
  const openByPath = new Map();
  for (const file of files) {
    const open = new Set();
    for (const box of boxesIn(normalizeEol(file.raw))) {
      const start = reader.read(box.text);
      if (start === null) continue;
      counts.set(start, (counts.get(start) ?? 0) + 1);
      if (box.open) open.add(start);
    }
    if (open.size) openByPath.set(file.path, open);
  }
  return { commit, counts, openByPath };
}

const sum = (list, value) => list.reduce((n, item) => n + value(item), 0);

/**
 * Open boxes in live documents, by document, the one with the most first.
 * `docs` are the documents to list and `everyDoc` the whole project, which
 * `since` needs to know a box that only moved.
 */
export function collectBoxes(config, { docs, everyDoc = docs, words = null, since = null }) {
  const reader = boxReader(words);
  const before = since ? boxesBefore(since, reader, config) : null;
  const wanted = new Set(docs.map(doc => doc.path));
  const mayHold = reader.forms
    ? (find => raw => find.test(raw))(new RegExp(reader.forms.map(w => escapeRegex(w).replaceAll(' ', '\\s+')).join('|'), 'iu'))
    : raw => raw.includes('[');
  const groups = new Map();
  const startsNow = new Set();
  const again = new Map();
  for (const { doc, box } of liveBoxes(before ? everyDoc : docs, config, mayHold)) {
    if (!before && !box.open) continue;
    const start = reader.read(box.text);
    if (start === null) continue;
    startsNow.add(start);
    if (!box.open || !wanted.has(doc.path)) continue;
    if (before?.counts.has(start)) { again.set(start, (again.get(start) ?? 0) + 1); continue; }
    if (!groups.has(doc.path)) groups.set(doc.path, { path: doc.path, count: 0, boxes: [] });
    const group = groups.get(doc.path);
    group.count += 1;
    group.boxes.push({ line: box.line, mark: box.mark, state: box.state, text: box.text });
  }
  const documents = [...groups.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  const marked = state => sum(documents, group => group.boxes.filter(box => box.state === state).length);
  const result = { count: sum(documents, group => group.count), documentCount: documents.length, blocked: marked('blocked'), partway: marked('started') };
  if (before) {
    const gone = file => [...before.openByPath.get(file) ?? []].filter(start => !startsNow.has(start)).length;
    result.since = {
      date: since,
      commit: before.commit,
      maybeReworded: sum(documents, group => Math.min(group.count, gone(group.path))),
      sameStart: sum([...again], ([start, now]) => Math.max(0, now - before.counts.get(start))),
    };
  }
  return { ...result, documents };
}

function parseArgs(args) {
  const opts = { label: null, since: null, statuses: null, count: args.includes('--count'), json: args.includes('--json'), files: [] };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--label') opts.label = args[++i];
    else if (args[i] === '--since') opts.since = args[++i];
    else if (args[i] === '--status') opts.statuses = args[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (!args[i].startsWith('-')) opts.files.push(args[i]);
  }
  return opts;
}

function namedDocs(files, everyDoc, config) {
  return new Set(files.map(file => {
    const rel = toRepoPath(resolveDocArg(file, config), config.repoRoot);
    const doc = everyDoc.find(d => d.path === rel);
    if (!doc) die(`${rel} is not one of this project's documents.`);
    if (!isLiveDoc(doc, config)) die(`${rel} is closed (${doc.status ?? 'archived'}), and \`runlist boxes\` reads live documents only.`);
    return rel;
  }));
}

export function runBoxes(args, config, { everyDoc, docs }) {
  const opts = parseArgs(args);
  const asked = opts.label === null ? null : resolveLabel(opts.label, config);
  if (opts.files.length) {
    const named = namedDocs(opts.files, everyDoc, config);
    docs = docs.filter(doc => named.has(doc.path));
  }
  if (opts.statuses) docs = docs.filter(doc => opts.statuses.includes(doc.status));
  const { documents, ...totals } = collectBoxes(config, { docs, everyDoc, words: asked?.words, since: opts.since });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ label: asked?.label ?? null, words: asked?.words ?? null, ...totals, ...(opts.count ? {} : { documents }) }, null, 2)}\n`);
    return;
  }
  const { count, documentCount, blocked, partway, since } = totals;
  const what = `${asked ? ` labeled ${asked.label}` : ''}${since ? ` added since ${since.date}` : ''}`;
  const out = [count
    ? bold(`${count} open box${count === 1 ? '' : 'es'}${what} in ${documentCount} document${documentCount === 1 ? '' : 's'}: ${blocked} blocked, ${partway} partway`)
    : `No open boxes${what} in live documents.`];
  if (since?.maybeReworded) out.push(`  ${since.maybeReworded} of them may be an older box reworded: that many open then in the same documents are gone.`);
  if (since?.sameStart) out.push(`  ${since.sameStart} more not listed: the same start as an older box, but more of them now than then.`);
  if (!opts.count) {
    for (const group of documents) {
      out.push(`  ${group.path}  ${dim(`${group.count} box${group.count === 1 ? '' : 'es'}`)}`);
      for (const box of group.boxes) out.push(`    [${box.mark}] ${group.path}:${box.line}  ${cutBoxText(box.text)}`);
    }
  }
  process.stdout.write(`${out.join('\n')}\n`);
}
