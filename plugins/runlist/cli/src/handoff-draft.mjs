import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateDir } from './naming.mjs';
import { mkdirStateSync } from './state-directory.mjs';
import { resolveRefPath, toRepoPath } from './util.mjs';

// `runlist baton --start` hands the agent a file made from the project's
// template, and the save reads it back. What the template asked for is kept in
// a file beside the draft, so the check still knows it when the agent rewrites
// the draft whole.
const DRAFT_FILE = 'handoff.md';
const RECORD_FILE = '.runlist-draft.json';
const DRAFT_PREFIX = 'runlist-draft-';
const KEPT_DAYS = 14;
const COMMENT = /<!--[\s\S]*?-->/g;
const OLDER_MARK = '<!-- runlist: older handoff below.';
const PLAN_HINT = '<!-- Owning plan path and section, or None. -->';
// How far into a handoff its plan and next move are looked for.
const HEAD_LINES = 40;

/** Fill a resume template: the plan's path and next step, or the hint that asks for them. */
export function renderResumeTemplate(source, { plan = null, nextStep = null } = {}) {
  const step = nextStep?.replace(/\s+/g, ' ').replace(/--+>?/g, '-').trim();
  return source
    .replaceAll('{{plan}}', () => plan ?? PLAN_HINT)
    .split('\n').filter(line => step || !line.includes('{{next_step}}')).join('\n')
    .replaceAll('{{next_step}}', () => step ?? '');
}

/** Lines outside fenced code, so a heading shown in an example is not a heading. */
function* proseLines(text) {
  let fence = null;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && fence && mark[0] === fence[0] && mark.length >= fence.length) { fence = null; yield { line, code: true }; continue; }
    yield { line, code: Boolean(fence) };
  }
}

/** A handoff's title, its `Name: value` lines above the first section, and its sections. */
function parts(text) {
  const found = { title: null, fields: new Map(), sections: new Map() };
  let into = null;
  for (const { line, code } of proseLines(text.replace(COMMENT, ''))) {
    const heading = code ? null : /^(#{1,2})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (heading?.[1] === '##') { into = { map: found.sections, key: (heading[2] ?? '').toLowerCase(), name: heading[2] ?? '' }; found.sections.set(into.key, { name: into.name, text: '' }); continue; }
    if (heading) { if (found.title === null) found.title = heading[2] ?? ''; into = null; continue; }
    const field = !code && into?.map !== found.sections ? /^([A-Z][\w' -]{0,40}):(?:[ \t]+(.*))?$/.exec(line) : null;
    if (field) { into = { map: found.fields, key: field[1].toLowerCase() }; found.fields.set(into.key, { name: field[1], text: field[2] ?? '' }); continue; }
    if (!line.trim() && into?.map === found.fields) { into = null; continue; }
    if (into) into.map.get(into.key).text += `\n${line}`;
  }
  return found;
}

// Inside the project where it already has a state folder: an agent may read and
// edit there without asking, and Git ignores it. Before setup, and from another
// worktree, whose state is in the main checkout, the temporary folder.
function draftFolder(config) {
  if (!config.configFound || config.checkout) return os.tmpdir();
  const folder = path.join(stateDir(config.repoRoot), 'drafts');
  try { mkdirStateSync(folder, { recursive: true }); } catch { return os.tmpdir(); }
  try {
    for (const name of readdirSync(folder)) {
      const file = path.join(folder, name, DRAFT_FILE);
      if (name.startsWith(DRAFT_PREFIX) && Date.now() - statSync(file).mtimeMs > KEPT_DAYS * 86_400_000) removeDraft(file);
    }
  } catch { /* an old draft left behind does no harm */ }
  return folder;
}

/** Write the draft and return its path. `older` is the waiting handoff this one refreshes. */
export function writeDraft(template, config, { older = null } = {}) {
  const folder = mkdtempSync(path.join(draftFolder(config), DRAFT_PREFIX));
  const file = path.join(folder, DRAFT_FILE);
  const tail = older ? `\n${OLDER_MARK} Carry over what still holds, then delete this line and everything after it. ${older.name}, ${older.saved}. -->\n${older.body.replace(/^\n+/, '')}` : '';
  writeFileSync(file, `${template.trimEnd()}\n${tail}`, { mode: 0o600 });
  writeFileSync(path.join(folder, RECORD_FILE), `${JSON.stringify({ version: 1, template, older: older?.body ?? null }, null, 2)}\n`, { mode: 0o600 });
  return file;
}

function recordFor(bodyArg) {
  if (typeof bodyArg !== 'string' || !bodyArg.startsWith('@') || path.basename(bodyArg) !== DRAFT_FILE) return null;
  const file = path.resolve(bodyArg.slice(1));
  try {
    const record = JSON.parse(readFileSync(path.join(path.dirname(file), RECORD_FILE), 'utf8'));
    return record?.version === 1 && typeof record.template === 'string' ? { ...record, file } : null;
  } catch { return null; }
}

/**
 * The text to save from a draft `--start` wrote: the template's hints removed,
 * or `problem`, what is left to do. Null for any other file, which is saved as
 * it is.
 */
export function readDraft(bodyArg, body) {
  const record = recordFor(bodyArg);
  if (!record) return null;
  const older = record.older?.trim();
  if (body.includes(OLDER_MARK) || (older && body.trimEnd().endsWith(older))) {
    return { file: record.file, problem: `the older handoff's text is still at the end of ${record.file}. Carry over what still holds, then delete the marked line and everything after it` };
  }
  const asked = parts(record.template);
  const given = parts(body);
  const blank = [];
  if (asked.title === '' && !given.title) blank.push('the title');
  for (const kind of ['fields', 'sections']) {
    for (const [key, { name }] of asked[kind]) if (!given[kind].get(key)?.text.trim()) blank.push(name);
  }
  if (blank.length) {
    return { file: record.file, problem: `${blank.join(', ')} ${blank.length === 1 ? 'is' : 'are'} blank in ${record.file}. Fill ${blank.length === 1 ? 'it' : 'them'} in, or write None where there is nothing to say` };
  }
  let text = body;
  for (const [hint] of record.template.matchAll(COMMENT)) {
    text = text.replace(`\n${hint}\n`, () => '\n').replace(hint, () => '');
  }
  return { file: record.file, text: `${text.trim()}\n` };
}

/** Remove a draft once it is saved. Only the 2 files `--start` wrote. */
export function removeDraft(file) {
  const folder = path.dirname(file);
  for (const name of [DRAFT_FILE, RECORD_FILE]) {
    try { unlinkSync(path.join(folder, name)); } catch { /* already gone */ }
  }
  try { rmdirSync(folder); } catch { /* the agent keeps something of its own there */ }
}

function headLines(body) {
  const lines = [];
  for (const { line, code } of proseLines(body.replace(COMMENT, ''))) {
    if (lines.length >= HEAD_LINES) break;
    if (!code) lines.push(line);
  }
  return lines;
}

/**
 * The plan a handoff says it is about: `Plan: <path>` on a line of its own, or
 * "Owning plan: <path>" anywhere near the top. A path mentioned in passing is
 * not the plan. Returns a repo path, or null when none is named or it is gone.
 */
export function handoffPlan(body, promptFolder, config) {
  for (const line of headLines(body)) {
    const said = /^(?:[-*][ \t]+)?\**Plan\**:\**[ \t]*(.+)$/.exec(line)?.[1] ?? /\bowning plans?\**:\**[ \t]*(.+)$/i.exec(line)?.[1];
    if (!said) continue;
    const ref = /^(?:\[[^\]]*\]\(|[`<])?([^\s`)<>#]+\.md)\b/.exec(said)?.[1];
    if (!ref) return null;
    const file = resolveRefPath(ref, promptFolder, config.repoRoot);
    return file && existsSync(file) ? toRepoPath(file, config.repoRoot) : null;
  }
  return null;
}

const plain = text => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').replace(/^(?:[-*]|\d+[.)])[ \t]+/, '').replace(/\s+/g, ' ').trim();

const NEXT_LABEL = /^(?:#{2,}[ \t]+|[-*][ \t]+|\d+[.)][ \t]+)?\**(?:the[ \t]+)?(?:exact[ \t]+)?next (?:move|step|action)s?\b(.*)$/i;
const NEXT_SENTENCE = /[.;*][ \t]+(?:the[ \t]+)?(?:exact[ \t]+)?next (?:move|step|action)(?:[ \t]+is\b|:)(.*)$/i;

/**
 * What a handoff says comes next: its `Next:` line, else the line it calls its
 * next move, step or action, else a sentence that does, else what it is about.
 * Null when it says none of these.
 */
export function handoffNext(body) {
  const lines = body.replace(COMMENT, '').split('\n');
  const after = (index, rest) => {
    // "next move, on or after Friday: …" keeps the day it waits for.
    const raw = rest.replace(/^[\s*:.,]*(?:is\b)?[ \t]*(?:to\b)?[\s*:.,]*/, '') || (lines.slice(index + 1).find(line => line.trim()) ?? '');
    const said = plain(raw);
    // A command keeps its case.
    return said && !/^(?:[-*][ \t]+|\d+[.)][ \t]+)?`/.test(raw) ? said[0].toUpperCase() + said.slice(1) : said;
  };
  let label = null;
  let sentence = null;
  let about = null;
  for (const [index, line] of lines.entries()) {
    const next = /^\**Next\**:(.*)$/.exec(line);
    if (next) return after(index, next[1]) || null;
    const labeled = label ? null : NEXT_LABEL.exec(line);
    if (labeled) label = after(index, labeled[1]);
    const within = sentence ? null : NEXT_SENTENCE.exec(line);
    if (within) sentence = after(index, within[1]);
    about ??= /^#[ \t]+(.+)$/.exec(line)?.[1] ?? /^(Resume .+?)(?:[ \t]+Owning plans?\b.*)?$/.exec(line)?.[1] ?? null;
  }
  return label || sentence || (about && plain(about)) || null;
}
