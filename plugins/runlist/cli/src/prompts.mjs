import { readFileSync, existsSync, openSync, readSync, readdirSync, closeSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { agentSessionSource, asString, toRepoPath, die, resolveDocPath, resolveRefPath, isArchivedPath } from './util.mjs';
import { buildIndex, collectDocFiles, parseDocFile, resolveDocArg } from './index.mjs';
import { runQuery } from './query.mjs';
import { completePlanClaim, regenIndex, renderLifecycleMutation, runArchive } from './lifecycle.mjs';
import { promptDirectory, runNew } from './new.mjs';
import { green, dim, yellow } from './color.mjs';
import { authorizeManagedSource } from './managed-path.mjs';
import { isHandoffsMode, isWaitingHandoff, managesFile, outsideHandoffs, outsideHandoffsLine } from './handoffs-scope.mjs';
import {
  adoptsUnclaimedPlan,
  authoritativeSessionId,
  classifyPlanPickup,
  ownershipLiveness,
  preparePlanClaim,
  readPlanOwnership,
  unclaimedAdoptionNotice,
} from './pickup.mjs';
import { actionablePromptStatuses, comparePromptDocs, promptSavedAt } from './status-metadata.mjs';
import { handoffPart, handoffPlan } from './handoff-draft.mjs';
import { formatHandoffProgress, handoffProgress } from './handoff-progress.mjs';
import { promptListLines } from './prompt-list.mjs';
import { LEGACY_STATE_DIR, STATE_DIR } from './naming.mjs';
import { formatPlanChanges, planChangesSince, summarizePlanChanges } from './plan-changes.mjs';
import { groupPrompts, parentPromptName } from './prompt-handoff.mjs';
import { mutateFileSet } from './atomic-mutation.mjs';
import { newerElsewhere, originLabel, otherSavedLines, promptOrigin, savedHere, whereWorkIs } from './worktree-handoffs.mjs';

// `resume` is an alias for `use` — agents reach for "resume" when continuing a
// session; `use` reads as internal mechanics. Both names stay valid; the
// canonical output ("Consumed: …") is unchanged.
const SUBCOMMANDS = new Set(['list', 'next', 'use', 'resume', 'show', 'peek', 'archive', 'new', 'link']);

// Removed 2026-08-30 with the `held`/`shelved` statuses. Named rather than left
// to fall through to the list filter below, which would silently answer a
// removed command with an empty list — the caller needs to be told the state is
// gone and what replaced it.
const REMOVED_SUBCOMMANDS = new Set(['hold', 'unhold', 'shelve', 'unshelve']);

export async function runPrompts(argv, config, opts = {}) {
  const sub = argv[0];

  if (sub && REMOVED_SUBCOMMANDS.has(sub)) {
    if (isHandoffsMode(config)) die(`\`runlist prompts ${sub}\` was removed — a prompt is pending or archived, and nothing else.\nTo set one aside, \`runlist prompts archive <file>\`.`);
    die(`\`runlist prompts ${sub}\` was removed — a prompt is pending or archived, and nothing else.\n`
      + 'A prompt directs work, so parking one instead of archiving it leaves work state outside the\n'
      + 'plan that owns it. Lift its content into that plan, then `runlist prompts archive <file>`.');
  }

  if (!sub || !SUBCOMMANDS.has(sub)) {
    return runPromptsList(argv, config, opts);
  }

  const rest = argv.slice(1);
  switch (sub) {
    case 'list':     return runPromptsList(rest, config, opts);
    case 'next':     return runPromptsNext(rest, config, opts);
    case 'use':      return runPromptsUse(rest, config, opts);
    case 'resume':   return runPromptsUse(rest, config, opts);
    case 'show':     return runPromptsShow(rest, config);
    case 'peek':     return runPromptsShow(rest, config);
    case 'archive':  return runPromptsArchive(rest, config, opts);
    case 'new':      return runPromptsNew(rest, config, opts);
    case 'link':     return runPromptsLink(rest, config, opts);
  }
}

function runPromptsLink(argv, config, opts) {
  let parentInput = null;
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--parent') { parentInput = parentPromptName(argv[++i]); continue; }
    if (argv[i] === '--json') continue;
    if (argv[i].startsWith('-')) die(`Unknown link option: ${argv[i]}`);
    inputs.push(argv[i]);
  }
  if (!parentInput || !inputs.length) die('Usage: runlist prompts link <child...> --parent resume-name');
  const parentPath = authorizeManagedSource(resolvePromptInput(parentInput, config), config, { kind: 'Parent prompt' }).path;
  const parentRaw = readFileSync(parentPath, 'utf8');
  const parentFm = parseSimpleFrontmatter(extractFrontmatter(parentRaw).frontmatter);
  if (asString(parentFm.type) !== 'prompt' || asString(parentFm.status) !== 'pending'
    || isArchivedPath(toRepoPath(parentPath, config.repoRoot), config) || asString(parentFm.parent_prompt)
    || path.basename(parentPath, '.md') !== parentInput) die('The parent must be an existing pending resume prompt without its own parent.');
  const updates = [];
  const paths = new Set();
  for (const input of inputs) {
    const file = authorizeManagedSource(resolvePromptInput(input, config), config, { kind: 'Child prompt' }).path;
    if (paths.has(file)) continue;
    paths.add(file);
    const raw = readFileSync(file, 'utf8');
    const fm = parseSimpleFrontmatter(extractFrontmatter(raw).frontmatter);
    if (file === parentPath || path.basename(file).startsWith('resume-') || asString(fm.type) !== 'prompt'
      || asString(fm.status) !== 'pending' || isArchivedPath(toRepoPath(file, config.repoRoot), config)) {
      die(`Child must be a pending non-resume prompt: ${toRepoPath(file, config.repoRoot)}`);
    }
    const ref = path.dirname(file) === path.dirname(parentPath) ? parentInput : toRepoPath(parentPath, config.repoRoot);
    const header = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(raw);
    if (!header || (header[2].match(/^parent_prompt:/gm) ?? []).length > 1) die(`Repair the parent_prompt frontmatter first: ${input}`);
    if (asString(fm.parent_prompt) === ref) continue;
    const eol = header[1].endsWith('\r\n') ? '\r\n' : '\n';
    const field = `parent_prompt: ${JSON.stringify(ref)}`;
    const parentField = /^parent_prompt:[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/m;
    const frontmatter = parentField.test(header[2]) ? header[2].replace(parentField, field) : `${header[2]}${eol}${field}`;
    updates.push({ path: file, expectedContent: raw, content: `${header[1]}${frontmatter}${header[3]}${raw.slice(header[0].length)}` });
  }
  if (!opts.dryRun && updates.length) mutateFileSet({ updates, guards: [{ path: parentPath, expectedContent: parentRaw }] }, {
    repoRoot: config.repoRoot, testHooks: opts.testHooks,
  });
  const result = { operation: 'prompts-link', dryRun: Boolean(opts.dryRun), parent: toRepoPath(parentPath, config.repoRoot),
    linked: updates.map(item => toRepoPath(item.path, config.repoRoot)) };
  process.stdout.write(argv.includes('--json') ? JSON.stringify(result, null, 2) + '\n'
    : `${opts.dryRun ? 'Would link' : 'Linked'} ${updates.length} child prompt(s) to ${parentInput}.\n`);
  return result;
}

function childHandoffs(repoPath, config, index = null) {
  if (!path.basename(repoPath).startsWith('resume-')) return { paths: [], notice: '' };
  index ??= livePromptIndex(config);
  const docs = index.docs.filter(doc => doc.type === 'prompt' && doc.status !== 'archived' && !isArchivedPath(doc.path, config));
  // Consumption removes a parent from the live index. A read-only peek at its
  // archive can still discover children linked to its former live location.
  const livePath = repoPath.split('/').filter(part => part !== config.archiveDir).join('/');
  if (livePath !== repoPath && !docs.some(doc => doc.path === livePath)) {
    docs.push({ path: livePath });
  }
  const children = groupPrompts(docs.sort(comparePromptDocs)).find(group => group.doc.path === livePath)?.children ?? [];
  if (!children.length) return { paths: [], notice: '' };
  const parent = path.basename(repoPath, '.md');
  const names = children.map(doc => `- \`${doc.path}\``).join('\n');
  return { paths: children.map(doc => doc.path), notice: `\n\n## Saved child handoffs\n\n${children.length} child handoff(s) remain pending:\n\n${names}\n\nInspect a child with \`rl prompts show <name>\`. Review its current state and authorization before resuming its lane. ${isHandoffsMode(config) ? 'Fold completed results into the parent\'s work' : 'Fold completed results into the owning plan'}, then archive the completed handoff explicitly.\n\nPass \`--parent ${parent}\` when saving another child, or pass \`RUNLIST_PARENT_PROMPT=${parent}\` into its environment.\n` };
}

const PROMPT_HEADER_CAP = 16 * 1024;
let promptHeaderBuffer = null;

// The frontmatter of a prompt, read with one bounded read: the text through
// the closing `---` line, or '' when the file does not open with `---` or the
// header does not close within the cap.
export function readPromptHeader(file) {
  return readPromptStart(file).header;
}

// The header and, from the same read, the text after it as far as the cap: the
// list shows what a handoff says is next, which it says near the top.
// `opens` says the file starts with `---`, whether or not the header closed.
function readPromptStart(file) {
  let fd;
  let opens = false;
  try {
    fd = openSync(file, 'r');
    const buffer = promptHeaderBuffer ??= Buffer.alloc(PROMPT_HEADER_CAP);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    let start = 0;
    for (let line = 0; start < length; line++) {
      const end = buffer.indexOf(10, start);
      if (end === -1 || end >= length) break;
      const marker = buffer.toString('latin1', start, end + 1).trimEnd() === '---';
      if (line === 0 && !marker) return { header: '', text: '', opens };
      opens = true;
      if (line > 0 && marker) {
        const whole = length < buffer.length;
        const text = buffer.toString('utf8', end + 1, length);
        // A read that stopped at the cap may end inside a line.
        return { opens, header: buffer.toString('utf8', 0, end + 1), text: whole ? text : text.slice(0, text.lastIndexOf('\n') + 1) };
      }
      start = end + 1;
    }
  } catch { /* an unreadable or disappearing header cannot supply metadata */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return { header: '', text: '', opens };
}

// A document's index entry when it is a prompt, from its header alone, or null.
function readPromptDoc(file, config) {
  const start = readPromptStart(file);
  let source = start.header;
  if (start.opens && !extractFrontmatter(source).frontmatter) {
    // A header longer than the cap is still one.
    try { source = readFileSync(file, 'utf8'); } catch { return null; }
  }
  const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter);
  return asString(fm.type) === 'prompt' ? parseDocFile(file, config, { fast: true, source }) : null;
}

// Every prompt outside the archive, without reading the other documents or
// opening anything archived. What `show` and `use` need: the queue, and the
// children of a handoff.
function livePromptIndex(config) {
  const docs = [];
  for (const file of collectDocFiles(config, { everyFile: true })) {
    if (isArchivedPath(toRepoPath(file, config.repoRoot), config)) continue;
    const doc = readPromptDoc(file, config);
    if (doc) docs.push(doc);
  }
  return { docs };
}

function promptListIndex(config) {
  const docs = [];
  // Discovery stays inside the configured roots. Type filtering happens on
  // the header below, including in handoffs mode, without its whole-file read.
  for (const file of collectDocFiles(config, { everyFile: true })) {
    const { header: source, text } = readPromptStart(file);
    const fm = parseSimpleFrontmatter(extractFrontmatter(source).frontmatter);
    if (asString(fm.type) === 'prompt') {
      const plan = asString(fm.plan);
      docs.push({ ...parseDocFile(file, config, { fast: true, source }), plan, origin: promptOrigin(source),
        about: plan ? null : handoffPlan(text, path.dirname(file), config),
        named: plan ? null : handoffPlan(text, path.dirname(file), config, { gone: true }), part: handoffPart(text) });
    }
  }
  return { docs };
}

function runPromptsList(argv, config, opts = {}) {
  const hasStatusFlag = argv.includes('--status');
  const includeArchived = argv.includes('--include-archived');
  const sub = argv[0];
  const json = argv.includes('--json');

  const hasPositionalFilter = argv.some(a => !a.startsWith('-') && a !== 'list');
  const defaultList = !json && !hasStatusFlag && !includeArchived && !hasPositionalFilter && sub !== 'status'
    && !argv.some(a => a.startsWith('--sort') || a.startsWith('--limit') || a === '--all');
  const index = defaultList && !opts.verbose ? promptListIndex(config) : buildIndex(config, { fast: true, invokeHooks: false });

  if (opts.verbose && !json) {
    renderPromptsVerbose(index, config, { hasStatusFlag, includeArchived });
    return;
  }

  if (defaultList) {
    renderPromptQueueList(index, config);
    writeOtherSaved(config);
    return;
  }

  let defaults;
  let extras = argv;
  if (sub === 'status') {
    defaults = ['--type', 'prompt', '--exclude-archived', '--sort', 'status', '--all'];
    extras = argv.slice(1);
  } else if (hasStatusFlag || includeArchived) {
    defaults = ['--type', 'prompt', '--sort', 'updated', '--limit', '10'];
  } else {
    defaults = ['--type', 'prompt', '--exclude-archived', '--sort', 'updated', '--limit', '10'];
  }
  runQuery(index, [...defaults, ...extras], config, { preset: 'prompts' });
  if (!json) {
    // The query's own rows do not say where a prompt was saved.
    const elsewhere = promptListIndex(config).docs.filter(doc => doc.status === 'pending' && !isArchivedPath(doc.path, config) && !savedHere(doc.origin, config));
    if (elsewhere.length) process.stdout.write(`\nSaved in other checkouts of this project: ${elsewhere.map(doc => `${path.basename(doc.path, '.md')} (${originLabel(doc.origin, config)})`).join(', ')}\n`);
    writeOtherSaved(config);
  }
}

// Waiting for this worktree, but not in the folder the list reads.
function writeOtherSaved(config) {
  for (const line of otherSavedLines(config, promptDirectory(config), process.cwd())) process.stdout.write(`\n${line}\n`);
}

function renderPromptQueueList(index, config) {
  const queue = pendingPromptsOldestFirst(config, index);
  const queuedPaths = new Set(queue.map(q => q.doc.path));
  const others = index.docs
    .filter(d => d.type === 'prompt' && !queuedPaths.has(d.path) && !isArchivedPath(d.path, config) && d.status !== 'archived')
    .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || (a.title ?? a.path).localeCompare(b.title ?? b.path));
  const prompts = [...queue.map(q => q.doc), ...others];

  if (prompts.length === 0) {
    process.stdout.write('No prompts.\n');
    return;
  }

  const groups = groupPrompts(prompts);
  const isAgentHandoff = doc => !path.basename(doc.path).startsWith('resume-')
    && (doc.parentPrompt || /^(?:subagent|agent|session)-/.test(path.basename(doc.path)));
  const standalone = groups.filter(group => isAgentHandoff(group.doc));
  const visible = groups.filter(group => !isAgentHandoff(group.doc));
  const childCount = count => `[+${count} subagent]`;
  let finishedCount = 0;
  const entries = visible.map(({ doc, children }) => {
    const name = path.basename(doc.path, '.md');
    const target = findPromptTarget(doc, config) ?? doc.about;
    const plan = target ? path.posix.basename(target.replaceAll('\\', '/'), '.md') : null;
    const finished = looksFinished(doc, target ?? doc.named, config);
    if (finished) finishedCount++;
    return {
      name,
      // `resume-<plan>` already says its plan.
      plan: plan && name !== plan && name !== `resume-${plan}` ? plan : null,
      savedAt: promptSavedAt(doc),
      tags: [
        doc.status === 'pending' ? null : `[${(doc.status ?? 'unknown').toUpperCase()}]`,
        children.length ? childCount(children.length) : null,
        finished ? '[LOOKS FINISHED]' : null,
        doc.origin && !savedHere(doc.origin, config) ? originLabel(doc.origin, config) : null,
      ].filter(Boolean),
    };
  });
  process.stdout.write(`${visible.length} handoff${visible.length === 1 ? '' : 's'} waiting\n`);
  if (entries.length) process.stdout.write('\n');
  for (const line of promptListLines(entries, { columns: process.stdout.columns })) process.stdout.write(`${line}\n`);
  if (standalone.length) process.stdout.write(`\n  ${childCount(standalone.length)} with no parent waiting\n`);
  const waiting = visible.filter(({ doc }) => doc.status === 'pending').map(({ doc }) => ({ name: path.basename(doc.path, '.md'), origin: doc.origin, savedAt: promptSavedAt(doc) }));
  const own = waiting.filter(item => savedHere(item.origin, config));
  const newer = own.length === 1 ? newerElsewhere(waiting, config) : null;
  if (newer) process.stdout.write(`\n${own[0].name} was saved here, and ${newer.name} (${originLabel(newer.origin, config)}) is newer. Ask the user which one to resume.\n`);
  if (finishedCount) process.stdout.write(`\n${finishedCount} look${finishedCount === 1 ? 's' : ''} finished: the plan is archived, or no open box is left where the handoff points.\n`);
  // A person whose Runlist is only the plugin has no `runlist` command to run.
  if (visible.length) process.stdout.write(dim(agentSessionSource()
    ? '\nWhen the user asks to resume one, run `runlist use <name>`. Do not tell the user to run it: they can say "pick up <name>".\n'
    : '\nPick one up: runlist use <name>\n'));
  if (standalone.length || visible.some(group => group.children.length)) {
    process.stdout.write(dim('Use `rl prompts --verbose` to expand subagent prompts.\n'));
  }
}

// Advice only, so a plan that cannot be read says nothing.
function looksFinished(doc, plan, config) {
  try { return handoffProgress({ plan, part: doc.part, since: promptSavedAt(doc) }, config, { finishedOnly: true }).finished; }
  catch { return null; }
}

const ageText = age => age === null ? 'age unknown' : `${age}d old`;
const visibleWidth = text => stripVTControlCharacters(text).length;

// Shortens a path from the left, so its file name and the state after it stay
// readable.
function fitPath(target, room) {
  if (target.length <= room) return target;
  const name = `…/${path.posix.basename(target)}`;
  if (name.length <= room) return name;
  return `…${target.slice(-Math.max(1, room - 1))}`;
}

const targetLine = (prefix, target, change, columns) =>
  `${prefix}${fitPath(target, columns - visibleWidth(prefix) - change.length - 2)}: ${change}`;

function promptFreshness(prompts, config) {
  const resolved = new Map();
  const targets = prompts.map(doc => {
    if (!doc.plan) return findPromptTarget(doc, config);
    const key = `${path.dirname(doc.path)}\0${doc.plan}`;
    if (!resolved.has(key)) resolved.set(key, findPromptTarget(doc, config));
    return resolved.get(key);
  });
  const changes = summarizePlanChanges(prompts.map((doc, i) => ({ plan: targets[i], since: promptSavedAt(doc) })), config);
  const now = Date.now();
  return new Map(prompts.map((doc, i) => {
    const savedAt = promptSavedAt(doc);
    const time = savedAt ? new Date(savedAt).getTime() : NaN;
    const age = Number.isFinite(time) && time <= now ? Math.floor((now - time) / 86_400_000) : null;
    const target = targets[i]?.replace(/\s/g, ' ');
    return [doc, { age, target, change: changes[i], text: `${ageText(age)}${target ? ` · ${target}: ${changes[i]}` : ''}` }];
  }));
}

// Explicit baton links win, then related_plans and parent_plan. Verbose
// listings also retain the first body link fallback from the full index.
// Returns a repo-relative display path or null.
function findPromptTarget(promptDoc, config) {
  if (promptDoc.plan) {
    const promptPath = path.resolve(config.repoRoot, promptDoc.path);
    const fallbackRoot = promptDoc.plan.startsWith(config.docsRootPrefix || 'docs/') ? config.repoRoot : path.dirname(promptPath);
    return linkedPlanRepoPath(promptDoc.plan, promptPath, config)
      ?? toRepoPath(path.resolve(fallbackRoot, promptDoc.plan), config.repoRoot);
  }
  const refs = promptDoc.refFields ?? {};
  const fmTargets = [...(refs.related_plans ?? []), ...(refs.parent_plan ?? [])];
  for (const t of fmTargets) {
    if (typeof t === 'string' && t.trim()) return slugToPlanPath(t.trim(), config);
  }

  const links = promptDoc.bodyLinks ?? [];
  const mdLink = links.find(l => l.targetKind === 'document');
  if (mdLink) return resolveBodyLink(mdLink.href, promptDoc.path);
  return null;
}

// Plan slugs in frontmatter (e.g. `related_plans: [foo-bar]`) resolve to
// <docs-root>/plans/<slug>.md.
function slugToPlanPath(s, config) {
  const cleaned = s.replace(/#.*$/, '').replace(/^\.\//, '');
  if (cleaned.includes('/') || cleaned.endsWith('.md')) return cleaned;
  return `${config.docsRootPrefix || 'docs/'}plans/${cleaned}.md`;
}

// Resolve a markdown body link relative to the prompt's location so e.g.
// `../plans/foo.md` from docs/prompts/x.md → docs/plans/foo.md.
function resolveBodyLink(link, promptRepoPath) {
  const cleaned = link.replace(/#.*$/, '').replaceAll('\\', '/');
  if (cleaned.startsWith('/')) return cleaned.replace(/^\/+/, '');
  const promptDir = path.posix.dirname(promptRepoPath.replaceAll('\\', '/'));
  return path.posix.normalize(path.posix.join(promptDir, cleaned));
}

function renderPromptsVerbose(index, config, { hasStatusFlag, includeArchived }) {
  let prompts = index.docs.filter(d => d.type === 'prompt');
  if (!hasStatusFlag && !includeArchived) {
    prompts = prompts.filter(d => d.status !== 'archived');
  }
  prompts = prompts.map(doc => {
    const file = path.resolve(config.repoRoot, doc.path);
    const { header, text } = readPromptStart(file);
    const fm = parseSimpleFrontmatter(extractFrontmatter(header).frontmatter);
    return { ...doc, plan: asString(fm.plan), origin: promptOrigin(header),
      named: fm.plan ? null : handoffPlan(text, path.dirname(file), config, { gone: true }), part: handoffPart(text) };
  });
  if (prompts.length === 0) {
    process.stdout.write('No prompts.\n');
    return;
  }

  prompts.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''));

  const counts = {};
  for (const p of prompts) counts[p.status ?? 'unknown'] = (counts[p.status ?? 'unknown'] ?? 0) + 1;
  const summary = Object.entries(counts).map(([s, n]) => `${n} ${s}`).join(' · ');
  process.stdout.write(`${prompts.length} prompt${prompts.length === 1 ? '' : 's'} · ${summary}\n\n`);
  const freshness = promptFreshness(prompts, config);

  const render = (p, child) => {
    const slug = path.basename(p.path, '.md');
    const target = findPromptTarget(p, config);
    const status = (p.status ?? 'unknown').toUpperCase();
    const arrow = target ? `  ${dim('→')} ${target}` : `  ${dim('→ (no target plan)')}`;
    const indent = child ? '    - ' : '  ';
    const { age, target: linked, change, text } = freshness.get(p);
    const from = savedHere(p.origin, config) ? '' : `${originLabel(p.origin, config)} · `;
    const mark = p.status !== 'archived' && looksFinished(p, target ?? p.named, config) ? ' [LOOKS FINISHED]' : '';
    const head = `${indent}${green(slug)}  [${status}]${mark} · ${from}`;
    const columns = process.stdout.columns;
    if (linked && columns > 0 && visibleWidth(head + text) > columns) {
      const prefix = `${child ? '    ' : ''}  ${dim('→')} `;
      process.stdout.write(`${head}${ageText(age)}\n${targetLine(prefix, linked, change, columns)}\n`);
      return;
    }
    process.stdout.write(`${head}${text}\n${child ? '    ' : ''}${arrow}\n`);
  };
  for (const {doc,children} of groupPrompts(prompts)) {
    render(doc, false);
    for (const child of children) render(child, true);
  }
}

// `index` lets a caller that already has the prompts (the listings) share them
// rather than re-walking the tree. It must hold every live prompt: the filter
// below narrows it, so a pre-filtered one would drop prompts from the queue.
export function pendingPromptsOldestFirst(config, index = null) {
  index = index ?? livePromptIndex(config);
  const actionable = actionablePromptStatuses(config);
  const prompts = index.docs.filter(d =>
    d.type === 'prompt'
    && actionable.has(d.status)
    && !isArchivedPath(d.path, config),
  );

  return prompts
    .sort(comparePromptDocs)
    .map(d => ({ doc: d, abs: resolveDocPath(d.path, config), created: d.created ?? '' }));
}

/** What `use` and `next` resume with no name: the oldest pending prompt, or the one saved handoff. */
export async function nextPromptPath(config, hint = '') {
  const { keepsOneHandoff, newerElsewhereMessage, pendingSingleHandoffs, severalElsewhereMessage, severalHandoffsMessage } = await import('./single-handoff.mjs');
  if (keepsOneHandoff(config)) {
    // Never a subagent's that happens to be older.
    const waiting = pendingSingleHandoffs(config);
    const own = waiting.filter(item => item.own);
    if (!waiting.length) {
      const last = lastArchivedHandoff(config);
      const other = otherSavedLines(config, promptDirectory(config), process.cwd());
      if (other.length) die(`No saved handoff is waiting in the shared folder.\n${other.join('\n')}`);
      die(`No saved handoff is waiting.${last ? `\nThe last one is in the archive. To read it again: runlist prompts show ${last}` : ''}`);
    }
    if (own.length > 1) die(severalHandoffsMessage(own, 'Nothing resumed'));
    if (!own.length && waiting.length > 1) die(severalElsewhereMessage(waiting));
    const newer = newerElsewhere(waiting, config);
    if (newer) die(newerElsewhereMessage(own[0], newer, config));
    return (own[0] ?? waiting[0]).file;
  }
  const queue = ownPromptsFirst(pendingPromptsOldestFirst(config), config, severalElsewhereMessage);
  if (queue.length === 0) for (const line of otherSavedLines(config, promptDirectory(config), process.cwd())) process.stderr.write(`${line}\n`);
  if (queue.length === 0) die(config.configFound === false ? 'No pending prompts: nothing is saved in this project yet.' : `No pending prompts.${hint}`);
  const head = queue[0];
  if (!head.abs) die(`Could not resolve path: ${head.doc.path}`);
  return head.abs;
}

// A list shared by the project's worktrees: this checkout's prompts come first.
// With none, a single one saved elsewhere is taken, and of several the user
// says which. Where nothing was saved elsewhere the queue is as it was.
function ownPromptsFirst(queue, config, message) {
  const items = queue.filter(item => item.abs).map(item => ({ ...item, source: readFileSync(item.abs, 'utf8') }))
    .map(item => ({ ...item, origin: promptOrigin(item.source) }));
  const elsewhere = items.filter(item => !savedHere(item.origin, config));
  if (!elsewhere.length) return queue;
  // A session's own handoff goes before a subagent's, wherever either was saved.
  const handoffs = list => list.filter(item => isWaitingHandoff(path.basename(item.abs), item.source));
  const own = items.filter(item => savedHere(item.origin, config));
  if (handoffs(own).length) return handoffs(own);
  const choice = handoffs(elsewhere).length ? handoffs(elsewhere) : own.length ? own.slice(0, 1) : elsewhere;
  if (choice.length > 1) die(message(choice.map(item => ({ line: `  ${item.doc.path}  (${originLabel(item.origin, config)})` }))));
  return choice;
}

async function runPromptsNext(argv, config, opts = {}) {
  return consumePrompt(await nextPromptPath(config), config, { ...opts, noClaim: argv.includes('--no-claim') });
}

// Resolve user input to a prompt path. Tries (in order): exact path,
// path + '.md', exact basename match across type: prompt docs, substring
// match across type: prompt docs. Returns the absolute path or dies with a
// helpful message (no match / ambiguous match).
export function resolvePromptInput(input, config, options = {}) {
  const dieOnMiss = options.dieOnMiss !== false;
  // A handoffs-only project's other Markdown is never a prompt to resolve.
  if (outsideHandoffs(input, config)) {
    if (dieOnMiss) die(outsideHandoffsLine(input));
    return null;
  }
  const direct = resolveDocPath(input, config);
  if (direct && managesFile(direct, config)) return direct;

  if (!input.endsWith('.md')) {
    const withExt = resolveDocPath(input + '.md', config);
    if (withExt && managesFile(withExt, config)) return withExt;
  }

  // The name decides which files are worth opening, so no other is.
  const files = collectDocFiles(config, { everyFile: true });
  const promptsAmong = found => found.map(file => readPromptDoc(file, config)).filter(Boolean);
  const slug = input.replace(/\.md$/, '');

  const byBasename = promptsAmong(files.filter(file => path.basename(file, '.md') === slug));
  if (byBasename.length === 1) return path.resolve(config.repoRoot, byBasename[0].path);
  // A name session start lists is the live prompt; its consumed copies under
  // archived/ share the basename and are reached by path.
  const live = byBasename.filter(d => d.status !== 'archived' && !isArchivedPath(d.path, config));
  if (live.length === 1) return path.resolve(config.repoRoot, live[0].path);
  if (byBasename.length > 1) {
    die(`Multiple prompts match "${input}" by basename:\n${byBasename.map(d => '  ' + d.path).join('\n')}`);
  }

  const bySubstring = promptsAmong(files.filter(file => toRepoPath(file, config.repoRoot).includes(slug)));
  if (bySubstring.length === 1) return path.resolve(config.repoRoot, bySubstring[0].path);
  if (bySubstring.length > 1) {
    die(`Multiple prompts match "${input}":\n${bySubstring.map(d => '  ' + d.path).join('\n')}`);
  }

  if (dieOnMiss) die(files.some(file => readPromptDoc(file, config)) ? `No prompt found matching: ${input}` : `No prompts in the index.`);
  return null;
}

async function runPromptsUse(argv, config, opts = {}) {
  const input = argv.find(a => !a.startsWith('-'));
  if (!input) die('Usage: runlist prompts use <file-or-slug>');
  const noIndex = argv.includes('--no-index') || opts.noIndex;
  const showFiles = argv.includes('--show-files') || opts.showFiles;
  const noClaim = argv.includes('--no-claim');
  const filePath = resolvePromptInput(input, config);
  return consumePrompt(filePath, config, { ...opts, noIndex, showFiles, noClaim });
}

export async function consumePrompt(filePath, config, opts) {
  const { dryRun, noIndex, showFiles } = opts;
  filePath = authorizeManagedSource(filePath, config, { kind: 'Prompt consumption source' }).path;
  const raw = readFileSync(filePath, 'utf8');
  const { frontmatter, body } = extractFrontmatter(raw);
  const parsed = parseSimpleFrontmatter(frontmatter);
  const docType = asString(parsed.type);
  const status = asString(parsed.status);
  const repoPath = toRepoPath(filePath, config.repoRoot);

  if (docType !== 'prompt') {
    die(`Not a prompt (type: ${docType ?? 'unknown'}): ${repoPath}`);
  }
  if (status === 'archived' || isArchivedPath(repoPath, config)) {
    die(`Already consumed: ${repoPath}`);
  }
  const family = childHandoffs(repoPath, config);
  // Saved in another checkout: the session has to know the work is not here.
  const where = whereWorkIs(promptOrigin(raw), config);
  const heading = where ? `${where}\n\n` : '';

  // Only an agent session consumes. A plain terminal (`claude "$(runlist use)"`,
  // or someone looking) gets the body and the command the session runs, so a
  // session that never starts takes nothing and claims no plan.
  if (!dryRun && !agentSessionSource(opts.env ?? process.env)) {
    return printUnconsumedPrompt(heading + (where ? body.replace(/^\n+/, '') : body) + family.notice, repoPath, status);
  }

  const planRef = asString(parsed.plan);
  let linkedClaim = null;
  let claimSkipReason = null;
  if (planRef && opts.noClaim) {
    claimSkipReason = `--no-claim, ${planRef} left as it is`;
  } else if (planRef) {
    const outcome = prepareLinkedPromptClaim(planRef, config, path.dirname(filePath));
    if (outcome?.skipped) claimSkipReason = outcome.reason;
    else linkedClaim = outcome;
  }

  if (dryRun) {
    const prefix = dim('[dry-run]');
    process.stderr.write(`${prefix} Would emit body and archive: ${repoPath} (${status ?? 'unknown'} → archived)\n`);
    if (claimSkipReason) process.stderr.write(`${prefix} Would NOT claim the linked plan: ${claimSkipReason}\n`);
    const previewBody = heading + body + family.notice;
    const bytes = Buffer.byteLength(previewBody, 'utf8');
    const lines = previewBody.split('\n').length;
    process.stderr.write(`${prefix} body preview (${bytes}B, ${lines} lines):\n`);
    process.stderr.write(`${dim('---8<---')}\n`);
    process.stderr.write(previewBody);
    if (!previewBody.endsWith('\n')) process.stderr.write('\n');
    process.stderr.write(`${dim('--->8---')}\n`);
    // One in the root prompts/ is archived from the shared folder it moves to.
    if (config.archivesAfterMove) process.stderr.write(`${prefix} Would move: ${config.archivesAfterMove.from} → ${config.archivesAfterMove.to}\n`);
    else runArchive([filePath], config, { dryRun: true, noIndex, out: process.stderr });
    return;
  }

  // Archive BEFORE emitting the body. If runArchive throws (git mv failure,
  // hook crash, anything), the body must not have already gone to stdout —
  // otherwise the session reads a prompt that was never archived, and the next
  // session sees the same prompt as pending.
  const archiveResult = runArchive([filePath], config, {
    noIndex,
    showFiles,
    out: process.stderr,
    testHooks: opts.testHooks,
    deferIndex: Boolean(linkedClaim),
    additionalUpdates: linkedClaim?.prepared?.updates,
    creations: linkedClaim?.prepared?.creations,
    // An adopt-shaped claim writes no plan content, so the plan file rides
    // along as a read-only guard — the claim is only valid while the plan still
    // says what the disposition was read from.
    guards: linkedClaim?.prepared?.guards,
  });
  const consumedBody = archiveResult?.consumedBody ?? body;

  const consumedPath = archiveResult?.newRepoPath ?? repoPath;
  // Consume output is at-most-once: archive/claim commits before stdout. A
  // downstream failure cannot roll the transaction back or make it consumable
  // again; the archived path remains available through `prompts show`.
  await writeConsumedBody(heading + (where ? consumedBody.replace(/^\n+/, '') : consumedBody) + family.notice, consumedPath, opts.writeBody, linkedClaim?.repoPath);
  let completion = { indexRegenerated: false, ownershipChanged: false, hook: 'none', pending: false };
  if (linkedClaim) {
    try {
      completion = completePlanClaim(linkedClaim.repoPath, config, opts);
      if (!noIndex && config.indexPath && !completion.indexRegenerated) {
        regenIndex(config, { throwOnError: true, testHooks: opts.testHooks });
        completion.indexRegenerated = true;
      }
    } catch (err) {
      throw new Error(`Prompt consumed and body delivered; linked claim completion remains pending for ${linkedClaim.repoPath}: ${err.message}`);
    }
    process.stderr.write(`${green('→ Claimed')}: ${linkedClaim.repoPath} (in-session)\n`);
    if (linkedClaim.adopted) process.stderr.write(unclaimedAdoptionNotice(linkedClaim.repoPath));
  }
  if (claimSkipReason) process.stderr.write(`${yellow('→ Not claimed')}: ${claimSkipReason}\n`);
  process.stderr.write(`${green('✓ Consumed')}: ${consumedPath}\n`);
  try {
    const linked = linkedClaim?.repoPath ?? (planRef
      ? linkedPlanRepoPath(planRef, filePath, config) ?? toRepoPath(path.resolve(config.repoRoot, planRef), config.repoRoot)
      : handoffPlan(body, path.dirname(filePath), config, { gone: true }));
    if (linked) {
      const since = promptSavedAt({ created: asString(parsed.created), updated: asString(parsed.updated) });
      for (const line of [
        ...formatPlanChanges(planChangesSince(linked, since, config)),
        ...formatHandoffProgress(handoffProgress({ plan: linked, part: handoffPart(body), since }, config)),
      ]) process.stderr.write(`${line}\n`);
    }
  } catch { /* what changed is advice; the consume already happened */ }
  const ownershipRecordPath = linkedClaim?.prepared?.recordPath ?? (linkedClaim ? readPlanOwnership(linkedClaim.repoPath, config)?.recordPath : null);
  const ownershipPath = ownershipRecordPath ? toRepoPath(ownershipRecordPath, config.repoRoot) : null;
  const normalize = candidate => path.isAbsolute(candidate) ? toRepoPath(candidate, config.repoRoot) : candidate.split(path.sep).join('/');
  const resultPaths = [
    ...(linkedClaim?.planChanged ? [linkedClaim.repoPath] : []),
    ...(archiveResult?.referencePaths ?? []),
  ].filter(Boolean).map(normalize);
  const isOwnershipPath = candidate => [STATE_DIR, LEGACY_STATE_DIR]
    .some(dir => candidate.startsWith(`${dir}/ownership/`));
  const ownershipResultPaths = resultPaths.filter(isOwnershipPath);
  const repositoryFiles = [...new Set(resultPaths.filter(candidate => !isOwnershipPath(candidate)))];
  const sessionFiles = [...new Set([
    repoPath,
    consumedPath,
    (linkedClaim?.prepared || completion.ownershipChanged) ? ownershipPath : null,
    ...ownershipResultPaths,
  ].filter(Boolean).map(normalize))];
  return {
    operation: 'consume',
    childPrompts: family.paths,
    status: { from: status ?? null, to: 'archived', changed: true },
    repositoryFiles,
    sessionFiles,
    generatedFiles: config.indexPath && !noIndex && (completion.indexRegenerated || archiveResult?.indexRegenerated) ? [toRepoPath(config.indexPath, config.repoRoot)] : [],
    deferredGeneratedFiles: config.indexPath && noIndex ? [toRepoPath(config.indexPath, config.repoRoot)] : [],
    claim: linkedClaim ? { plan: linkedClaim.repoPath, changed: linkedClaim.planChanged, pendingCompletion: completion.pending, hook: completion.hook } : null,
  };
}

export function consumeInstruction(repoPath) {
  return `This prompt is still pending: runlist consumes a prompt only inside an agent session. The session that works on it runs \`runlist prompts use ${repoPath}\` first.`;
}

async function printUnconsumedPrompt(body, repoPath, status) {
  const content = `${body}${body.endsWith('\n') ? '' : '\n'}\n${consumeInstruction(repoPath)}\n`;
  await new Promise((resolve, reject) => process.stdout.write(content, err => err ? reject(err) : resolve()));
  return {
    operation: 'print',
    status: { from: status ?? null, to: status ?? null, changed: false },
    repositoryFiles: [],
    sessionFiles: [],
    generatedFiles: [],
    deferredGeneratedFiles: [],
    claim: null,
  };
}

function linkedPlanRepoPath(planRef, promptPath, config) {
  const abs = resolveRefPath(planRef, path.dirname(promptPath), config.repoRoot);
  return abs && existsSync(abs) ? toRepoPath(abs, config.repoRoot) : null;
}

export async function writeConsumedBody(body, archivedPath, write = null, linkedPlan = null) {
  const content = body.endsWith('\n') ? body : `${body}\n`;
  try {
    if (write) {
      const accepted = await write(content);
      if (accepted === false) throw Object.assign(new Error('writer reported unresolved backpressure'), { code: 'BACKPRESSURE' });
    } else {
      await new Promise((resolve, reject) => process.stdout.write(content, err => err ? reject(err) : resolve()));
    }
  }
  catch (err) {
    const completion = linkedPlan ? ` Then complete the linked claim with \`runlist use ${linkedPlan}\`.` : '';
    throw new Error(`Prompt was consumed but body output failed (${err.code ?? err.message}). It will not be emitted again; recover it with \`runlist prompts show ${archivedPath}\`.${completion}`);
  }
}

// `planRef` is a reference written in the prompt's own frontmatter, so it obeys
// the same convention every other ref field does: doc-relative first (baton's
// `../plans/x.md` from `docs/prompts/`), repo-root-relative second. Resolving it
// with `resolveDocPath` alone read only the repo-root form, so a doc-relative
// link — the form nothing validates, since `plan` is not a `referenceFields`
// entry — died as "missing" while pointing at a file that was plainly there.
// Why a linked plan could not be claimed, phrased so the reader knows what to
// do next. Each of these used to abort consumption entirely (see the skip
// contract on prepareLinkedPromptClaim).
// `startable` comes from the repo's own lifecycle config rather than the
// built-in default: a repo that configures its own startable statuses would
// otherwise be told to run `runlist set active`, which its own validation
// rejects.
function explainUnclaimablePlan(disposition, repoPath, status, startable) {
  switch (disposition.kind) {
    case 'parked':
      return `${repoPath} is ${status} — \`runlist set ${startable} ${repoPath}\` to unpark it, then \`runlist use ${repoPath}\``;
    case 'busy':
      return `${repoPath} is claimed by another session (${disposition.owner})`;
    case 'terminal':
    case 'physical-archive':
      return `${repoPath} is already closed (${status})`;
    case 'wrong-type':
      return `${repoPath} is not a plan`;
    case 'unconfigured-status':
      return `${repoPath} has a status this repo does not configure (${status ?? 'none'})`;
    case 'ownership-corrupt':
      return `${repoPath} has an unreadable ownership record — \`runlist doctor --claims\``;
    default:
      return `${repoPath} cannot be claimed (${disposition.kind})`;
  }
}

// Returns a claim, or `{ skipped, reason }` when the linked plan cannot be
// claimed. It never refuses the consumption itself.
//
// It used to `die` on all three of these paths, which deadlocked the handoff
// loop the feature exists to close: `runlist baton` stamps this link and parks
// the plan in the same breath, and five of the seven statuses it parks with are
// not startable — so baton routinely produced a prompt that `runlist use` would
// refuse forever, while the SessionStart hud kept telling every new session to
// run exactly that command. The body is the whole point of a saved prompt, and
// no reason to skip the claim is a reason to withhold it.
function prepareLinkedPromptClaim(planRef, config, promptDir) {
  const skip = reason => ({ skipped: true, reason });
  let planPath = resolveRefPath(planRef, promptDir, config.repoRoot)
    ?? resolveDocPath(planRef, config)
    ?? resolveDocArg(planRef, config, { dieOnMiss: false });
  if (!planPath || !existsSync(planPath)) return skip(`linked plan is missing (moved or renamed): ${planRef}`);
  planPath = authorizeManagedSource(planPath, config, { kind: 'Prompt linked plan source' }).path;
  const raw = readFileSync(planPath, 'utf8');
  let parsed;
  try { parsed = parseSimpleFrontmatter(extractFrontmatter(raw).frontmatter); }
  catch { return skip(`linked plan has malformed frontmatter: ${toRepoPath(planPath, config.repoRoot)}`); }
  const repoPath = toRepoPath(planPath, config.repoRoot);
  const sessionId = authoritativeSessionId();
  const ownership = readPlanOwnership(repoPath, config);
  const oldStatus = asString(parsed.status);
  const disposition = classifyPlanPickup({
    type: asString(parsed.type),
    status: oldStatus,
    ownerLiveness: ownershipLiveness(ownership),
    validStatuses: config.typeStatuses?.get('plan') ?? config.validStatuses,
    startableStatuses: config.lifecycle.startableStatuses,
    terminalStatuses: config.lifecycle.terminalStatuses,
    archiveStatuses: config.lifecycle.archiveStatuses,
    physicallyArchived: isArchivedPath(repoPath, config),
    ownership,
    sessionId,
    malformed: false,
  });
  if (!disposition.pickupable) {
    const startable = [...(config.lifecycle.startableStatuses ?? [])][0] ?? 'active';
    return skip(explainUnclaimablePlan(disposition, repoPath, oldStatus, startable));
  }
  if (disposition.kind === 'resume') return { planPath, repoPath, prepared: null, planChanged: false, disposition: disposition.kind };
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rendered = disposition.kind === 'start'
    ? renderLifecycleMutation(raw, { status: 'in-session', updated: now }, `Started (${oldStatus} → in-session).`, { createSection: true })
    : null;
  const prepared = preparePlanClaim({ filePath: planPath, sourceContent: raw, renderedContent: rendered,
    ownership, sessionId, now, config });
  return {
    planPath,
    repoPath,
    prepared,
    planChanged: prepared.updates.some(item => path.resolve(item.path) === path.resolve(planPath)),
    disposition: disposition.kind,
    adopted: adoptsUnclaimedPlan(disposition, ownership),
  };
}

// Read-only peek: print the body WITHOUT consuming. The sanctioned triage path
// — surveying pending prompts must not archive them (that's `use`'s job), and
// it must not require raw cat/Read (which the guard warns about).
// Read one prompt for peeking. Returns null rather than dying so a bulk sweep
// isn't aborted by a single bad doc.
function readPromptForShow(filePath, config, { strict }) {
  const raw = readFileSync(filePath, 'utf8');
  const { frontmatter, body } = extractFrontmatter(raw);
  const parsed = parseSimpleFrontmatter(frontmatter);
  const repoPath = toRepoPath(filePath, config.repoRoot);
  if (asString(parsed.type) !== 'prompt') {
    if (strict) die(`Not a prompt (type: ${asString(parsed.type) ?? 'unknown'}): ${repoPath}`);
    return null;
  }
  return { repoPath, body, status: asString(parsed.status) ?? 'unknown' };
}

// Triage the queue without consuming it. Bulk mode exists because surveying a
// backlog was the one thing `show` could not do: sessions sweeping 25-28 saved
// prompts had to fall back to Read, which the guard then warned about once per
// file. `--all` and multiple paths make the supported route the cheap one.
// When a prompt was archived, and which came later where that is the same second:
// a name already in archived/ gets the next number.
function archivedPrompts(folder, pattern) {
  let names = [];
  try { names = readdirSync(folder); } catch { return []; }
  return names.map(name => ({ name, match: pattern.exec(name) })).filter(entry => entry.match).map(({ name, match }) => {
    const file = path.join(folder, name);
    const fm = parseSimpleFrontmatter(extractFrontmatter(readFileSync(file, 'utf8')).frontmatter ?? '');
    return { file, context: asString(fm.context), type: asString(fm.type), updated: Date.parse(asString(fm.updated) ?? '') || 0, copy: Number(match[1] ?? 0) };
  }).filter(entry => entry.type === 'prompt').sort((a, b) => b.updated - a.updated || b.copy - a.copy);
}

// A name saved more than once leaves `name.md`, `name-2.md`, … in the archive,
// and the plain name is the oldest of them. Asked for by name, show the newest
// and say where the others are. `context` tells another copy of this prompt from
// one saved under the name `name-2`. A path always means that file.
function newestSavedAs(file, input, config) {
  if (!file || /[\\/]/.test(input) || !isArchivedPath(toRepoPath(file, config.repoRoot), config)) return file;
  const name = path.basename(file, '.md');
  const copies = archivedPrompts(path.dirname(file), new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-(\\d+))?\\.md$`));
  const own = copies.find(copy => copy.file === file);
  const same = copies.filter(copy => copy.context === own?.context);
  if (same.length < 2) return file;
  process.stderr.write(dim(`${same.length} archived prompts were saved as ${name}; this is the newest. Earlier: ${same.slice(1).map(copy => toRepoPath(copy.file, config.repoRoot)).join(', ')}\n`));
  return same[0].file;
}

function lastArchivedHandoff(config) {
  const [last] = archivedPrompts(path.join(promptDirectory(config), config.archiveDir), /^resume-.*?(?:-(\d+))?\.md$/);
  return last ? toRepoPath(last.file, config.repoRoot) : null;
}

function runPromptsShow(argv, config) {
  const all = argv.includes('--all');
  const limitIdx = argv.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number.parseInt(argv[limitIdx + 1], 10) : null;
  if (limitIdx >= 0 && (!Number.isInteger(limit) || limit < 1)) {
    die('--limit takes a positive integer.');
  }
  // Skip the value that belongs to --limit; it is not a prompt name. Guard the
  // absent case explicitly — limitIdx is -1 there, and -1 + 1 would drop argv[0].
  const limitValueIdx = limitIdx >= 0 ? limitIdx + 1 : -1;
  const inputs = argv.filter((a, i) => !a.startsWith('-') && i !== limitValueIdx);

  if (!inputs.length && !all) {
    die('Usage: runlist prompts show <file-or-slug>...\n       runlist prompts show --all [--limit N]   # peek the whole pending queue');
  }
  if (inputs.length && all) die('Pass either prompt names or --all, not both.');

  let targets;
  let familyIndex = null;
  if (all) {
    familyIndex = livePromptIndex(config);
    const queue = pendingPromptsOldestFirst(config, familyIndex);
    if (!queue.length) die('No pending prompts.');
    targets = queue.filter(entry => entry.abs).map(entry => entry.abs);
  } else {
    targets = inputs.map(input => newestSavedAs(resolvePromptInput(input, config), input, config));
  }
  const total = targets.length;
  if (limit !== null) targets = targets.slice(0, limit);

  // Single-target output is unchanged: bare body on stdout, one dim header on
  // stderr. Only a multi-target sweep adds separators, so scripts piping one
  // prompt keep working.
  const multi = targets.length > 1;
  let shown = 0;
  for (const filePath of targets) {
    const prompt = readPromptForShow(filePath, config, { strict: !all && !multi });
    if (!prompt) continue;
    const { repoPath, body, status } = prompt;
    const origin = promptOrigin(readPromptHeader(filePath));
    const about = savedHere(origin, config) ? status : `${status}; ${originLabel(origin, config)}`;
    if (multi) {
      if (shown > 0) process.stdout.write('\n');
      process.stdout.write(dim(`──── ${repoPath} [${about}] ────\n`));
    } else {
      const hint = status === 'archived' || isArchivedPath(repoPath, config) ? 'archived prompt' : `\`runlist use ${repoPath}\` to consume`;
      process.stderr.write(dim(`${repoPath} [${about}] — read-only peek; ${hint}\n`));
    }
    if (path.basename(repoPath).startsWith('resume-')) familyIndex ??= livePromptIndex(config);
    const displayedBody = body + childHandoffs(repoPath, config, familyIndex).notice;
    process.stdout.write(displayedBody);
    if (!displayedBody.endsWith('\n')) process.stdout.write('\n');
    shown++;
  }

  // Footer whenever the sweep showed more than one OR hid some: a truncated
  // --limit 1 collapses to single-prompt formatting, and silently dropping the
  // rest would read as "that's the whole queue".
  const truncated = total > targets.length;
  if (multi || truncated) {
    const suffix = truncated ? ` of ${total} (use --limit to change)` : '';
    process.stderr.write(dim(`\n${shown} prompt${shown === 1 ? '' : 's'}${suffix} — read-only peek; \`runlist use <file>\` to consume one\n`));
  }
}

function runPromptsArchive(argv, config, opts = {}) {
  const input = argv.find(a => !a.startsWith('-'));
  if (!input) die('Usage: runlist prompts archive <file-or-slug>');
  const noIndex = argv.includes('--no-index') || opts.noIndex;
  const showFiles = argv.includes('--show-files') || opts.showFiles;
  const filePath = resolvePromptInput(input, config);

  const raw = readFileSync(filePath, 'utf8');
  const { frontmatter } = extractFrontmatter(raw);
  const parsed = parseSimpleFrontmatter(frontmatter);
  if (asString(parsed.type) !== 'prompt') {
    die(`Not a prompt: ${toRepoPath(filePath, config.repoRoot)}`);
  }

  runArchive([filePath], config, { ...opts, noIndex, showFiles });
}

async function runPromptsNew(argv, config, opts = {}) {
  if (!argv[0] || argv[0].startsWith('-')) {
    die('Usage: runlist prompts new <slug> [body]\n       body: inline text | piped stdin (auto) | "@path" (file) | --body "..."');
  }
  return runNew(['prompt', ...argv], config, opts);
}

