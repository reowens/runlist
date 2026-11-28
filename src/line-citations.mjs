import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mutateFile } from './atomic-mutation.mjs';
import { matchesAnyGlob } from './code-refs.mjs';
import { commitRename } from './durable-rename.mjs';
import { readEnv, stateDir } from './naming.mjs';
import { isArchivedPath, toRepoPath } from './util.mjs';

// Line citations between documents: `plan.md:120`, `plan.md:12-18`,
// `plan.md:12,40`, `plan.md#L12-L18`, and a bare `:40` after one of them on
// the same line. A citation is read against the target as it was when the
// citing line was last changed (git blame), and the cited text is looked for
// in the target now:
//
//   - through git's diff of the target from then to now, which places a line
//     that was not itself changed exactly, blank lines included;
//   - for a line the diff changed, by its exact text, once in the target or
//     once in a file a later commit to the target also changed, a file the
//     target's `Moved to` lines link, or an uncommitted file while the target
//     is uncommitted too.
//
// `--fix-citations` rewrites only numbers placed in the target itself, and
// only on a line where every citation that drifted can be placed: rewriting
// one of two would make the line new to blame and hide the other.
//
// The blame commit is the last edit to any part of the citing line, so an
// unrelated edit made after the target drifted moves the baseline with it.

const PATH = String.raw`((?:[\w@+.-]+/)*[\w@+.-]+\.md)`;
const LIST = String.raw`(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)`;
const CITATION = new RegExp(String.raw`(?<![\w@+./-])${PATH}(?::${LIST}|#L(\d+)(?:-(L?)(\d+))?)(?!\w)`, 'g');
const CONTINUATION = new RegExp(String.raw`\`:${LIST}\``, 'g');
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const UNCOMMITTED = /^0+$/;
const CACHE_FILE = 'line-citations';
const CACHE_SCHEMA = 2;
const DATED = /(?:^|\D)\d{4}-\d{2}-\d{2}(?:\D|$)/;

export const CITATION_DEFAULTS = { skip: [], skipArchived: true, skipDated: true };

/** The citation settings in effect, or null when the check is off. */
export function citationSettings(config) {
  const value = config.citations;
  if (value === false) return null;
  const given = value && typeof value === 'object' ? value : {};
  return {
    skip: Array.isArray(given.skip) ? given.skip.filter(p => typeof p === 'string') : CITATION_DEFAULTS.skip,
    skipArchived: given.skipArchived ?? CITATION_DEFAULTS.skipArchived,
    skipDated: given.skipDated ?? CITATION_DEFAULTS.skipDated,
  };
}

/** Whether a citing file's citations are left alone: neither read nor rewritten. */
export function citingFileSkipped(repoPath, settings, config) {
  if (settings.skipArchived && isArchivedPath(repoPath, config)) return true;
  if (settings.skipDated && DATED.test(path.posix.basename(repoPath))) return true;
  return settings.skip.length > 0 && matchesAnyGlob(repoPath, settings.skip);
}

function parseList(list) {
  const items = [];
  for (const part of list.split(',')) {
    const [a, b] = part.split('-').map(Number);
    const from = a;
    const to = b ?? a;
    if (!(from >= 1) || !(to >= from)) return null;
    items.push({ from, to });
  }
  return items;
}

function insideUrl(line, index, token) {
  let start = index;
  while (start > 0 && !/[\s(<[`"']/.test(line[start - 1])) start--;
  const word = line.slice(start, index) + token;
  return word.includes('://') || /^www\./i.test(word) || /^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\//i.test(word);
}

/** Every line citation in a text, by 1-based line, outside fenced code. */
export function findLineCitations(text) {
  const out = [];
  let fence = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(FENCE);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null || !line.includes('.md')) continue;
    const cites = [];
    for (const m of line.matchAll(CITATION)) {
      if (insideUrl(line, m.index, m[1])) continue;
      const suffixStart = m.index + m[1].length;
      const end = m.index + m[0].length;
      const items = m[2] != null
        ? parseList(m[2])
        : parseList(m[5] != null ? `${m[3]}-${m[5]}` : m[3]);
      if (!items) continue;
      cites.push({ token: m[1], form: m[2] != null ? 'colon' : 'hash', secondL: m[4] === 'L', items, start: m.index, suffixStart, end, raw: m[0] });
    }
    if (cites.length === 0) continue;
    for (const m of line.matchAll(CONTINUATION)) {
      const previous = cites.filter(c => !c.continuation && c.end <= m.index).at(-1);
      if (!previous) continue;
      const items = parseList(m[1]);
      if (!items) continue;
      cites.push({ token: previous.token, form: 'colon', secondL: false, items, start: m.index + 1, suffixStart: m.index + 1, end: m.index + m[0].length - 1, raw: m[0].slice(1, -1), continuation: true });
    }
    cites.sort((a, b) => a.start - b.start);
    out.push({ line: i + 1, text: line, cites });
  }
  return out;
}

export function formatSuffix(cite, items) {
  if (cite.form === 'hash') {
    const [{ from, to }] = items;
    return from === to ? `#L${from}` : `#L${from}-${cite.secondL ? 'L' : ''}${to}`;
  }
  return `:${items.map(({ from, to }) => (from === to ? `${from}` : `${from}-${to}`)).join(',')}`;
}

/** Hunks of a `git diff -U0`. */
export function parseZeroContextHunks(diff) {
  const hunks = [];
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    hunks.push({ os: Number(m[1]), oc: m[2] == null ? 1 : Number(m[2]), ns: Number(m[3]), nc: m[4] == null ? 1 : Number(m[4]) });
  }
  return hunks;
}

/** Where old line n sits after the hunks: { line } when the diff kept it,
 * { hunk } when the diff changed it. */
export function mapLine(hunks, n) {
  let delta = 0;
  for (const h of hunks) {
    const lastBefore = h.oc === 0 ? h.os : h.os - 1;
    if (n <= lastBefore) return { line: n + delta };
    if (h.oc > 0 && n < h.os + h.oc) return { hunk: h };
    delta += h.nc - h.oc;
  }
  return { line: n + delta };
}

function splitLines(text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map(line => line.replace(/\r$/, '').trimEnd());
}

function trivial(block) {
  return !block.some(line => /[\p{L}\p{N}]{3}/u.test(line));
}

function words(line) {
  return new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function similar(a, b) {
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return false;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared) >= 0.5;
}

function blockPositions(lines, block) {
  const found = [];
  for (let i = 0; i + block.length <= lines.length; i++) {
    if (lines[i] !== block[0]) continue;
    let ok = true;
    for (let k = 1; k < block.length; k++) if (lines[i + k] !== block[k]) { ok = false; break; }
    if (ok) found.push(i + 1);
  }
  return found;
}

// ── git ─────────────────────────────────────────────────────────────────

// A read: no git call here may take the index lock another session is using.
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };

function gitSync(repoRoot, args, options = {}) {
  const r = spawnSync('git', args, { cwd: repoRoot, env: GIT_ENV, maxBuffer: 1024 * 1024 * 1024, ...options });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

function gitAsync(repoRoot, args) {
  return new Promise(resolve => {
    const child = spawn('git', args, { cwd: repoRoot, env: GIT_ENV, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', () => resolve(null));
    child.on('close', code => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') }));
  });
}

async function pool(items, limit, work) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await work(item);
    }
  });
  await Promise.all(workers);
}

function nulList(buffer) {
  return buffer ? buffer.toString('utf8').split('\0').filter(Boolean) : [];
}

function headBlobs(repoRoot) {
  const out = gitSync(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
  const blobs = new Map();
  for (const entry of nulList(out)) {
    const tab = entry.indexOf('\t');
    const [, type, oid] = entry.slice(0, tab).split(' ');
    if (type === 'blob') blobs.set(entry.slice(tab + 1), oid);
  }
  return blobs;
}

function dirtyPaths(repoRoot) {
  const entries = nulList(gitSync(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']));
  return new Set(entries.map(entry => entry.slice(3)));
}

function parsePorcelainBlame(text) {
  const byLine = new Map();
  for (const m of text.matchAll(/^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/gm)) byLine.set(Number(m[2]), m[1]);
  return byLine;
}

function lineRanges(lines) {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const ranges = [];
  for (const n of sorted) {
    const last = ranges.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges.flatMap(([a, b]) => ['-L', `${a},${b}`]);
}

function readBlobs(repoRoot, oids) {
  const contents = new Map();
  if (oids.length === 0) return contents;
  const out = gitSync(repoRoot, ['cat-file', '--batch'], { input: `${oids.join('\n')}\n` });
  if (!out) return contents;
  let at = 0;
  while (at < out.length) {
    const nl = out.indexOf(10, at);
    if (nl < 0) break;
    const [oid, type, size] = out.subarray(at, nl).toString('utf8').split(' ');
    if (type === 'missing' || size == null) { at = nl + 1; continue; }
    const length = Number(size);
    contents.set(oid, out.subarray(nl + 1, nl + 1 + length).toString('utf8'));
    at = nl + 1 + length + 1;
  }
  return contents;
}

function blobOid(format, bytes) {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

// ── cache ───────────────────────────────────────────────────────────────

// What a run learns from git and the next can reuse, kept under the state
// directory like the parse cache (no state directory, no cache):
//   blame  per citing file, keyed by its HEAD blob and its bytes
//   diffs  hunks per (then, now) blob pair, which never change
//   files  the paths each commit changed, which never change
//   logs   the commits that changed each target, as of a HEAD
// Entries a run does not read are dropped when it saves.
const SECTIONS = ['blame', 'diffs', 'files', 'logs'];

function openCitationCache(config) {
  if (readEnv('NO_PARSE_CACHE') === '1') return null;
  const dir = stateDir(config.repoRoot);
  if (!existsSync(dir)) return null;
  const file = path.join(dir, CACHE_FILE);
  let stored = {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.schema === CACHE_SCHEMA) stored = parsed;
  } catch { /* no cache yet */ }
  const sections = Object.fromEntries(SECTIONS.map(name => [name, stored[name] && typeof stored[name] === 'object' ? stored[name] : {}]));
  const used = Object.fromEntries(SECTIONS.map(name => [name, {}]));
  let dirty = false;
  return {
    get(section, key) {
      const value = sections[section][key];
      if (value !== undefined) used[section][key] = value;
      return value;
    },
    set(section, key, value) {
      used[section][key] = value;
      dirty = true;
    },
    save() {
      if (config._execution?.suppressSideEffects) return;
      const pruned = SECTIONS.some(name => Object.keys(sections[name]).length !== Object.keys(used[name]).length);
      if (!dirty && !pruned) return;
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify({ schema: CACHE_SCHEMA, ...used }), 'utf8');
        commitRename(temp, file);
      } catch {
        try { unlinkSync(temp); } catch { /* already gone */ }
      }
    },
  };
}

// ── resolution ──────────────────────────────────────────────────────────

// A path that does not resolve from the citing file or the root is taken by
// its basename (or trailing segments): one live document, else one indexed
// document, else one Markdown file in the repository.
export function makeResolver(mdFiles, tiers = []) {
  const byBase = new Map();
  for (const p of mdFiles) {
    const base = path.posix.basename(p);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(p);
  }
  return (token, citingPath) => {
    const relative = path.posix.normalize(path.posix.join(path.posix.dirname(citingPath), token));
    if (mdFiles.has(relative)) return { path: relative };
    const fromRoot = path.posix.normalize(token);
    if (mdFiles.has(fromRoot)) return { path: fromRoot };
    const base = path.posix.basename(token);
    const suffix = token.includes('/') ? `/${fromRoot.replace(/^(\.\.\/)+/, '')}` : null;
    const matches = (byBase.get(base) ?? []).filter(p => suffix === null || `/${p}`.endsWith(suffix));
    if (matches.length === 1) return { path: matches[0] };
    for (const tier of tiers) {
      const preferred = matches.filter(p => tier.has(p));
      if (preferred.length === 1) return { path: preferred[0] };
      if (preferred.length > 1) break;
    }
    return { path: null, reason: matches.length > 1 ? 'ambiguous' : 'missing' };
  };
}

function movedToLinks(content, targetPath, mdFiles) {
  const out = new Set();
  for (const line of content.split('\n')) {
    if (!/\bmoved to\b/i.test(line)) continue;
    for (const m of line.matchAll(/\]\(<?([^)#\s>]+\.md)/g)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(targetPath), decodeURI(m[1])));
      if (mdFiles.has(resolved)) out.add(resolved);
    }
  }
  return out;
}

// ── the check ───────────────────────────────────────────────────────────

/**
 * Read every line citation in the given citing documents against git.
 * Returns { results, stats }: one result per citation with an `items` array
 * whose entries carry `status`:
 *   fresh     the cited text is still at the cited number
 *   shifted   it is at `line` now in the same target (diff or unique text)
 *   moved     it is at `line` of `file`, another document
 *   edited    the diff edited it in place; the edited line is `line`
 *   ambiguous its exact text sits in `count` places
 *   gone      found nowhere a move would have sent it
 *   past-end  the target was shorter than the number when it was written
 */
export async function readLineCitations(config, citingPaths, options = {}) {
  const started = Date.now();
  const repoRoot = config.repoRoot;
  const concurrency = options.concurrency ?? Math.max(1, Math.min(8, os.availableParallelism?.() ?? os.cpus().length));
  const stats = { files: 0, citations: 0, checked: 0, uncommitted: 0, unresolved: 0, ambiguousTarget: 0, noBaseline: 0, fresh: 0, shifted: 0, moved: 0, edited: 0, ambiguous: 0, gone: 0, pastEnd: 0, blamed: 0, blameCached: 0, blameMs: 0, diffs: 0, ms: 0, stageMs: {} };
  const results = [];
  if (gitSync(repoRoot, ['rev-parse', '--is-inside-work-tree']) === null) return { results, stats, complete: false };

  const format = (gitSync(repoRoot, ['rev-parse', '--show-object-format'])?.toString('utf8').trim()) === 'sha256' ? 'sha256' : 'sha1';
  const listed = nulList(gitSync(repoRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
  const tracked = new Set(nulList(gitSync(repoRoot, ['ls-files', '-z', '--cached'])));
  const mdFiles = new Set(listed.filter(p => p.endsWith('.md') && existsSync(path.join(repoRoot, p))));
  const indexed = new Set(options.indexedPaths ?? citingPaths);
  const live = new Set([...indexed].filter(p => !isArchivedPath(p, config)));
  const resolve = makeResolver(mdFiles, [live, indexed]);
  const heads = headBlobs(repoRoot);
  const dirty = dirtyPaths(repoRoot);
  const contents = new Map();
  const readCurrent = repoPath => {
    if (!contents.has(repoPath)) {
      try { contents.set(repoPath, readFileSync(path.join(repoRoot, repoPath))); } catch { contents.set(repoPath, null); }
    }
    return contents.get(repoPath);
  };
  const linesOf = new Map();
  const currentLines = repoPath => {
    if (!linesOf.has(repoPath)) {
      const bytes = readCurrent(repoPath);
      linesOf.set(repoPath, bytes == null ? null : splitLines(bytes.toString('utf8')));
    }
    return linesOf.get(repoPath);
  };

  // 1. Citations, and the citing lines to blame.
  const perFile = [];
  for (const citingPath of citingPaths) {
    const bytes = readCurrent(citingPath);
    if (bytes == null) continue;
    const found = findLineCitations(bytes.toString('utf8'));
    if (found.length === 0) continue;
    stats.files++;
    const entries = [];
    for (const { line, text, cites } of found) {
      for (const cite of cites) {
        stats.citations++;
        const target = resolve(cite.token, citingPath);
        if (!target.path) {
          stats[target.reason === 'ambiguous' ? 'ambiguousTarget' : 'unresolved']++;
          continue;
        }
        entries.push({ file: citingPath, line, lineText: text, cite, target: target.path });
      }
    }
    if (entries.length) perFile.push({ citingPath, bytes, entries });
  }

  // 2. The commit that last changed each citing line.
  const cache = options.cache === undefined ? openCitationCache(config) : options.cache;
  const blameKey = (citingPath, bytes) => `${heads.get(citingPath) ?? 'untracked'}:${createHash('sha1').update(bytes).digest('hex')}`;
  const toBlame = [];
  for (const file of perFile) {
    if (!heads.has(file.citingPath)) { file.byLine = new Map(); continue; }
    const key = blameKey(file.citingPath, file.bytes);
    const cached = cache?.get('blame', file.citingPath);
    if (cached?.key === key) { file.byLine = new Map(Object.entries(cached.lines).map(([n, sha]) => [Number(n), sha])); stats.blameCached++; continue; }
    file.key = key;
    toBlame.push(file);
  }
  const blameStarted = Date.now();
  await pool(toBlame, concurrency, async file => {
    const lines = file.entries.map(e => e.line);
    const result = await gitAsync(repoRoot, ['blame', '--porcelain', ...lineRanges(lines), '--', file.citingPath]);
    file.byLine = result?.code === 0 ? parsePorcelainBlame(result.stdout) : new Map();
    stats.blamed++;
    if (result?.code === 0) cache?.set('blame', file.citingPath, { key: file.key, lines: Object.fromEntries(lines.map(n => [n, file.byLine.get(n)]).filter(([, sha]) => sha)) });
  });
  stats.blameMs = Date.now() - blameStarted;

  const mark = name => { stats.stageMs[name] = Date.now() - started - Object.values(stats.stageMs).reduce((a, b) => a + b, 0); };
  mark('scan+blame');
  // 3. The target as each citing line's commit had it.
  const pairs = new Map();
  const pending = [];
  for (const file of perFile) {
    for (const entry of file.entries) {
      const commit = file.byLine.get(entry.line);
      const result = { ...entry, commit: commit ?? null, items: [] };
      results.push(result);
      if (!commit || UNCOMMITTED.test(commit)) { stats.uncommitted++; result.skipped = 'uncommitted'; continue; }
      const key = `${commit}:${entry.target}`;
      if (!pairs.has(key)) pairs.set(key, { commit, target: entry.target });
      result.pair = pairs.get(key);
      pending.push(result);
    }
  }
  const pairList = [...pairs.values()];
  const checkOut = gitSync(repoRoot, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: `${pairList.map(p => `${p.commit}:${p.target}`).join('\n')}\n`,
  });
  const checkLines = checkOut ? checkOut.toString('utf8').split('\n') : [];
  pairList.forEach((pair, i) => {
    const [oid, type] = (checkLines[i] ?? '').split(' ');
    pair.oid = type === 'blob' ? oid : null;
    const bytes = readCurrent(pair.target);
    pair.nowOid = bytes == null ? null : blobOid(format, bytes);
    pair.same = pair.oid !== null && pair.nowOid === pair.oid;
  });
  const differing = pairList.filter(p => p.oid && !p.same);
  const baselines = readBlobs(repoRoot, [...new Set(differing.map(p => p.oid))]);
  for (const pair of pairList) {
    if (!pair.oid) continue;
    const text = pair.same ? readCurrent(pair.target).toString('utf8') : baselines.get(pair.oid);
    pair.lines = text == null ? null : splitLines(text);
  }

  mark('baseline');
  // 4. A cited text found once in the target now is placed by that text: the
  // diff could only have kept it there or changed it, and either way the one
  // place it reads the same is where it is. The diff is read for the rest.
  const wide = [];
  const byDiff = [];
  for (const result of pending) {
    const { pair } = result;
    if (!pair.lines) { stats.noBaseline++; result.skipped = 'no-baseline'; continue; }
    stats.checked++;
    for (const item of result.cite.items) {
      const placed = { from: item.from, to: item.to };
      result.items.push(placed);
      if (item.to > pair.lines.length) { placed.status = 'past-end'; placed.length = pair.lines.length; continue; }
      if (pair.same) { placed.status = 'fresh'; continue; }
      placed.block = pair.lines.slice(item.from - 1, item.to);
      const here = trivial(placed.block) ? null : blockPositions(currentLines(result.target) ?? [], placed.block);
      if (here?.length === 1) { placed.status = here[0] === item.from ? 'fresh' : 'shifted'; placed.line = here[0]; continue; }
      if (here?.length === 0) wide.push({ result, placed });
      else { placed.count = here?.length ?? 0; byDiff.push({ result, placed }); pair.needsDiff = true; }
    }
  }
  mark('place');

  // 5. Where a move could have sent a text no longer in its target: files
  // changed by a later commit to the target, its `Moved to` links, and while
  // the target is uncommitted, every uncommitted file. "Later" is by commit time.
  const sincePairs = [...new Set(wide.map(s => s.result.pair))];
  const touching = new Map();
  const times = new Map();
  const head = gitSync(repoRoot, ['rev-parse', 'HEAD'])?.toString('utf8').trim() ?? null;
  const logTargets = [...new Set(sincePairs.map(p => p.target))];
  const reused = new Map();
  for (const target of logTargets) {
    const entry = cache?.get('logs', target);
    if (entry?.head && Array.isArray(entry.shas)) reused.set(target, entry);
  }
  // A cached log as of an earlier HEAD is brought forward by the commits since.
  const forward = new Map();
  for (const from of new Set([...reused.values()].map(e => e.head))) {
    if (from === head) { forward.set(from, []); continue; }
    if (!head || gitSync(repoRoot, ['merge-base', '--is-ancestor', from, head]) === null) continue;
    const out = gitSync(repoRoot, ['log', '--format=%x01%H %ct', '--name-only', '--no-renames', '-z', `${from}..${head}`]);
    forward.set(from, (out ? out.toString('utf8').split('\x01').filter(Boolean) : []).map(record => {
      const [first, ...names] = record.split(/\n|\0/).filter(Boolean);
      const [sha, ct] = first.split(' ');
      return { sha, ct: Number(ct), names: new Set(names) };
    }));
  }
  const fresh = [];
  for (const target of logTargets) {
    const entry = reused.get(target);
    const ahead = entry ? forward.get(entry.head) : null;
    if (!ahead) { fresh.push(target); continue; }
    const shas = [...ahead.filter(c => c.names.has(target)).map(c => [c.sha, c.ct]), ...entry.shas];
    touching.set(target, shas);
    if (ahead.length) cache?.set('logs', target, { head, shas });
  }
  await pool(fresh, concurrency, async target => {
    const result = await gitAsync(repoRoot, ['log', '--format=%H %ct', '--no-renames', 'HEAD', '--', `:(top,literal)${target}`]);
    if (result?.code !== 0) { touching.set(target, []); return; }
    const shas = result.stdout.split('\n').map(row => row.split(' ')).filter(([sha, ct]) => sha && ct).map(([sha, ct]) => [sha, Number(ct)]);
    touching.set(target, shas);
    if (head) cache?.set('logs', target, { head, shas });
  });
  for (const shas of touching.values()) for (const [sha, ct] of shas) times.set(sha, ct);
  const untimed = [...new Set(sincePairs.map(p => p.commit))].filter(c => !times.has(c));
  const timeOut = untimed.length ? gitSync(repoRoot, ['log', '--no-walk=unsorted', '--stdin', '--format=%H %ct'], { input: `${untimed.join('\n')}\n` }) : null;
  for (const row of timeOut ? timeOut.toString('utf8').split('\n') : []) {
    const [sha, ct] = row.split(' ');
    if (sha && ct) times.set(sha, Number(ct));
  }
  for (const pair of sincePairs) {
    const at = times.get(pair.commit) ?? 0;
    pair.since = (touching.get(pair.target) ?? []).map(([sha]) => sha).filter(sha => sha !== pair.commit && times.get(sha) >= at);
  }
  mark('log');
  const changedBy = new Map();
  const commits = [];
  for (const sha of new Set(sincePairs.flatMap(p => p.since))) {
    const known = cache?.get('files', sha);
    if (Array.isArray(known)) changedBy.set(sha, known);
    else commits.push(sha);
  }
  if (commits.length) {
    const out = gitSync(repoRoot, ['diff-tree', '--stdin', '-r', '--name-only', '--no-renames', '-z'], { input: `${commits.join('\n')}\n` });
    let current = null;
    const wanted = new Set(commits);
    for (const field of out ? out.toString('utf8').split(/\0|\n/) : []) {
      if (!field) continue;
      if (wanted.has(field)) { current = field; changedBy.set(field, []); continue; }
      if (current) changedBy.get(current).push(field);
    }
    for (const sha of commits) {
      const names = (changedBy.get(sha) ?? []).filter(name => name.endsWith('.md'));
      changedBy.set(sha, names);
      cache?.set('files', sha, names);
    }
  }
  mark('diff-tree');
  const dirtyMd = [...dirty].filter(p => mdFiles.has(p));
  for (const { result, placed } of wide) {
    const pair = result.pair;
    const candidates = new Set();
    for (const commit of pair.since ?? []) for (const p of changedBy.get(commit) ?? []) candidates.add(p);
    const targetBytes = readCurrent(result.target);
    if (targetBytes) for (const p of movedToLinks(targetBytes.toString('utf8'), result.target, mdFiles)) candidates.add(p);
    if (dirty.has(result.target)) for (const p of dirtyMd) candidates.add(p);
    candidates.delete(result.target);
    const hits = [];
    for (const candidate of candidates) {
      if (!mdFiles.has(candidate)) continue;
      const lines = currentLines(candidate);
      if (!lines) continue;
      for (const at of blockPositions(lines, placed.block)) hits.push({ file: candidate, line: at });
    }
    if (hits.length === 1) { placed.status = 'moved'; placed.file = hits[0].file; placed.line = hits[0].line; }
    else if (hits.length > 1) { placed.status = 'ambiguous'; placed.count = hits.length; }
    else if (placed.from === placed.to) pair.needsDiff = true;
  }
  mark('search');

  // 6. Git's diff of each target still needed, from then to now: it places a
  // line it kept exactly (a blank line, a repeated one) and shows a changed
  // line's replacement. A target whose bytes git holds diffs blob to blob.
  const diffPairs = pairList.filter(p => p.needsDiff);
  const nowOids = [...new Set(diffPairs.map(p => p.nowOid).filter(Boolean))];
  const held = new Set();
  if (nowOids.length) {
    const out = gitSync(repoRoot, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${nowOids.join('\n')}\n` });
    for (const row of out ? out.toString('utf8').split('\n') : []) {
      const [oid, type] = row.split(' ');
      if (type === 'blob') held.add(oid);
    }
  }
  const diffArgs = ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-algorithm=myers', '--indent-heuristic'];
  const toDiff = [];
  for (const pair of diffPairs) {
    const known = cache?.get('diffs', `${pair.oid}:${pair.nowOid}`);
    if (Array.isArray(known)) pair.hunks = known.map(([os, oc, ns, nc]) => ({ os, oc, ns, nc }));
    else if (held.has(pair.nowOid) || tracked.has(pair.target)) toDiff.push(pair);
  }
  await pool(toDiff, concurrency, async pair => {
    const args = held.has(pair.nowOid) ? [...diffArgs, pair.oid, pair.nowOid] : [...diffArgs, pair.commit, '--', pair.target];
    const result = await gitAsync(repoRoot, args);
    stats.diffs++;
    pair.hunks = result && result.code === 0 ? parseZeroContextHunks(result.stdout) : null;
    if (pair.hunks) cache?.set('diffs', `${pair.oid}:${pair.nowOid}`, pair.hunks.map(h => [h.os, h.oc, h.ns, h.nc]));
  });
  cache?.save();
  mark('diff');
  for (const { result, placed } of byDiff) {
    const { hunks } = result.pair;
    const first = hunks ? mapLine(hunks, placed.from) : {};
    let kept = first.line != null;
    for (let n = placed.from + 1; kept && n <= placed.to; n++) {
      if (mapLine(hunks, n).line !== first.line + (n - placed.from)) kept = false;
    }
    if (kept) { placed.status = first.line === placed.from ? 'fresh' : 'shifted'; placed.line = first.line; }
    else placed.status = placed.count > 1 ? 'ambiguous' : 'gone';
  }
  for (const { result, placed } of wide) {
    if (placed.status) continue;
    placed.status = 'gone';
    const { hunks } = result.pair;
    const h = hunks && placed.from === placed.to ? mapLine(hunks, placed.from).hunk : null;
    if (!h || h.nc === 0) continue;
    const at = h.ns + (placed.from - h.os);
    if (at < h.ns + h.nc && similar(placed.block[0], currentLines(result.target)?.[at - 1] ?? '')) { placed.status = 'edited'; placed.line = at; }
  }
  for (const result of results) {
    for (const placed of result.items) {
      const key = placed.status === 'past-end' ? 'pastEnd' : placed.status;
      stats[key]++;
      delete placed.block;
    }
    delete result.pair;
  }
  stats.ms = Date.now() - started;
  return { results, stats, complete: true };
}

function citeLabel(result) {
  return `\`${result.cite.continuation ? `${result.cite.token}${result.cite.raw}` : result.cite.raw}\``;
}

function itemLabel(result, placed) {
  const span = placed.from === placed.to ? `${placed.from}` : `${placed.from}-${placed.to}`;
  return result.cite.items.length > 1 ? `${citeLabel(result)} (line ${span})` : citeLabel(result);
}

/** The findings `runlist check` reports: one per drifted cited number. */
export function citationFindings(results) {
  const findings = [];
  for (const result of results) {
    for (const placed of result.items) {
      const label = itemLabel(result, placed);
      const n = placed.from === placed.to ? `line ${placed.from}` : `lines ${placed.from}-${placed.to}`;
      const width = placed.to - placed.from;
      const at = placed.line == null ? '' : width === 0 ? `${placed.line}` : `${placed.line}-${placed.line + width}`;
      let message;
      switch (placed.status) {
        case 'shifted': message = `Line citation ${label} has drifted: the text it cited is now at ${width === 0 ? 'line' : 'lines'} ${at} of \`${result.target}\`. \`runlist check --fix-citations\` rewrites it.`; break;
        case 'moved': message = `Line citation ${label} has drifted: the text it cited moved to \`${placed.file}:${at}\`.`; break;
        case 'edited': message = `Line citation ${label} has drifted: the text it cited at ${n} was edited and reads differently at line ${at} now.`; break;
        case 'ambiguous': message = `Line citation ${label} has drifted: the text it cited at ${n} is no longer there and appears in ${placed.count} places.`; break;
        case 'gone': message = `Line citation ${label} has drifted: the text it cited at ${n} is gone from \`${result.target}\` and from every file changed with it since.`; break;
        case 'past-end': message = `Line citation ${label} points past the end: \`${result.target}\` had ${placed.length} lines when it was written.`; break;
        default: continue;
      }
      findings.push({ path: result.file, line: result.line, level: 'warning', message: `${message} (line ${result.line})`, meta: { kind: 'line-citation', status: placed.status, target: result.target, from: placed.from, to: placed.to, ...(placed.line != null ? { now: placed.line } : {}), ...(placed.file ? { file: placed.file } : {}) } });
    }
  }
  return findings;
}

/** The rewrites `--fix-citations` would make: numbers placed in the target
 * itself, on lines where every drifted citation is placed. */
export function planCitationFixes(results) {
  const byLine = new Map();
  for (const result of results) {
    const key = `${result.file}\0${result.line}`;
    if (!byLine.has(key)) byLine.set(key, []);
    byLine.get(key).push(result);
  }
  const fixes = [];
  for (const group of byLine.values()) {
    const drifted = group.flatMap(r => r.items.filter(p => p.status !== 'fresh'));
    if (drifted.length === 0 || drifted.some(p => p.status !== 'shifted')) continue;
    const edits = [];
    for (const result of group) {
      if (!result.items.some(p => p.status === 'shifted')) continue;
      const items = result.items.map(p => (p.status === 'shifted' ? { from: p.line, to: p.line + (p.to - p.from) } : { from: p.from, to: p.to }));
      const replacement = formatSuffix(result.cite, items);
      const original = result.lineText.slice(result.cite.suffixStart, result.cite.end);
      if (replacement !== original) edits.push({ start: result.cite.suffixStart, end: result.cite.end, original, replacement, target: result.target, token: result.cite.token });
    }
    if (edits.length) fixes.push({ file: group[0].file, line: group[0].line, lineText: group[0].lineText, edits });
  }
  return fixes;
}

/** Write the planned rewrites; a line that no longer reads as it did is left. */
export function applyCitationFixes(config, fixes, { dryRun = false } = {}) {
  const byFile = new Map();
  for (const fix of fixes) {
    if (!byFile.has(fix.file)) byFile.set(fix.file, []);
    byFile.get(fix.file).push(fix);
  }
  const applied = [];
  const skipped = [];
  for (const [file, list] of byFile) {
    const render = content => {
      const lines = content.split('\n');
      for (const fix of list) {
        const index = fix.line - 1;
        if (lines[index] !== fix.lineText) { skipped.push(fix); continue; }
        let line = lines[index];
        for (const edit of [...fix.edits].sort((a, b) => b.start - a.start)) {
          line = line.slice(0, edit.start) + edit.replacement + line.slice(edit.end);
        }
        lines[index] = line;
        applied.push(fix);
      }
      return lines.join('\n');
    };
    if (dryRun) render(readFileSync(path.join(config.repoRoot, file), 'utf8'));
    else mutateFile(path.join(config.repoRoot, file), { repoRoot: config.repoRoot }, render);
  }
  return { applied, skipped };
}

export function citationSummary(stats) {
  const drifted = stats.shifted + stats.moved + stats.edited + stats.ambiguous + stats.gone + stats.pastEnd;
  return `line citations: ${stats.citations} in ${stats.files} files, ${stats.checked} read against git (${stats.uncommitted} on uncommitted lines, ${stats.unresolved + stats.ambiguousTarget + stats.noBaseline} with no single target or baseline); ${drifted} cited numbers drifted (${stats.shifted} placed in the same file, ${stats.moved} moved to another, ${stats.edited} edited, ${stats.ambiguous} ambiguous, ${stats.gone} gone, ${stats.pastEnd} past the end)${stats.rewritten ? `, ${stats.rewritten} rewritten` : ''}; ${(stats.ms / 1000).toFixed(1)}s\n`;
}

/** The citing documents a check reads: indexed docs less the skipped ones. */
export function citingPaths(docs, config) {
  const settings = citationSettings(config);
  if (!settings) return [];
  return docs.map(doc => doc.path).filter(p => p && !citingFileSkipped(p, settings, config));
}

/**
 * `runlist check`'s line citation pass: adds a warning to each citing doc
 * for every drifted citation, rewrites the exact ones with `fix`, and syncs
 * the flags list with `flag`. Returns the stats and the rewrites.
 */
export async function checkLineCitations(index, config, { fix = false, dryRun = false, flag = false, scoped = false, out = process.stdout } = {}) {
  const paths = citingPaths(index.docs, config);
  if (paths.length === 0) return null;
  const { collectDocFiles } = await import('./index.mjs');
  const indexedPaths = collectDocFiles(config).map(file => toRepoPath(file, config.repoRoot));
  const { results, stats, complete } = await readLineCitations(config, paths, { indexedPaths });
  let fixed = [];
  if (fix) {
    const plan = planCitationFixes(results);
    const { applied, skipped } = applyCitationFixes(config, plan, { dryRun });
    fixed = applied;
    const fixedKeys = new Set(applied.map(f => `${f.file}\0${f.line}`));
    for (const result of results) {
      if (fixedKeys.has(`${result.file}\0${result.line}`)) for (const p of result.items) if (p.status === 'shifted') p.status = 'fixed';
    }
    for (const f of applied) {
      for (const e of f.edits) out.write(`${dryRun ? '[dry-run] Would rewrite' : 'Rewrote'} ${f.file}:${f.line} \`${e.token}${e.original}\` → \`${e.replacement}\`\n`);
    }
    for (const f of skipped) out.write(`Skipped ${f.file}:${f.line}: the line changed while citations were read.\n`);
    out.write(`Line citations: ${dryRun ? 'would rewrite' : 'rewrote'} ${applied.reduce((n, f) => n + f.edits.length, 0)} on ${applied.length} lines.\n`);
  }
  const findings = citationFindings(results);
  const byPath = new Map(index.docs.map(doc => [doc.path, doc]));
  for (const finding of findings) {
    index.warnings.push(finding);
    byPath.get(finding.path)?.warnings.push(finding);
  }
  if (flag && !dryRun && !scoped) {
    const { syncCheckFlags } = await import('./flags.mjs');
    const flagged = findings.map(f => ({ file: f.path, line: f.line, text: f.message.replace(/ \(line \d+\)$/, ''), severity: 'warn' }));
    const { added, resolved } = syncCheckFlags(config, 'runlist check citations', flagged, { complete });
    process.stderr.write(`citation flags: ${added} added, ${resolved} resolved\n`);
  }
  index.lineCitations = { ...stats, rewritten: fixed.reduce((n, f) => n + f.edits.length, 0) };
  return { stats: index.lineCitations, findings, fixed };
}
