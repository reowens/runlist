import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { covers, isOpen, noteTold, readChanging, saidByMe, toldFolders } from './changing.mjs';
import { gitPathspecs, hasShortOption } from './git.mjs';
import { parseGit, shellSegments, shellTokens } from './guard.mjs';
import { readEnv } from './naming.mjs';
import { availableSessionId } from './pickup.mjs';
import { ago, claudeSessions, label, surveySessions, uncommittedFiles } from './sessions.mjs';
import { checkoutTop, filesInCall, noteInLog, ownNotes, recentEditsByOthers } from './session-log.mjs';

// What a session is told when it meets another session's unfinished work.
//
// A file another live session changed gets one line when it is opened: the
// line comes with the contents, so it is there before the edit. A line on
// `git commit` would come after the commit, so taking or discarding such files
// is stopped instead, once: the same command run again goes through.
//
// A session can also say what it is changing (src/changing.mjs). Others get one
// line for that folder, and a file nobody is recorded for counts as likely that
// session's, for a stop too. For the session that said it, such a file is still
// one to check.
//
// Sweeping commands stop for any file not recorded as this session's. A script
// that rewrites a folder leaves files nobody is recorded for, and those are
// exactly what `git add -A` must not take unseen.

const ASK_AGAIN_MS = 30 * 60 * 1000;
// How long the same command counts as the answer to a stop.
const REPEAT_MS = 10 * 60 * 1000;
const RECENT_MS = 60 * 60 * 1000;
const SHOWN = 8;

const isActive = session => session.state === 'live' || session.changing.length > 0 || (session.state === 'unknown' && Date.now() - (session.lastAt ?? 0) < RECENT_MS);
// What ties a file to a session: an edit on record, or a folder it said it is changing.
const heldBy = (session, file) => session.files.find(item => item.path === file) ?? session.likely.find(item => item.path === file);
const heldAt = item => Date.parse(item.editedAt ?? item.changedAt);
const isFolder = (file) => { try { return statSync(file).isDirectory(); } catch { return false; } };
const named = (files, top) => [...new Set(files)].slice(0, SHOWN).map(file => path.relative(top, file).split(path.sep).join('/'));

// A redirection is not a path Git is given.
function withoutRedirects(args) {
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    if (/^(?:\d|&)?(?:>>?|<<?<?-?)$/.test(args[i])) { i += 1; continue; }
    if (!/^(?:\d|&)?[<>]/.test(args[i])) kept.push(args[i]);
  }
  return kept;
}

function operands(args, valueOptions = []) {
  const separator = args.indexOf('--');
  const found = [];
  for (let i = 0; i < (separator < 0 ? args.length : separator); i++) {
    if (valueOptions.includes(args[i])) { i += 1; continue; }
    if (!args[i].startsWith('-')) found.push(args[i]);
  }
  return { before: found, after: separator < 0 ? null : args.slice(separator + 1) };
}

const tracked = file => file.xy !== '??';
const staged = file => tracked(file) && file.xy[0] !== ' ';
const unstaged = file => tracked(file) && file.xy[1] !== ' ';
const untracked = file => !tracked(file);

/**
 * What a Git command takes into a commit or throws away: `{ kind, specs, keep,
 * sweeping }`, or null for one that does neither or cannot be read. `specs` is
 * null for the whole checkout.
 */
export function gitEffect({ subcommand, args: raw, cwd }) {
  const args = withoutRedirects(raw);
  const has = (...options) => options.some(option => args.includes(option));
  if (has('--dry-run') || args.some(arg => arg.startsWith('--pathspec-from-file'))) return null;
  // A name the shell has yet to expand could be anything.
  const wide = specs => specs.some(spec => /[*?[]/.test(spec) || spec.startsWith(':') || isFolder(path.resolve(cwd, spec)));
  const effect = (kind, specs, keep, sweeping = specs === null || wide(specs)) => (specs?.some(spec => /[$`]/.test(spec)) ? null : { kind, specs, keep, sweeping, cwd });

  if (subcommand === 'add' || subcommand === 'stage') {
    if (hasShortOption(args, 'n') || hasShortOption(args, 'p') || hasShortOption(args, 'i') || hasShortOption(args, 'e') || has('--patch', '--interactive', '--edit', '--refresh')) return null;
    const specs = gitPathspecs(args, subcommand);
    const update = hasShortOption(args, 'u') || has('--update');
    if (!specs.length && !update && !hasShortOption(args, 'A') && !has('--all', '--no-ignore-removal')) return null;
    return effect('take', specs.length ? specs : null, file => !update || tracked(file));
  }
  if (subcommand === 'commit') {
    if (hasShortOption(args, 'p', new Set(['m', 'F', 'C', 'c', 't', 'S'])) || has('--patch', '--interactive')) return null;
    const specs = gitPathspecs(args, subcommand);
    if (specs.length) return effect('take', specs, tracked);
    if (has('--all') || hasShortOption(args, 'a', new Set(['m', 'F', 'C', 'c', 't', 'S']))) return effect('take', null, tracked);
    return effect('take', null, staged, false);
  }
  if (subcommand === 'restore') {
    if (hasShortOption(args, 'p') || has('--patch')) return null;
    const onlyIndex = (has('--staged') || hasShortOption(args, 'S', new Set(['s']))) && !has('--worktree') && !hasShortOption(args, 'W', new Set(['s']));
    const { before, after } = operands(args, ['-s', '--source']);
    const specs = [...before, ...(after ?? [])];
    return onlyIndex || !specs.length ? null : effect('discard', specs, unstaged);
  }
  if (subcommand === 'checkout') {
    if (hasShortOption(args, 'b') || hasShortOption(args, 'B') || hasShortOption(args, 'p') || has('--patch', '--orphan')) return null;
    const { before, after } = operands(args);
    const specs = after ?? before.filter(name => existsSync(path.resolve(cwd, name)));
    if (specs.length) return effect('discard', specs, tracked);
    return hasShortOption(args, 'f') || has('--force') ? effect('discard', null, tracked) : null;
  }
  if (subcommand === 'switch') return hasShortOption(args, 'f') || has('--force', '--discard-changes') ? effect('discard', null, tracked) : null;
  if (subcommand === 'reset') return has('--hard') ? effect('discard', null, tracked) : null;
  if (subcommand === 'clean') {
    if (!(hasShortOption(args, 'f') || has('--force')) || hasShortOption(args, 'n') || hasShortOption(args, 'i')) return null;
    const { before, after } = operands(args, ['-e', '--exclude']);
    const specs = [...before, ...(after ?? [])];
    return effect('discard', specs.length ? specs : null, untracked);
  }
  if (subcommand === 'stash') {
    const verb = args.find(arg => !arg.startsWith('-'));
    if ((verb && !['push', 'save'].includes(verb)) || hasShortOption(args, 'p') || has('--patch')) return null;
    const { before, after } = operands(args.filter(arg => arg !== verb), ['-m', '--message']);
    const specs = verb === 'save' ? [] : [...before, ...(after ?? [])];
    const all = hasShortOption(args, 'u') || hasShortOption(args, 'a') || has('--include-untracked', '--all');
    const onlyStaged = has('--staged') || hasShortOption(args, 'S');
    return effect('discard', specs.length ? specs : null, onlyStaged ? staged : file => all || tracked(file));
  }
  return null;
}

// Stands for a folder only the shell knows, as after `cd "$D"`. Nothing is there,
// so what runs in it is left alone rather than taken for this checkout.
const UNKNOWN = path.resolve('/', 'runlist-unknown-folder', 'x');
const homed = token => (token === '~' || token.startsWith('~/') ? path.join(homedir(), token.slice(1)) : token);

/** Every Git command in a shell command that takes or discards files, each from the folder it runs in. */
function effectsOf(command, baseCwd) {
  const found = [];
  let cwd = baseCwd;
  for (const segment of shellSegments(command)) {
    const tokens = shellTokens(segment).map((token, i) => (i ? token.replace(/\)+$/, '') : token.replace(/^[({]+/, ''))).filter(Boolean).map(homed);
    if (['cd', 'pushd', 'popd'].includes(tokens[0])) {
      const to = tokens.slice(1).find(token => !/^-[-LPe]/.test(token)) ?? (tokens[0] === 'cd' ? homedir() : UNKNOWN);
      const folder = cwd === UNKNOWN && !path.isAbsolute(to) ? UNKNOWN : path.resolve(cwd, to);
      cwd = isFolder(folder) ? folder : UNKNOWN;
      continue;
    }
    const git = parseGit(tokens, cwd);
    const effect = git && isFolder(git.cwd) && gitEffect(git);
    if (effect) found.push({ ...effect, text: `git ${git.subcommand}` });
  }
  return found;
}

const list = (files, show) => `${files.slice(0, SHOWN).map(show).join(', ')}${files.length > SHOWN ? ` and ${files.length - SHOWN} more` : ''}`;
const quote = file => (/^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replaceAll("'", "'\\''")}'`);

const pendingStops = notes => notes.filter(event => event.id && Date.now() - Date.parse(event.at) < REPEAT_MS
  && !notes.some(other => other.used === event.id || other.void === event.id));

/** The one stop for a command that would take or discard work that is not this session's. False to let it run, null where it does neither. */
function stopFor(payload, config, { top, cwd, names, sessionId, notes, note }) {
  const command = payload.tool_input?.command || payload.tool_input?.cmd;
  if (typeof command !== 'string' || !/\bgit\b/.test(command)) return null;
  const effects = effectsOf(command, cwd).filter(effect => checkoutTop({ repoRoot: effect.cwd }) === top);
  if (!effects.length) return null;
  const included = new Map();
  let everything; // `git add -A && git commit` asks about the whole checkout twice
  for (const effect of effects) {
    const files = effect.specs ? uncommittedFiles(top, { cwd: effect.cwd, specs: effect.specs }) : (everything ??= uncommittedFiles(top));
    effect.files = (files ?? []).filter(effect.keep);
    for (const file of effect.files) included.set(file.path, file);
  }
  if (!included.size) return false;

  const survey = running => surveySessions(config, { sessionId, running, claims: [], changed: [...included.values()] });
  let result = survey([]);
  const others = () => result.sessions.filter(session => !session.you && isActive(session));
  const offending = () => {
    const mine = result.sessions.find(session => session.you)?.files ?? [];
    const own = new Set(mine.filter(file => file.certain && !file.sharedWith.length).map(file => file.path));
    const found = new Map();
    for (const effect of effects) {
      for (const { path: file } of effect.files) {
        if (own.has(file)) continue;
        const holders = result.sessions.filter(session => !session.you && heldBy(session, file));
        // A file named on purpose stops only for someone who may miss it. Work an
        // ended session left is there to be committed, but not to be lost unseen.
        const stops = effect.sweeping ? holders.length || others().length
          : holders.some(isActive) || (effect.kind === 'discard' && holders.length);
        if (stops) found.set(file, { file, holders, kind: effect.kind, deliberate: effect.kind === 'take' && effect.specs !== null && !effect.sweeping, sweeping: effect.sweeping, shared: mine.some(item => item.path === file) });
      }
    }
    return found;
  };
  // Someone who has changed nothing yet, or runs without the record, is known
  // only to Claude Code. Names come from there too.
  const sweeping = effects.some(effect => effect.sweeping);
  if (!offending().size && !(sweeping && !others().length)) return false;
  result = survey(names());
  const found = [...offending().values()];
  if (!found.length) return false;

  const key = createHash('sha256').update(command).digest('hex').slice(0, 16);
  const paths = found.map(item => item.file);
  const kind = found.some(item => item.kind === 'discard') ? 'discard' : 'take';
  // The same command again is the answer, and it answers once. Files it was
  // given for stay answered, so the commit after a `git add` is not stopped too,
  // until whoever changed them changes them again. Being stopped is no answer,
  // except for a file the session then adds by name. What a discard loses is
  // gone, so there only the same command counts.
  const again = pendingStops(notes).findLast(event => event.key === key);
  if (again) {
    note({ t: 'stop', used: again.id, kind });
    return { decision: 'allow', rule: 'others-files-repeat', detail: `${effects.map(effect => effect.text).join(', ')}: ${paths.length} file(s)` };
  }
  const settledAt = ({ file, kind: how, deliberate, sweeping: swept }) => {
    if (how === 'discard') return 0;
    const covers = notes.filter(event => event.id && event.kind === 'take' && (event.paths?.includes(file) || (event.many && !swept)));
    const times = covers.map(event => (deliberate && event.paths ? event : notes.find(other => other.used === event.id))).filter(Boolean);
    return Math.max(0, ...times.map(event => Date.parse(event.at)));
  };
  const editedAt = ({ file, holders }) => Math.max(1, ...holders.map(session => heldAt(heldBy(session, file))));
  if (found.every(item => settledAt(item) > editedAt(item))) return false;
  const many = paths.length > 50;
  // Without a record the same command would stop for ever.
  if (!note({ t: 'stop', id: randomUUID().slice(0, 8), key, kind, ...(many ? { many } : { paths }) })) return false;

  const theirs = found.filter(item => item.holders.length);
  const you = result.sessions.find(session => session.you);
  const said = found.filter(item => !item.holders.length && you?.likely.some(file => file.path === item.file));
  const unclaimed = found.filter(item => !item.holders.length && !said.includes(item));
  const mine = (result.sessions.find(session => session.you)?.files ?? []).filter(file => file.certain && !file.sharedWith.length).map(file => file.path);
  const who = ({ file, holders, shared }) => `${file} (${holders.map((session) => {
    const item = heldBy(session, file);
    return `${item.folder ? 'likely ' : ''}${label(session)}, ${ago(heldAt(item))}${item.folder ? `, in ${item.folder}, which it said it is changing` : ''}${isActive(session) ? '' : ', ended'}`;
  }).join('; ')}${shared ? '; you changed it too' : ''})`;
  const lines = [`Stopped once: \`${effects.map(effect => effect.text).join('` and `')}\` would ${kind === 'discard' ? 'discard' : 'take'} ${paths.length} ${paths.length === 1 ? 'file' : 'files'} not recorded as only this session's, and other sessions share this checkout.`];
  if (theirs.length) lines.push(`Changed by another session: ${list(theirs, who)}.`);
  if (said.length) lines.push(`Changed in ${[...new Set(you.likely.map(file => file.folder))].join(', ')} since you said you are changing it, but nobody is recorded: ${list(said, item => item.file)}.`);
  if (unclaimed.length) lines.push(`Unclaimed, so a script or someone else may have changed them: ${list(unclaimed, item => item.file)}.`);
  if (theirs.some(item => item.shared)) lines.push('For a file you both changed, read `git diff` on it first: it holds their lines too.');
  const fits = mine.length > 0 && mine.length <= 20;
  lines.push(kind === 'discard'
    ? `Name only files that are yours${fits ? `: ${mine.map(quote).join(' ')}` : ' (`runlist sessions --mine`)'}.`
    : fits ? `Yours here: \`git add -- ${mine.map(file => quote(path.relative(cwd, path.join(top, file)).split(path.sep).join('/') || '.')).join(' ')}\`, then \`git commit -- <the same files>\`, which leaves out what others staged.`
      : 'List yours with `runlist sessions --mine`, and commit with `git commit -- <files>`, which leaves out what others staged.');
  lines.push('If you checked and do mean all of them, for example because your own script changed them, run the same command again.');
  if (unclaimed.length && !you?.changing.length) lines.push('Before a script or several agents change a folder, `runlist sessions changing <folder>` tells the others.');
  return { decision: 'deny', rule: 'others-files', detail: `${effects.map(effect => effect.text).join(', ')}: ${paths.length} file(s)`, reason: lines.join('\n') };
}

/** One line for each folder this call opens a file in that another session said it is changing. */
function folderLine(opened, config, { top, names, sessionId, agent, env }) {
  const met = [];
  let told = null;
  for (const said of readChanging(config)) {
    const folders = said.folders.filter(folder => opened.some(file => covers(folder, file))
      && !(told ??= toldFolders(config, sessionId, agent)).some(event => event.by === said.sessionId && event.paths.includes(folder.path) && Date.parse(event.at) >= folder.since));
    // Whether it still runs is the slower question, so it comes last.
    if (folders.length && !saidByMe(said, sessionId, env) && isOpen(said)) met.push({ said, folders });
  }
  if (!met.length) return null;
  const { sessions } = surveySessions(config, { sessionId, running: names(), claims: [], changed: [] });
  const lines = [];
  for (const { said, folders } of met) {
    if (!noteTold(config, sessionId, agent, said.sessionId, folders.map(folder => folder.path))) continue;
    const session = sessions.find(item => item.ids.includes(said.sessionId)) ?? { ...said, name: null };
    lines.push(`${label(session)}, another session, said it is changing ${folders.map(folder => `${named([folder.path], top)} (${ago(folder.since)})`).join(', ')}. Any file there may change under you, also one that looks untouched.`);
  }
  return lines.length ? { lines, detail: named(met.flatMap(({ folders }) => folders.map(folder => folder.path)), top).join(' ') } : null;
}

const MANNERS = 'If you edit there, keep their lines and leave them out of your commit. This is information, not a task.';

/** What to say about the files this call opens, or null. */
function lineFor(payload, config, context) {
  const opened = filesInCall(payload, config);
  if (!opened.length) return null;
  const folder = folderLine(opened, config, context);
  const files = fileLine(opened, config, context);
  if (!folder && !files) return null;
  return { decision: 'warn', rule: folder ? 'others-folder-open' : 'others-file-open', detail: (folder ?? files).detail,
    reason: `${[...folder?.lines ?? [], ...files?.lines ?? []].join(' ')} ${MANNERS}` };
}

/** One line about files this call opens that another live session has changed and not committed. */
function fileLine(opened, config, { top, names, sessionId, told, note }) {
  const recent = recentEditsByOthers(config, sessionId);
  // Once, and again when the file is changed again.
  const toldAt = file => Math.max(0, ...told.filter(event => event.paths?.includes(file)).map(event => Date.parse(event.at)));
  const files = opened.filter(file => recent.has(file) && recent.get(file) >= toldAt(file));
  if (!files.length) return null;
  const changed = uncommittedFiles(top, { cwd: top, specs: files.map(file => path.relative(top, file)), literal: true });
  if (!changed?.length) return null;
  const holders = running => surveySessions(config, { sessionId, running, claims: [], changed }).sessions
    .filter(session => !session.you && isActive(session))
    .map(session => ({ session, theirs: session.files.filter(file => file.certain) })).filter(({ theirs }) => theirs.length);
  // Asking Claude Code for names is the slow part, so only for a line that will be shown.
  const held = holders([]).length ? holders(names()) : [];
  if (!held.length) return null;
  const paths = held.flatMap(({ theirs }) => theirs.map(file => path.join(top, file.path)));
  if (!note({ t: 'told', paths })) return null;
  return { detail: named(paths, top).join(' '),
    lines: held.map(({ session, theirs }) => `${label(session)}, another live session, changed ${list(theirs, file => `${file.path} (${ago(Date.parse(file.editedAt))})`)} and has not committed.`) };
}

/** What the guard says about other sessions' files, or null. Every failure is silence. */
export function evaluateSharedCheckout(payload, config, { env = process.env, names = () => claudeSessions({ timeout: 1000 }) } = {}) {
  try {
    const sessionId = availableSessionId(env);
    if (!sessionId || !config?.configFound || config.guard?.sessions === false || readEnv('GUARD', env) === '0') return null;
    let running = null;
    // Subagents share the session's id. What one of them was told, the others were not.
    const agent = typeof payload?.agent_id === 'string' ? payload.agent_id : null;
    const own = ownNotes(config, sessionId).filter(event => (event.agent ?? null) === agent);
    const notes = own.filter(event => event.t === 'stop' && Date.now() - Date.parse(event.at) < ASK_AGAIN_MS);
    const note = event => noteInLog(config, agent ? { ...event, agent } : event, { env });
    const context = { top: checkoutTop(config), sessionId, agent, env, notes, note, told: own.filter(event => event.t === 'told'), names: () => (running ??= names()),
      cwd: [payload?.tool_input?.workdir, payload?.cwd].find(dir => typeof dir === 'string' && path.isAbsolute(dir)) ?? process.cwd() };
    const stop = payload?.tool_name === 'Bash' ? stopFor(payload, config, context) : null;
    if (stop === null) return lineFor(payload, config, context);
    // Another Git command went through instead: the stop was heeded, and the next
    // `git add -A` is a new question, not the answer to this one.
    if (stop === false) for (const event of pendingStops(notes)) note({ t: 'stop', void: event.id });
    return stop || null;
  } catch { return null; }
}
