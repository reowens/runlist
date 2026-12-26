import { readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { asString, toRepoPath, die, warn, isArchivedPath, resolveRefPath, nowIso, shellQuote } from './util.mjs';
import { buildIndex, resolveDocArg } from './index.mjs';
import { preparePromptDocument, promptDirectory, runNew, readBodyInput, refuseFileNameBody, readPipedBodyInput, slugify, unconfiguredPromptHint } from './new.mjs';
import { assertPlanArchivable, ensurePlanCompletionBeforeRelease, planHasPendingCompletion, renderLifecycleMutation, runSet } from './lifecycle.mjs';
import { green, dim, yellow } from './color.mjs';
import { handoffNotDoneLine, recordPendingHandoff, runBatonDone } from './handoff-record.mjs';
import { authorizeManagedDestination, authorizeManagedSource } from './managed-path.mjs';
import { mutateFileSet } from './atomic-mutation.mjs';
import { assertPlanMutationAuthorized, authoritativeSessionId, listOwnedPlans, readPlanOwnership } from './pickup.mjs';
import { builtinHandoffTemplate, parentPromptName } from './prompt-handoff.mjs';
import { handoffPlan, readDraft, removeDraft, renderResumeTemplate, writeDraft } from './handoff-draft.mjs';
import { promptSavedAt } from './status-metadata.mjs';
import { readTemplateStore, templateFile } from './template-store.mjs';
import { keptInWorktreeLine, originLabel, promptOrigin, savedHere } from './worktree-handoffs.mjs';
import { isGitIgnored, gitCommitPaths, literalGitPathspec } from './git.mjs';
import { keepsOneHandoff, saveSingleHandoff } from './single-handoff.mjs';
import { keepWithinLimit, limitLines } from './prompt-limit.mjs';
import { assertPublishedPromptFolder, carriedOnto, carryLegacyPrompts, existsAfterCarry, isHandoffsMode, planHandoffsConfig, publishHandoffsConfig, readsAsHandoffsOnly } from './handoffs-mode.mjs';

// `runlist baton` is the one-command handoff: save the resume prompt AND release
// the plan in a single atomic-ish verb. It exists because the three-step skill
// version ("save prompt, pick a status, commit") kept expanding in practice —
// sessions turned closeout into repo triage, forgot the prompt body, or got
// tangled in what to commit. Baton does exactly one plan, one prompt, one
// status flip, and then *tells* the agent the exact commit command.

export function findOwnedPlan(config, index = null) {
  const idx = index ?? buildIndex(config);
  const inSession = idx.docs.filter(d => d.type === 'plan' && d.status === 'in-session');
  let records = [];
  try { records = listOwnedPlans(config, authoritativeSessionId()); } catch { return { plan: null, via: null, inSession }; }
  const owned = records.map(record => inSession.find(doc => doc.path === record.plan)).filter(Boolean);
  const clean = (records.diagnostics?.length ?? 0) === 0;
  return { plan: clean && owned.length === 1 ? owned[0] : null, via: clean && owned.length === 1 ? 'ownership' : null, inSession, owned, diagnostics: records.diagnostics ?? [] };
}

// One line that says what is missing, then one example. Baton never drafts the
// resume itself: the session that did the work is the only one that knows the
// next decision, and a prompt assembled from frontmatter reads like a handoff
// while carrying nothing the plan doesn't already say.
// The three forms are listed because this is the message a bare `runlist baton`
// prints, and an agent unsure of the shape should be able to act on it without
// a trip through --help.
const BODY_USAGE = `Nothing saved: baton needs the resume you wrote, passed as @<file> or - (stdin).
  runlist baton --start [<plan-file>|<slug>] # write a draft to fill in, and print the command that saves it
  runlist baton @<draft-file>               # hand off the plan this session owns
  runlist baton <plan-file> @<draft-file>   # hand off a named plan
  runlist baton <slug> @<draft-file>        # no plan: save resume-<slug>, change nothing else`;
// Where planning is off (or there is no config yet) a name is the only form.
const HANDOFFS_BODY_USAGE = `Nothing saved: baton needs the resume you wrote, passed as @<file> or - (stdin).
  runlist baton --start <slug>              # write a draft to fill in, and print the command that saves it
  runlist baton <slug> @<draft-file>        # saves resume-<slug>; pick a short slug naming the work`;

// A handoff that lands beside a pending one leaves two prompts for the same
// work, and the next session picks whichever sorts first. Baton used to step to
// `resume-<x>-2` silently; it now refuses and names what is waiting, so the
// older prompt is consumed or archived on purpose. Plan mode also catches a
// pending prompt under a different name that links the same plan.
function pendingHandoffs(promptPath, planPath, config) {
  const found = new Set();
  if (existsSync(promptPath)) found.add(toRepoPath(promptPath, config.repoRoot));
  if (planPath) {
    const planReal = realpathSync(planPath);
    const index = buildIndex(config, { fast: true, invokeHooks: false });
    for (const doc of index.docs) {
      if (doc.type !== 'prompt' || doc.status === 'archived' || isArchivedPath(doc.path, config)) continue;
      const abs = path.resolve(config.repoRoot, doc.path);
      let planRef;
      try {
        const source = readFileSync(abs, 'utf8');
        // One from another checkout is that checkout's, whatever plan it is about.
        if (!savedHere(promptOrigin(source), config)) continue;
        planRef = asString(parseSimpleFrontmatter(extractFrontmatter(source).frontmatter).plan);
      } catch { continue; }
      const linked = planRef ? resolveRefPath(planRef, path.dirname(abs), config.repoRoot) : null;
      try { if (linked && realpathSync(linked) === planReal) found.add(doc.path); }
      catch { /* stale plan link is not evidence this prompt belongs to the plan */ }
    }
  }
  return [...found];
}

// A handoff saved by name has no `plan:` field, which would make resuming it
// claim the plan. It says its plan in its text instead, and that is read here,
// so a second name for the same work does not leave two handoffs waiting. Only
// the prompt folder is read: a save by name never builds the index.
function handoffsAbout(plan, config) {
  const folder = promptDirectory(config);
  if (!plan || !existsSync(folder)) return [];
  const found = [];
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md') || /^(?:subagent|agent|session)-/.test(entry.name)) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const repoPath = toRepoPath(file, config.repoRoot);
    if (isArchivedPath(repoPath, config)) continue;
    let source;
    let fm;
    let text;
    try {
      source = readFileSync(file, 'utf8');
      const split = extractFrontmatter(source);
      fm = parseSimpleFrontmatter(split.frontmatter);
      text = split.body;
    } catch { continue; }
    if (asString(fm.type) !== 'prompt' || asString(fm.status) !== 'pending' || asString(fm.parent_prompt)) continue;
    if (!savedHere(promptOrigin(source), config)) continue;
    const linked = asString(fm.plan);
    if (planAbout(linked, text, path.dirname(file), config) === plan) found.push({ repoPath, linked: Boolean(linked) });
  }
  return found.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

function planAbout(linked, text, folder, config) {
  if (!linked) return handoffPlan(text, folder, config);
  const file = resolveRefPath(linked, folder, config.repoRoot);
  return file && existsSync(file) ? toRepoPath(file, config.repoRoot) : null;
}

function refuseSamePlan(matches, plan) {
  const [first] = matches;
  const name = path.basename(first.repoPath, '.md');
  const target = first.linked ? plan : name.replace(/^resume-/, '');
  die(`Nothing saved: a handoff for ${plan} is already pending:\n${matches.map(item => `  ${item.repoPath}`).join('\n')}\n`
    + `Read it with \`runlist prompts show ${name}\`. For the same work, carry over what is still open and refresh it: \`runlist baton ${shellQuote(target)} @<draft-file> --replace\`.\n`
    + 'For other work on that plan, save under a name of its own with `--separate`.');
}

function refusePendingHandoff(pending) {
  const lines = pending.map(p => `  ${p}`).join('\n');
  const slug = path.basename(pending[0], '.md');
  die(`Nothing saved: a handoff for this is already pending:\n${lines}\nInspect it with \`runlist prompts show ${slug}\`. If it is current, keep it and do not hand off again. If it is stale, re-run baton with \`--replace\` to preserve the old handoff under archived/.`);
}

// `projection` is a carry not yet made (src/handoffs-mode.mjs): its targets
// count as taken, and the folder may not exist yet to authorize against.
function archivedCopyPath(promptPath, config, projection = null) {
  const dir = path.join(path.dirname(promptPath), config.archiveDir);
  const ext = path.extname(promptPath);
  const stem = path.basename(promptPath, ext);
  let candidate = path.join(dir, `${stem}${ext}`);
  for (let n = 2; existsAfterCarry(projection, candidate); n++) candidate = path.join(dir, `${stem}-${n}${ext}`);
  return projection ? candidate : authorizeManagedDestination(candidate, config, { kind: 'Baton replacement archive' }).path;
}

function commitCommand(config, message, paths) {
  if (typeof config.hooks.batonCommitCommand === 'function') {
    try {
      const custom = config.hooks.batonCommitCommand(message, [...paths]);
      if (custom && !Array.isArray(custom) && typeof custom.notice === 'string' && custom.notice.trim()
        && Object.keys(custom).length === 1) return { notice: custom.notice };
      if (!Array.isArray(custom) || custom.length === 0 || !custom.every(part => typeof part === 'string' && part.length > 0)) {
        throw new Error('return a nonempty string argv array or { notice: "why no commit is suggested" }');
      }
      return custom.map(shellQuote).join(' ');
    } catch (err) {
      return { notice: `Commit guidance unavailable: batonCommitCommand failed (${err.message}). Inspect the repository's commit policy before committing; the handoff is saved.` };
    }
  }
  const files = gitCommitPaths(paths, config.repoRoot);
  if (!files.paths.length) return null;
  // Keep ordinary command output stable, while protecting filenames that Git
  // would otherwise interpret as pathspec magic (shell quoting is not enough).
  const pathspec = file => /[*?[\\]/.test(file) || file.startsWith(':') ? literalGitPathspec(file) : file;
  const command = ['git', 'commit', '-m', message, '--', ...files.paths.map(pathspec)].map(shellQuote).join(' ');
  if (!files.add.length) return command;
  return `${['git', 'add', '--', ...files.add.map(pathspec)].map(shellQuote).join(' ')} && ${command}`;
}

// With no plan named, --done finds this session's record; a named plan is
// echoed back so the command works from any session.
function explicitPlanDone(planArg, record) {
  return planArg ? `runlist baton --done ${shellQuote(record.plan)}` : 'runlist baton --done';
}

// Is this positional a filesystem reference (must resolve, typos die) or a
// bare word (may be a plan slug, may be a brand-new handoff name)?
function looksLikePath(arg) {
  return arg.includes('/') || arg.endsWith('.md');
}

function resolveHandoffTarget(planArg, config) {
  let planPath = null;
  let promptSlug = null;
  if (planArg) {
    if (looksLikePath(planArg)) {
      planPath = resolveDocArg(planArg, config); // typos die loudly — a mistyped path must not silently become a prompt name
    } else {
      // Bare word: a plan slug if it resolves to a plan, else a handoff name.
      const resolved = resolveDocArg(planArg, config, { dieOnMiss: false });
      let resolvedType = null;
      if (resolved) {
        try {
          const { frontmatter: fmProbe } = extractFrontmatter(readFileSync(resolved, 'utf8'));
          resolvedType = fmProbe ? asString(parseSimpleFrontmatter(fmProbe).type) : null;
        } catch { resolvedType = null; }
      }
      if (resolved && resolvedType === 'plan') planPath = resolved;
      else promptSlug = planArg;
    }
  } else {
    const owned = findOwnedPlan(config);
    if (owned.plan) {
      planPath = path.resolve(config.repoRoot, owned.plan.path);
    } else if (owned.owned?.length > 1) {
      die(`Multiple plans are owned by this session; pass one explicitly:\n${owned.owned.map(d => '  runlist baton ' + d.path + ' @<draft-file>').join('\n')}`);
    } else if (isHandoffsMode(config) || !config.configFound) {
      // No plans here: the only thing missing is a name, which the session picks.
      die('Baton needs a short name for the handoff — a few words naming the work:\n  runlist baton <slug> @<draft-file>      # saves resume-<slug>');
    } else {
      const diagnostics = owned.diagnostics?.length ? `\nIgnored ownership records:\n${owned.diagnostics.map(d => `  ${d}`).join('\n')}` : '';
      die(`No valid in-session plan is owned by this session, so baton needs a name for the resume prompt:\n  runlist baton <slug> @<draft-file>      # saves resume-<slug>, touches nothing else\nHanding off a specific plan? runlist baton <plan-file> @<draft-file>${diagnostics}`);
    }
  }
  return { planPath, promptSlug };
}

// `--start`: a draft from the project's template, with the plan filled in and
// the handoff it refreshes, if one waits, at the end. It changes nothing in the
// project, so a session that stops here leaves nothing behind.
function startHandoff(planArg, config, { json }) {
  const { planPath, promptSlug } = resolveHandoffTarget(planArg, config);
  let plan = planPath ? toRepoPath(planPath, config.repoRoot) : null;
  const name = `resume-${slugify(planPath ? path.basename(planPath, '.md') : promptSlug).replace(/^resume-/, '')}`;
  const same = toRepoPath(path.join(promptDirectory(config), `${name}.md`), config.repoRoot);
  const waiting = existsSync(path.resolve(config.repoRoot, same)) ? [same] : plan ? handoffsAbout(plan, config).map(item => item.repoPath) : [];
  let older = null;
  if (waiting.length === 1) {
    const file = path.resolve(config.repoRoot, waiting[0]);
    const source = readFileSync(file, 'utf8');
    if (!savedHere(promptOrigin(source), config)) die(`A handoff named ${name} is waiting from another checkout of this project (${originLabel(promptOrigin(source), config)}). Choose another name.`);
    const { frontmatter, body } = extractFrontmatter(source);
    const fm = parseSimpleFrontmatter(frontmatter);
    const savedAt = promptSavedAt({ created: asString(fm.created), updated: asString(fm.updated) });
    // One linked to its plan is refreshed by the plan, never by name.
    if (asString(fm.plan)) plan ??= planAbout(asString(fm.plan), body, path.dirname(file), config);
    older = { path: waiting[0], name: path.basename(waiting[0], '.md'), body, saved: savedAt ? `saved ${savedAt.slice(0, 10)}` : 'save date unknown' };
  }
  let nextStep = null;
  if (plan) {
    try { nextStep = asString(parseSimpleFrontmatter(extractFrontmatter(readFileSync(path.resolve(config.repoRoot, plan), 'utf8')).frontmatter).next_step); }
    catch { /* the draft asks for the next move either way */ }
  }
  const planning = Boolean(plan) || (config.configFound && !readsAsHandoffsOnly(config));
  const override = readTemplateStore(config).data.templates['handoff:resume']?.source;
  const template = renderResumeTemplate(override ?? builtinHandoffTemplate('handoff:resume', { planning }), { plan, nextStep });
  const file = writeDraft(template, config, { older });
  const member = process.env.RUNLIST_WORKSPACE_MEMBER;
  const save = ['runlist baton', member ? `--repo ${shellQuote(member)}` : null, planArg ? shellQuote(plan ?? promptSlug) : null, shellQuote(`@${file}`), older ? '--replace' : null].filter(Boolean).join(' ');
  if (json) {
    process.stdout.write(`${JSON.stringify({ operation: 'baton-start', draft: file, plan, refreshes: older?.path ?? null, waiting, save }, null, 2)}\n`);
    return;
  }
  const lines = [`Draft: ${file}`];
  if (plan) lines.push(`Plan: ${plan}${nextStep ? ', with its next step' : ''}, filled in.`);
  if (older) lines.push(`This refreshes ${older.name}, ${older.saved}. Its text is at the end of the draft: carry over what still holds, then delete the marked line and everything after it.`);
  if (waiting.length > 1) lines.push(`${waiting.length} handoffs are waiting for this plan:\n${waiting.map(item => `  ${item}`).join('\n')}\nTo refresh one of them, start again with its name: runlist baton --start <slug>`);
  lines.push('Fill in every part of the file, then save it (nothing is saved yet):', `  ${save}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

export async function runBaton(argv, config, opts = {}) {
  const { dryRun } = opts;
  const json = argv.includes('--json');

  let status = 'active';
  let statusFlag = false;
  let note = null;
  let bodyFlag = null;
  let force = false;
  let replace = false;
  let done = false;
  let subagent = false;
  let parentPrompt = null;
  let template = false;
  let start = false;
  let separate = false;
  let nextStep = null;
  let currentState = null;
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--status' && argv[i + 1]) { status = argv[++i]; statusFlag = true; continue; }
    if (a === '--note' && argv[i + 1]) { note = argv[++i]; continue; }
    if ((a === '--body' || a === '--message') && argv[i + 1]) { bodyFlag = argv[++i]; continue; }
    if (a === '--force') { force = true; continue; }
    if (a === '--replace') { replace = true; continue; }
    if (a === '--done') { done = true; continue; }
    if (a === '--next-step' || a === '--current-state') {
      if (i + 1 >= argv.length) die(`${a} needs a value: runlist baton --done [<plan-file>] ${a} "<text>"`);
      if (a === '--next-step') nextStep = argv[++i]; else currentState = argv[++i];
      continue;
    }
    if (a === '--subagent') { subagent = true; continue; }
    if (a === '--template') { template = true; continue; }
    if (a === '--start') { start = true; continue; }
    if (a === '--separate') { separate = true; continue; }
    if (a === '--parent') {
      const value = argv[++i];
      try { parentPrompt = parentPromptName(value); }
      catch { die('--parent requires a resume prompt name, e.g. --parent resume-session-name.'); }
      continue;
    }
    if (a === '--json') continue;
    if (!a.startsWith('-') || a === '-' || a.startsWith('@')) { positionals.push(a); continue; }
    die(`Unknown flag for \`runlist baton\`: ${a}`);
  }
  if (parentPrompt && !subagent) die('--parent requires --subagent.');
  for (const [flag, value] of [['--next-step', nextStep], ['--current-state', currentState]]) {
    if (value !== null && !done) die(`${flag} only goes with --done: save the prompt first, then run \`runlist baton --done [<plan-file>] ${flag} "<text>"\`.`);
  }
  if (separate && replace) die('--separate saves other work beside a waiting handoff and --replace refreshes one; pass one of them.');
  if (template) {
    if (start || separate || done || replace || force || statusFlag || note !== null || positionals.length || bodyFlag !== null) {
      die('Use `runlist baton --template` or `runlist baton --subagent --template [--parent resume-name]` to print a draft without saving.');
    }
    if (subagent && !parentPrompt && process.env.RUNLIST_PARENT_PROMPT) parentPrompt = parentPromptName(process.env.RUNLIST_PARENT_PROMPT);
    const name = subagent ? 'subagent' : 'resume';
    const key = `handoff:${name}`;
    const override = config ? readTemplateStore(config).data.templates[key]?.source : null;
    const source = override ?? builtinHandoffTemplate(key, { planning: !readsAsHandoffsOnly(config) });
    const draft = subagent ? source.replaceAll('{{parent_prompt}}', parentPrompt ?? '<resume-parent-name>') : renderResumeTemplate(source);
    process.stdout.write(json ? JSON.stringify({ operation: 'baton-template', name, origin: override ? templateFile : 'Built-in', parentPrompt, template: draft }, null, 2) + '\n' : draft);
    return;
  }

  let planArg = null;
  let bodyArg = null;
  for (const p of positionals) {
    if (p === '-' || p.startsWith('@')) { bodyArg = p; continue; }
    if (!planArg) { planArg = p; continue; }
    if (bodyArg === null) bodyArg = p; // trailing inline body
  }

  if (start) {
    if (subagent) die('--start writes a parent handoff. For a child: `runlist baton --subagent --template --parent resume-<name>`.');
    if (done || replace || separate || force || statusFlag || note !== null || bodyArg !== null || bodyFlag !== null) {
      die('Use `runlist baton --start [<plan-file>|<slug>]` alone: it writes a draft and prints the command that saves it.');
    }
    return startHandoff(planArg, config, { json });
  }

  // The second half of a plan handoff: the prompt is already saved, and this
  // confirms the plan was brought up to date after it (src/handoff-record.mjs).
  if (done) {
    if (bodyArg !== null || bodyFlag !== null) die('`runlist baton --done` takes no prompt body; the prompt was saved by the first baton call.');
    if (isHandoffsMode(config)) die('Nothing to confirm: planning is off in this project, so the prompt baton saved is the whole handoff.');
    return runBatonDone(planArg, config, { json, dryRun, nextStep, currentState });
  }

  // Body FIRST — it's the common failure (`new prompt` without a body was the
  // top real-world baton error), and nothing must mutate before it's secured.
  let body = null;
  if (bodyFlag !== null) body = bodyFlag;
  else if (bodyArg !== null) {
    refuseFileNameBody(bodyArg, `runlist baton ${planArg}`);
    body = readBodyInput(bodyArg);
  }
  else {
    // Auto-consume piped/redirected stdin, same probe as `runlist new`.
    body = readPipedBodyInput();
  }
  if (!body || !body.trim()) die(isHandoffsMode(config) || !config.configFound ? HANDOFFS_BODY_USAGE : BODY_USAGE);
  const started = readDraft(bodyArg, body);
  if (started?.problem) die(`Nothing saved: ${started.problem}. Then run the same command.`);
  if (started) body = started.text;
  const draft = extractFrontmatter(body);
  const draftFm = parseSimpleFrontmatter(draft.frontmatter);
  if (!subagent && asString(draftFm.parent_prompt)) die('parent_prompt requires --subagent; a resume handoff cannot be its own child.');
  if (subagent && !parentPrompt) {
    const draftParent = asString(draftFm.parent_prompt);
    if (draftParent) parentPrompt = parentPromptName(draftParent);
  }

  // Resolve what's being handed off. Two modes:
  //   plan mode — a plan is released alongside the prompt (one status flip).
  //   slug mode — no plan involved: "save a resume prompt for what I'm doing
  //   right now". The hallmark use ("update the docs and save a resume prompt
  //   for this") must work mid-anything, claimed plan or not — baton does
  //   nothing but save the prompt in this mode.
  let { planPath, promptSlug } = resolveHandoffTarget(planArg, config);

  const nameBase = slugify(planPath ? path.basename(planPath, '.md') : promptSlug);
  const handoffPrefix = subagent ? 'subagent-' : 'resume-';
  const recognizedPrefix = /^(resume-|subagent-)/.exec(nameBase)?.[0];
  if (recognizedPrefix && recognizedPrefix !== handoffPrefix) {
    die(`Nothing saved: ${nameBase} conflicts with ${subagent ? '--subagent' : 'the parent handoff default'}. Use an unprefixed name or ${handoffPrefix}<name>${subagent ? ', or omit --subagent for a parent handoff' : ', or pass --subagent for a child handoff'}.`);
  }
  const unprefixed = recognizedPrefix ? nameBase.slice(handoffPrefix.length) : nameBase;
  if (!unprefixed || /^(resume-|subagent-)/.test(unprefixed)) {
    die('Nothing saved: use a nonempty handoff name with at most one resume- or subagent- prefix.');
  }
  const slugBase = `${handoffPrefix}${unprefixed}`;
  let replacement = null;
  let alternatePromptPath = null;
  // With a carry planned but not made (`projection`), the check runs against
  // docs/prompts/ as the carry will leave it, so a refusal comes before
  // anything moves and dry-run answers as apply will.
  const resolvePending = (projection = null) => {
    const target = projection ? { filePath: path.join(projection.promptDir, `${slugBase}.md`) } : preparePromptDocument(slugBase, body, config, { dryRun: true });
    const carriedHere = projection ? carriedOnto(projection, target.filePath) : null;
    const pending = !projection ? pendingHandoffs(target.filePath, separate ? null : planPath, config)
      : carriedHere ? [carriedHere.from] : existsSync(target.filePath) ? [toRepoPath(target.filePath, config.repoRoot)] : [];
    if (planPath) {
      const alternateSlug = `${subagent ? 'resume-' : 'subagent-'}${unprefixed}`;
      alternatePromptPath = preparePromptDocument(alternateSlug, body, config, { dryRun: true }).filePath;
      if (existsSync(alternatePromptPath)) {
        const alternate = toRepoPath(alternatePromptPath, config.repoRoot);
        if (!pending.includes(alternate)) pending.push(alternate);
      }
    }
    // Another worktree's handoff is never this one's to replace, whatever its name.
    for (const candidate of carriedHere ? [] : pending) {
      const origin = promptOrigin(readFileSync(path.resolve(config.repoRoot, candidate), 'utf8'));
      if (savedHere(origin, config)) continue;
      die(`Nothing saved: a handoff named ${path.basename(candidate, '.md')} is waiting from another checkout of this project (${originLabel(origin, config)}). ${planPath
        ? `Do not replace it. Read it with \`runlist prompts show ${candidate}\`, and ask the user whether to pick it up or archive it first.` : 'Choose another name.'}`);
    }
    // Nothing by that name or link: is one waiting that says it is about this plan?
    if (!pending.length && !separate && !subagent && !projection && config.configFound && !isHandoffsMode(config)) {
      const about = repoPath ?? planAbout(asString(draftFm.plan), draft.body, path.dirname(target.filePath), config);
      const matches = handoffsAbout(about, config);
      if (matches.length && (!replace || matches.length > 1)) refuseSamePlan(matches, about);
      pending.push(...matches.map(item => item.repoPath));
    }
    if (!replace) {
      if (pending.length) refusePendingHandoff(pending);
      return;
    }
    if (pending.length !== 1) {
      const detail = pending.length ? `Found ${pending.length}:\n${pending.map(p => `  ${p}`).join('\n')}` : 'No pending handoff matches this work.';
      die(`Nothing replaced: --replace requires exactly one pending handoff. ${detail}`);
    }
    const oldRepoPath = carriedHere ? carriedHere.to : pending[0];
    if (subagent && /^resume-/i.test(path.basename(oldRepoPath))) {
      die(`Nothing replaced: ${oldRepoPath} is a parent handoff. Inspect it with \`runlist prompts show ${path.basename(oldRepoPath, '.md')}\`; use a separate task slug for the child handoff, or omit --subagent to refresh the parent handoff.`);
    }
    const oldPath = carriedHere ? carriedHere.target : authorizeManagedSource(path.resolve(config.repoRoot, oldRepoPath), config, { kind: 'Baton replacement source' }).path;
    const oldRaw = carriedHere ? carriedHere.expectedSource : readFileSync(oldPath, 'utf8');
    const { frontmatter, body: oldBody } = extractFrontmatter(oldRaw);
    const fm = parseSimpleFrontmatter(frontmatter);
    if (asString(fm.type) !== 'prompt' || asString(fm.status) !== 'pending') {
      die(`Nothing replaced: ${oldRepoPath} is not a pending prompt.`);
    }
    const priorPlanRef = asString(fm.plan);
    const priorPlanPath = priorPlanRef ? resolveRefPath(priorPlanRef, path.dirname(oldPath), config.repoRoot) : null;
    if (!planPath && priorPlanRef) {
      die(`Nothing replaced: ${oldRepoPath} links a plan (${priorPlanRef}). Use \`runlist baton <plan-file> @<draft-file> --replace\` so the plan link and release stay together.`);
    }
    const priorParent = asString(fm.parent_prompt);
    parentPrompt ??= priorParent;
    replacement = {
      oldPath, oldRepoPath, oldRaw, priorParent,
      archivedPath: archivedCopyPath(oldPath, config, projection),
      alreadyCurrent: oldBody.trim() === draft.body.trim()
        && Object.entries(draftFm).every(([key, value]) => key === 'parent_prompt' || JSON.stringify(fm[key]) === JSON.stringify(value))
        && (priorParent ?? null) === parentPrompt
        && (!planPath || (priorPlanPath && path.resolve(priorPlanPath) === path.resolve(planPath))),
      created: asString(fm.created) ?? null,
      canonicalPath: target.filePath,
    };
  };

  // Zero setup: a prompt saved in a repository with no config creates the
  // handoffs-only config first (src/handoffs-mode.mjs). Prompts an older
  // version saved in the root prompts/ move to docs/prompts/ first. Every check
  // that can refuse the save runs against docs/prompts/ as that carry leaves
  // it, before anything moves or is written, and dry-run stops at the same
  // point. Plan mode is left alone: a plan saved before setup belongs to
  // `runlist setup`.
  let handoffsCreated = null;
  let handoffsLine = null;
  if (!planPath && !config.configFound) {
    const quiet = { write() {} };
    const setup = await planHandoffsConfig(process.cwd(), config, { dryRun, out: json ? quiet : process.stderr });
    if (setup.previewStopped) {
      const result = { operation: 'baton', parentPrompt, dryRun: true, disposition: 'would-change', wouldChange: true, mode: 'slug', status: null,
        repositoryFiles: [], sessionFiles: [], generatedFiles: [], deferredGeneratedFiles: [], prompt: null, plan: null, planMovement: null,
        replacement: null, claimRelease: null, handoffDone: true, savedPrompt: null, handoffsSetup: null, pendingRecovery: true };
      if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return result;
    }
    config = setup.config;
    resolvePending(setup);
    await carryLegacyPrompts(setup, { dryRun, out: json ? quiet : process.stderr });
    handoffsCreated = setup.created;
    if (dryRun) {
      handoffsLine = setup.dryRunLine;
      if (handoffsLine && !json) process.stderr.write(`${handoffsLine}\n`);
      const prompt = replacement?.oldRepoPath ?? path.posix.join(setup.promptRoot, `${slugBase}.md`);
      const archivedPrompt = replacement && !replacement.alreadyCurrent ? toRepoPath(replacement.archivedPath, config.repoRoot) : null;
      const result = { operation: 'baton', parentPrompt, dryRun: true, disposition: replacement?.alreadyCurrent ? 'already-current' : 'would-change', wouldChange: true, mode: 'slug', status: null,
        repositoryFiles: [], sessionFiles: [prompt, ...(archivedPrompt ? [archivedPrompt] : [])], generatedFiles: [], deferredGeneratedFiles: [], prompt, plan: null, planMovement: null,
        replacement: replacement ? { previousPrompt: replacement.oldRepoPath, archivedPrompt, pendingPrompt: prompt, alreadyCurrent: replacement.alreadyCurrent } : null,
        claimRelease: null, handoffDone: true, savedPrompt: path.basename(prompt, '.md'), handoffsSetup: handoffsCreated };
      if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      else {
        if (archivedPrompt) process.stderr.write(`${dim('[dry-run]')} Would preserve old handoff: ${replacement.oldRepoPath} → ${archivedPrompt}\n`);
        process.stderr.write(`${dim('[dry-run]')} Would ${replacement ? (replacement.alreadyCurrent ? 'keep' : 'replace') : 'create'}: ${prompt}\n`);
      }
      return result;
    }
    if (!setup.legacy) {
      const published = await publishHandoffsConfig(setup, { testHooks: opts.testHooks });
      config = published.config;
      assertPublishedPromptFolder(setup, published, promptDirectory(config));
      handoffsCreated = published.created;
      handoffsLine = published.line;
    }
    // The carry is made: check again against the files themselves below.
    replacement = null;
  }

  // One handoff kept (src/single-handoff.mjs): which one this replaces is
  // decided inside that save, under its lock.
  const single = !planPath && !subagent && keepsOneHandoff(config);
  let repoPath = null;
  let oldStatus = null;
  let ownershipPath = null;
  let planGuard = null;
  let wouldReleaseClaim = false;
  if (planPath) {
    planPath = authorizeManagedSource(planPath, config, { kind: 'Baton plan source' }).path;
    repoPath = toRepoPath(planPath, config.repoRoot);
    const raw = readFileSync(planPath, 'utf8');
    const { frontmatter: fmRaw, body: planBody } = extractFrontmatter(raw);
    if (!fmRaw) {
      die(`${repoPath} has no frontmatter block — baton can't flip its status.\nFix the doc first (\`runlist bulk-tag ${repoPath} --type plan --status in-session\`), or save the prompt without a status flip: runlist baton ${path.basename(planPath, '.md')} @<draft-file>`);
    }
    const fm = parseSimpleFrontmatter(fmRaw);
    const docType = asString(fm.type);
    oldStatus = asString(fm.status) ?? 'unset';
    if (docType && docType !== 'plan') warn(`${repoPath} has type '${docType}', not 'plan'.`);

    // Validate the target status BEFORE creating the prompt so a bad --status
    // doesn't leave a half-done handoff.
    const validStatuses = config.typeStatuses?.get(docType ?? 'plan') ?? config.validStatuses;
    if (validStatuses && validStatuses.size > 0 && !validStatuses.has(status)) {
      die(`Invalid status \`${status}\` for type \`${docType ?? 'plan'}\`\nValid: ${[...validStatuses].join(', ')}`);
    }
    if (status === 'in-session') {
      die('`runlist baton --status in-session` contradicts baton release semantics. Choose active/paused/awaiting/partial/blocked.');
    }
    const sessionId = authoritativeSessionId();
    const ownership = assertPlanMutationAuthorized(repoPath, config, { sessionId, force });
    const ownedHere = ownership?.state === 'owned' && ownership.sessionId === sessionId;
    wouldReleaseClaim = ownership?.state === 'owned';
    // Baton's release only means something when there is a claim to release. A
    // plan that is neither in-session nor owned here carries a status someone
    // chose on purpose (`awaiting`, `blocked`, a repo's own `awaiting-testing`),
    // and flipping it to the default `active` as a side effect of saving a
    // prompt overwrites that reason — silently, since baton's headline is the
    // prompt it saved. That is not hypothetical: a prompt-refresh pass named a
    // plan slug, got a status flip it never asked for, and had to notice and
    // undo it. So the prompt still lands with its `plan:` link, and the plan's
    // status stays put unless the caller states the transition with --status.
    const currentStatus = asString(fm.status);
    if (!statusFlag && oldStatus !== 'in-session' && !ownedHere) {
      if (!currentStatus || (validStatuses?.size > 0 && !validStatuses.has(currentStatus))) {
        die(`${repoPath} is not in-session and its status (\`${oldStatus}\`) is not one baton can leave in place.\n`
          + `Say what it should become: runlist baton ${repoPath} @<draft-file> --status <status>\n`
          + `Or save the prompt without touching the plan: runlist baton ${path.basename(planPath, '.md')} @<draft-file>`);
      }
      status = currentStatus;
      planGuard = { path: planPath, expectedContent: raw };
      if (note) warn('--note ignored — the plan\'s status is unchanged, so there is no transition to record.');
    }
    if (status !== oldStatus && config.lifecycle.archiveStatuses.has(status)) {
      assertPlanArchivable(fm, planBody, repoPath, config);
    }
    // Before the plan-completion step: a refusal must leave nothing changed.
    resolvePending();
    // A status transition may file the plan at a new path. Refreshing the
    // prompt inside that transaction keeps its plan link valid even when its
    // body text happened to be identical to the previous handoff.
    if (replacement && status !== oldStatus) replacement.alreadyCurrent = false;
    ownershipPath = readPlanOwnership(repoPath, config)?.recordPath ?? null;
    if (!dryRun) ensurePlanCompletionBeforeRelease(repoPath, config, { testHooks: opts.testHooks });
    else if (planHasPendingCompletion(repoPath, config)) process.stderr.write(`${dim('[dry-run]')} Pending claim completion would block this release.\n`);
  } else {
    if (!single) resolvePending();
    // The skill's rule is "own an in-session plan → no slug"; a session that
    // picked a slug anyway is told its plan stays claimed. Child handoffs under
    // a parent's plan use a slug on purpose.
    if (!subagent && config.configFound && !isHandoffsMode(config)) {
      let owned = [];
      try { owned = listOwnedPlans(config, authoritativeSessionId()); } catch { /* unreadable claims: say nothing */ }
      if (owned.length) warn(`This session owns ${owned.map(record => record.plan).join(', ')}, which stays in-session: this saves ${slugBase} without handing ${owned.length === 1 ? 'it' : 'them'} off. To hand ${owned.length === 1 ? 'the plan' : 'a plan'} off with the prompt, run \`runlist baton ${owned.length === 1 ? '' : '<plan-file> '}@<draft-file>\` with no slug.`);
    }
    if (statusFlag) warn(`--status ignored — no plan involved in this handoff (saving the prompt only).`);
    if (note) warn(`--note ignored — no plan involved in this handoff (notes land in a plan's Version History).`);
  }

  if (subagent) {
    if (!parentPrompt && process.env.RUNLIST_PARENT_PROMPT) parentPrompt = parentPromptName(process.env.RUNLIST_PARENT_PROMPT);
    if (replacement && (replacement.priorParent ?? null) !== parentPrompt) replacement.alreadyCurrent = false;
    if (!parentPrompt) warn('Subagent handoff has no parent link. Pass --parent resume-name, include parent_prompt in the draft, or inherit RUNLIST_PARENT_PROMPT. Use `runlist prompts link <child> --parent <resume-name>` to repair an existing handoff.');
  }

  const preparedReplacement = prepared => {
    if (!replacement || replacement.alreadyCurrent) return { updates: [], creations: [], guards: [] };
    let archivedContent = renderLifecycleMutation(replacement.oldRaw,
      { status: 'archived', updated: nowIso() }, () => 'Archived.');
    if (repoPath) archivedContent = archivedContent.replace(/^plan:[ \t]*\S.*$/m, `plan: ${repoPath}`);
    return {
      updates: [{ path: replacement.oldPath, expectedContent: replacement.oldRaw, content: prepared.content }],
      creations: [{ path: replacement.archivedPath, content: archivedContent }],
      guards: path.resolve(replacement.canonicalPath) === path.resolve(replacement.oldPath)
        ? [] : [{ path: replacement.canonicalPath, absent: true }],
    };
  };
  if (dryRun && !json && replacement && !replacement.alreadyCurrent) {
    process.stdout.write(`${dim('[dry-run]')} Would preserve old handoff: ${replacement.oldRepoPath} → ${toRepoPath(replacement.archivedPath, config.repoRoot)}\n`);
  }

  // Plan mode publishes the already-stamped prompt, status/history update, and
  // ownership release in one transaction. Slug mode has no plan transaction.
  let createdSlug = null;
  let archiveResult = null;
  let statusChanged = false;
  let promptRepoPath = null;
  let newResult = null;
  let singleSave = null;
  const muted = [];
  const originalStdoutWrite = process.stdout.write;
  if (json) process.stdout.write = chunk => { muted.push(String(chunk)); return true; };
  try {
  if (single) {
    const saved = saveSingleHandoff({ name: slugBase, body, parentPrompt, sameContent: old => {
      const fm = parseSimpleFrontmatter(extractFrontmatter(old.source).frontmatter);
      return old.body.trim() === draft.body.trim() && Object.entries(draftFm).every(([key, value]) => JSON.stringify(fm[key]) === JSON.stringify(value));
    } }, config, { replace, separate, dryRun, testHooks: opts.testHooks });
    promptRepoPath = saved.path;
    createdSlug = path.basename(promptRepoPath, '.md');
    singleSave = saved;
    if (saved.replaced || saved.alreadyCurrent) {
      replacement = { oldRepoPath: saved.replaced?.from ?? saved.path, alreadyCurrent: saved.alreadyCurrent,
        archivedPath: saved.replaced ? path.resolve(config.repoRoot, saved.replaced.to) : null };
    }
    newResult = { sessionFiles: [promptRepoPath, ...(saved.replaced ? [saved.replaced.to] : [])] };
  } else if (!planPath) {
    const promptName = replacement ? path.basename(replacement.oldPath, '.md') : slugBase;
    const prepared = preparePromptDocument(promptName, body, config, { parentPrompt, created: replacement?.created, dryRun });
    if (replacement) {
      const mutation = preparedReplacement(prepared);
      if (!dryRun && !replacement.alreadyCurrent) mutateFileSet(mutation, { repoRoot: config.repoRoot, testHooks: opts.testHooks });
      newResult = { sessionFiles: [replacement.oldRepoPath, ...(replacement.alreadyCurrent ? [] : [toRepoPath(replacement.archivedPath, config.repoRoot)])] };
    } else {
      try {
        newResult = await runNew(['prompt', slugBase, '--body', body], config, { parentPrompt, dryRun, deferIndex: true, handoffsPlanned: true });
      } catch (err) {
        // Lost a race with another baton between the pending check and the write.
        if (/File already exists/.test(String(err?.message))) refusePendingHandoff([prepared.repoPath]);
        throw err;
      }
    }
    promptRepoPath = replacement?.oldRepoPath ?? prepared.repoPath;
    createdSlug = path.basename(promptRepoPath, '.md');
  } else {
    const promptName = replacement ? path.basename(replacement.oldPath, '.md') : slugBase;
    const prepared = preparePromptDocument(promptName, body, config, { plan: repoPath, parentPrompt, created: replacement?.created, dryRun });
    const mutation = preparedReplacement(prepared);
    const setArgs = [status, planPath];
    if (force) setArgs.push('--force');
    if (note && !planGuard) setArgs.push('--note', note);
    try {
      if (dryRun) process.stdout.write(`${dim('[dry-run]')} Would ${replacement ? (replacement.alreadyCurrent ? 'keep' : 'replace') : 'create'}: ${replacement?.oldRepoPath ?? prepared.repoPath}\n`);
      archiveResult = await runSet(setArgs, config, {
        dryRun,
        viaBaton: true,
        testHooks: opts.testHooks,
        additionalUpdates: dryRun ? [] : mutation.updates,
        creations: dryRun ? [] : replacement ? mutation.creations : [{ path: prepared.filePath, content: prepared.content }],
        guards: dryRun ? [] : [
          ...mutation.guards, ...(planGuard ? [planGuard] : []),
          ...(!replacement && alternatePromptPath ? [{ path: alternatePromptPath, absent: true }] : []),
        ],
        deferIndex: true,
      });
    } catch (err) {
      if (/Destination already exists|File already exists/.test(String(err?.message))) refusePendingHandoff([prepared.repoPath]);
      throw err;
    }
    promptRepoPath = replacement?.oldRepoPath ?? prepared.repoPath;
    createdSlug = path.basename(promptRepoPath, '.md');
    statusChanged = oldStatus !== status;
    if (!dryRun && !replacement) {
      try { config.hooks.onNew?.({ path: prepared.repoPath, status: 'pending', title: prepared.slug, type: 'prompt' }); }
      catch (err) { warn(`Hook 'onNew' threw: ${err.message}`); }
    }
  }
  } finally {
    if (json) process.stdout.write = originalStdoutWrite;
    // The config is written even when the save after it stops.
    if (handoffsLine && !createdSlug && !json) process.stderr.write(`${handoffsLine}\n`);
  }

  if (!dryRun && singleSave && !singleSave.alreadyCurrent) {
    try { config.hooks.onNew?.({ path: promptRepoPath, status: 'pending', title: createdSlug, type: 'prompt' }); }
    catch (err) { warn(`Hook 'onNew' threw: ${err.message}`); }
  } else if (!dryRun && replacement && !replacement.alreadyCurrent) {
    const archivedRepoPath = toRepoPath(replacement.archivedPath, config.repoRoot);
    try { config.hooks.onArchive?.({ path: archivedRepoPath, oldStatus: 'pending' }, { oldPath: replacement.oldRepoPath, newPath: archivedRepoPath }); }
    catch (err) { warn(`Hook 'onArchive' threw: ${err.message}`); }
    try { config.hooks.onNew?.({ path: replacement.oldRepoPath, status: 'pending', title: createdSlug, type: 'prompt' }); }
    catch (err) { warn(`Hook 'onNew' threw: ${err.message}`); }
  }

  // More waiting than the project's limit: a limit of 1 archives the last one, now
  // that this one is saved; a higher one only says so.
  const limited = single || subagent || parentPrompt ? null : keepWithinLimit(promptRepoPath, config, { added: !replacement, dryRun, testHooks: opts.testHooks });

  const normalizeRepoPath = candidate => {
    if (!candidate) return null;
    return path.isAbsolute(candidate) ? toRepoPath(candidate, config.repoRoot) : candidate;
  };
  const touched = (archiveResult?.touched ?? (planPath && statusChanged ? [repoPath] : [])).map(normalizeRepoPath);
  const ownershipRepoPath = normalizeRepoPath(ownershipPath);
  const archivedPromptRepoPath = replacement && !replacement.alreadyCurrent ? toRepoPath(replacement.archivedPath, config.repoRoot) : null;
  const repositoryFiles = [...new Set(touched.filter(candidate => candidate && candidate !== ownershipRepoPath && candidate !== promptRepoPath && candidate !== archivedPromptRepoPath && candidate !== normalizeRepoPath(config.indexPath)))];
  const sessionFiles = [...new Set([...(newResult?.sessionFiles ?? []), promptRepoPath, archivedPromptRepoPath, limited?.archived?.to, ownershipRepoPath].filter(Boolean))];
  const deferredGeneratedFiles = [...new Set(newResult?.deferredGeneratedFiles ?? (config.indexPath ? [normalizeRepoPath(config.indexPath)] : []))];
  // A released in-session plan is not handed off until its next_step says
  // where the work now stands. The prompt is already saved either way.
  let pendingHandoff = null;
  if (planPath && !dryRun && !planGuard && (oldStatus === 'in-session' || wouldReleaseClaim)) {
    try {
      pendingHandoff = recordPendingHandoff(config, { planRepoPath: normalizeRepoPath(archiveResult?.newRepoPath) ?? repoPath, promptRepoPath, promptName: createdSlug });
    } catch (err) { warn(`Could not record the pending plan update (${err.message}); bring the plan up to date anyway.`); }
  }
  if (started && !dryRun) removeDraft(started.file);
  const operationResult = {
    operation: 'baton',
    // What the paths below are relative to: from a worktree, the main checkout.
    repoRoot: config.repoRoot,
    parentPrompt,
    dryRun: Boolean(dryRun),
    disposition: replacement?.alreadyCurrent && !statusChanged && !wouldReleaseClaim ? 'already-current' : dryRun ? 'would-change' : 'applied',
    wouldChange: Boolean(dryRun),
    mode: planPath ? 'plan' : 'slug',
    status: planPath ? { from: oldStatus, to: status, changed: statusChanged } : null,
    repositoryFiles,
    sessionFiles,
    generatedFiles: [],
    deferredGeneratedFiles,
    prompt: promptRepoPath,
    plan: archiveResult?.newRepoPath ?? repoPath,
    planMovement: planPath ? { from: repoPath, to: archiveResult?.newRepoPath ?? repoPath } : null,
    replacement: replacement ? {
      previousPrompt: replacement.oldRepoPath,
      archivedPrompt: archivedPromptRepoPath,
      pendingPrompt: promptRepoPath,
      alreadyCurrent: replacement.alreadyCurrent,
    } : null,
    maxPrompts: limited,
    claimRelease: planPath ? { wouldRelease: wouldReleaseClaim, released: !dryRun && wouldReleaseClaim } : null,
    handoffDone: !pendingHandoff,
    savedPrompt: createdSlug,
    namedFrom: !planPath ? 'slug' : planArg ? 'plan' : 'owned-plan',
    handoffsSetup: handoffsCreated,
  };

  const prefix = dryRun ? dim('[dry-run] ') : '';
  if (json) {
    process.stdout.write(JSON.stringify(operationResult, null, 2) + '\n');
    return operationResult;
  }
  const verdict = replacement?.alreadyCurrent ? '✓ Handoff kept' : pendingHandoff ? '✓ Prompt saved' : replacement ? '✓ Baton replaced' : '✓ Baton passed';
  if (!handoffsLine && !dryRun && (planPath || replacement)) process.stderr.write(unconfiguredPromptHint(config));
  if (subagent && handoffsLine) process.stderr.write(`${handoffsLine}\n`);
  // Where handoffs are all there is, say what happened and how to come back,
  // before the notes for the agent. The first save also says how it works here.
  const first = handoffsLine || singleSave?.first;
  if (!dryRun && !subagent && !pendingHandoff && !replacement?.alreadyCurrent && (first || isHandoffsMode(config))) {
    process.stderr.write(`\n${green('Saved your place')}: ${createdSlug.replace(/^resume-/, '')}${config.checkout ? ` (${config.checkout.branch ? `branch ${config.checkout.branch}` : 'this worktree'})` : ''}\nNext time, say "pick up where we left off" in this ${config.checkout ? 'project' : 'folder'}.\n${single && first ? `Runlist keeps one saved place ${config.checkout ? 'for each worktree' : 'here'}. Saving again replaces it, and the old one moves to ${toRepoPath(path.join(promptDirectory(config), config.archiveDir), config.repoRoot)}/.\n` : ''}${handoffsLine ? `\n${handoffsLine}\n` : ''}`);
  } else process.stderr.write(`\n${prefix}${green(verdict)}: ${createdSlug}${dryRun || subagent ? '' : ' (say "pick up where we left off" in a new session to resume it)'}\n`);
  if (archivedPromptRepoPath) process.stderr.write(dim(`${prefix}Previous handoff preserved: ${archivedPromptRepoPath}\n`));
  for (const line of limitLines(limited, { dryRun })) process.stderr.write(`${prefix}${line}\n`);
  if (config.checkout) process.stderr.write(dim(`${prefix}Kept in the project's main folder, ${config.checkout.main}, so deleting this worktree does not delete it.\n`));
  const kept = keptInWorktreeLine(config, process.cwd());
  if (kept) process.stderr.write(`${prefix}${kept}\n`);
  // A session that resumed a plan-linked prompt owns that plan, and a bare
  // baton takes its name from it even when the work moved to another topic.
  if (operationResult.namedFrom === 'owned-plan') {
    process.stderr.write(dim(`${prefix}Named after ${repoPath}, the plan this session claimed. Work on another topic? Save it under a name for that work: runlist baton <slug> @<draft-file>\n`));
  }
  if (planGuard) {
    process.stderr.write(dim(`${repoPath} left at \`${oldStatus}\` — it was not in-session, so there was no claim to release.\n`));
    process.stderr.write(dim(`Meant to change it? runlist set <status> ${repoPath}\n`));
  }
  if (statusChanged && isGitIgnored(planPath, config.repoRoot)) {
    // Check the source even after a move: an ignored plan must not produce a
    // commit hint for its destination or rewritten references, including hooks.
    process.stderr.write(dim(`${repoPath} is gitignored — no commit needed.\n`));
  } else if (statusChanged) {
    const command = commitCommand(config, `baton: ${path.basename(planPath, '.md')} ${oldStatus} → ${status}`, operationResult.repositoryFiles);
    if (command?.notice) {
      process.stderr.write(`${prefix}${command.notice}\n`);
    } else if (command) {
      process.stderr.write(`${prefix}Commit the repository files (session files stay OUT of the pathspec):\n`);
      process.stderr.write(`${prefix}  ${command}\n`);
    } else {
      process.stderr.write(dim('No repository files to commit — no commit needed.\n'));
    }
  }
  // Baton leaves the shared index alone so a handoff never conflicts with other work; nothing
  // here needs the user, so it stays out of the normal output (--json always carries it).
  if (opts.verbose && operationResult.deferredGeneratedFiles.length) process.stderr.write(dim(`Index not refreshed by baton: ${operationResult.deferredGeneratedFiles.join(', ')} (the next runlist command that rebuilds it picks up the change)\n`));
  if (pendingHandoff) process.stderr.write(yellow(handoffNotDoneLine(pendingHandoff, explicitPlanDone(planArg, pendingHandoff))) + '\n');
  // The name again, last, so a piped `| tail` still shows what was saved.
  process.stderr.write(`${prefix}Saved prompt: ${createdSlug}\n`);
  return operationResult;
}
