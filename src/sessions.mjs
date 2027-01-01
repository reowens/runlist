import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { covers, isOpen, pruneChanging, readChanging, saidByMe, sayChanging, sayDone } from './changing.mjs';
import { bold, dim, green, yellow } from './color.mjs';
import { spawnGit } from './git-process.mjs';
import { isPathInside } from './path-containment.mjs';
import { availableSessionId, ownershipLiveness, surveyOwnershipClaims } from './pickup.mjs';
import { checkoutTop, LOG_RETENTION_MS, readSessionLogs, realPath, removeOldLog } from './session-log.mjs';
import { die, findGitRoot, warn } from './util.mjs';

// `runlist sessions`: who works in this checkout and whose uncommitted files
// are whose. The logs say who edited a file, and Git says whether the change is
// still there. A changed file no log explains is "unclaimed", never "free":
// a script or formatter changes files that no tool call names.

const STATES = { live: 'live', dead: 'ended', unverifiable: 'unknown' };

// Other sessions share this checkout's index, so no Git call here may take its lock.
const git = (cwd, args) => {
  const result = spawnGit(args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return result.error || result.status !== 0 ? null : result.stdout;
};

/**
 * Changed files from Git, `[{ path, was, xy }]` from the checkout's top, or null
 * where Git does not answer. `specs` are paths as Git reads them from `cwd`.
 */
export function uncommittedFiles(top, { cwd = top, specs = null, literal = false } = {}) {
  const out = git(cwd, [...(literal ? ['--literal-pathspecs'] : []), 'status', '--porcelain=v1', '-z', '--untracked-files=all', ...(specs ? ['--', ...specs] : [])]);
  if (out === null) return null;
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    const renamed = /[RC]/.test(parts[i].slice(0, 2));
    files.push({ xy: parts[i].slice(0, 2), path: parts[i].slice(3), was: renamed ? parts[++i] : null });
  }
  return files;
}

// The last commit to each file since `since`, in one walk: asking Git file by
// file takes too long in a large repository.
function commitTimes(top, since) {
  const times = new Map();
  const out = git(top, ['log', `--since=@${Math.floor(since / 1000)}`, '--format=%x01%ct', '--name-only', '-z', '--no-renames']);
  let at = 0;
  for (const part of (out ?? '').split('\0')) {
    // Git ends a header with a NUL or a line break, depending on what follows.
    for (const text of part.split('\n')) {
      if (text.startsWith('\x01')) at = Number(text.slice(1)) * 1000;
      else if (text && !times.has(text)) times.set(text, at);
    }
  }
  return times;
}

/** Claude Code's own list of running sessions, for names and busy or idle. Empty where it does not answer. */
export function claudeSessions({ run = spawnSync, timeout = 3000 } = {}) {
  try {
    const result = run('claude', ['agents', '--json'], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] });
    const rows = JSON.parse(result.stdout);
    return Array.isArray(rows) ? rows.filter(row => typeof row?.sessionId === 'string' && typeof row.cwd === 'string' && Number.isInteger(row.pid)) : [];
  } catch { return []; }
}

const relative = (top, file) => path.relative(top, file).split(path.sep).join('/');
const changedAt = (file) => { try { const stat = lstatSync(file); return Math.max(stat.mtimeMs, stat.ctimeMs); } catch { return null; } };

const processKey = log => log.host === 'Claude Code' && log.owner
  ? `process ${log.owner.hostname} ${log.owner.pid} ${log.owner.processStartIdentity}` : `session ${log.sessionId}`;

/**
 * The sessions of this checkout with their uncommitted files, and the changed
 * files no session explains. `changed` limits it to files already asked about.
 */
export function surveySessions(config, { sessionId = availableSessionId(), running = claudeSessions(), claims = null, changed = undefined } = {}) {
  const top = checkoutTop(config);
  // Claude Code gives a cleared conversation a new id in the same process: its
  // files are still this session's. Other hosts can run many sessions in one.
  const groups = new Map();
  const logs = readSessionLogs(config);
  for (const said of readChanging(config).filter(isOpen)) {
    const folders = said.folders.filter(folder => folder.path !== top && isPathInside(top, folder.path));
    if (!folders.length) continue;
    const since = folders.reduce((first, folder) => Math.min(first, folder.since), Infinity);
    let log = logs.find(item => item.sessionId === said.sessionId);
    if (!log) logs.push(log = { ...said, startedAt: since, lastAt: since, edits: new Map(), inferred: new Set() });
    log.changing = folders;
  }
  for (const log of logs.sort((a, b) => a.startedAt - b.startedAt)) {
    const key = processKey(log);
    const group = groups.get(key) ?? { ids: [], logs: [], edits: new Map(), inferred: new Set(), changing: [], lastAt: 0 };
    group.changing.push(...log.changing ?? []);
    group.ids.push(log.sessionId);
    group.logs.push(log);
    group.sessionId = log.sessionId;
    group.owner = log.owner;
    group.host = log.host;
    group.lastAt = Math.max(group.lastAt, log.lastAt);
    for (const [file, at] of log.edits) {
      if (!isPathInside(top, file)) continue;
      const name = path.relative(top, file).split(path.sep).join('/');
      if (at < (group.edits.get(name) ?? 0)) continue;
      group.edits.set(name, at);
      if (log.inferred.has(file)) group.inferred.add(name); else group.inferred.delete(name);
    }
    groups.set(key, group);
  }
  const sessions = [...groups.values()].map(group => ({ ...group, name: null, activity: null,
    state: STATES[ownershipLiveness({ sessionId: group.sessionId, sessionOwner: group.owner })] ?? 'unknown' }));

  for (const row of running) {
    const known = sessions.find(session => session.ids.includes(row.sessionId))
      ?? sessions.find(session => session.state === 'live' && session.host === 'Claude Code' && session.owner?.pid === row.pid);
    if (known) {
      Object.assign(known, { name: row.name ?? null, activity: row.status ?? null, state: 'live' });
      if (!known.ids.includes(row.sessionId)) known.ids.push(row.sessionId);
      continue;
    }
    // It has edited nothing yet. A repository nested in this one is another project.
    const folder = findGitRoot(row.cwd);
    if (folder ? realPath(folder) !== top : !isPathInside(top, realPath(row.cwd))) continue;
    sessions.push({ ids: [row.sessionId], logs: [], edits: new Map(), inferred: new Set(), changing: [], sessionId: row.sessionId, owner: null, host: 'Claude Code',
      lastAt: null, name: row.name ?? null, activity: row.status ?? null, state: 'live' });
  }

  const plans = claims ?? surveyOwnershipClaims(config);
  for (const session of sessions) {
    session.you = Boolean(sessionId) && session.ids.includes(sessionId);
    session.plans = plans.filter(claim => !claim.corrupt && session.ids.includes(claim.sessionId)).map(claim => claim.plan);
    session.files = [];
    session.likely = [];
  }

  if (changed === undefined) changed = uncommittedFiles(top);
  const unclaimed = [];
  if (changed) {
    const editOf = (session, file) => Math.max(session.edits.get(file.path) ?? 0, session.edits.get(file.was) ?? 0);
    const touched = changed.map(file => ({ file, by: sessions.map(session => ({ session, at: editOf(session, file) })).filter(edit => edit.at) }));
    // Nobody is recorded for the change, and when it was made one session alone
    // had said it is changing that folder. Commit times are whole seconds.
    const isLikely = (name, committed = null) => {
      const file = path.join(top, name);
      const at = changedAt(file);
      if (at === null || (committed !== null && at < committed + 1000)) return false;
      const held = sessions.flatMap(session => session.changing.filter(folder => covers(folder, file) && at >= folder.since).map(folder => ({ session, folder })));
      if (!held.length || held.some(({ session }) => session !== held[0].session)) return false;
      held[0].session.likely.push({ path: name, changedAt: new Date(at).toISOString(), folder: relative(top, held[0].folder.path) });
      return true;
    };
    const times = touched.flatMap(({ by }) => by.map(edit => edit.at));
    const commits = times.length ? commitTimes(top, times.reduce((a, b) => Math.min(a, b))) : new Map();
    for (const { file, by } of touched) {
      if (!by.length) {
        if (!isLikely(file.path)) unclaimed.push(file.path);
        continue;
      }
      const committed = commits.get(file.path) ?? 0;
      const since = by.filter(edit => edit.at > committed);
      // Nobody known edited it since its last commit, yet it differs. Someone
      // committed only their own lines, or a script changed it: either way
      // these sessions may own what is left, and it is said as a maybe.
      if (!since.length && isLikely(file.path, committed)) continue;
      const owners = since.length ? since : by;
      for (const { session, at } of owners) {
        session.files.push({ path: file.path, editedAt: new Date(at).toISOString(), certain: since.length > 0,
          fromCommand: session.inferred.has(file.path) || session.inferred.has(file.was),
          sharedWith: owners.filter(other => other.session !== session).map(other => other.session.sessionId) });
      }
    }
  }
  for (const session of sessions) session.files.sort((a, b) => b.editedAt.localeCompare(a.editedAt) || a.path.localeCompare(b.path));
  const rank = session => (session.you ? 0 : session.state === 'live' ? 1 : session.state === 'unknown' ? 2 : 3);
  sessions.sort((a, b) => rank(a) - rank(b) || (b.files.length + b.likely.length) - (a.files.length + a.likely.length) || (b.lastAt ?? 0) - (a.lastAt ?? 0));
  return { top, git: changed !== null, changed: changed?.length ?? null, sessions, unclaimed };
}

export function ago(ms, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

export const label = session => session.name ?? `${!session.host || session.host === 'explicit override' ? 'Session' : session.host} ${session.sessionId.slice(0, 8)}`;
const stateLabel = session => session.state === 'live' && session.activity ? `live, ${session.activity}`
  : session.state === 'unknown' ? 'may have ended' : session.state;
const publicSession = survey => session => ({ sessionId: session.sessionId, name: session.name, host: session.host, state: session.state, activity: session.activity,
  you: session.you, lastEditAt: session.edits.size ? new Date(session.lastAt).toISOString() : null, plans: session.plans,
  changing: session.changing.map(folder => ({ path: relative(survey.top, folder.path), since: new Date(folder.since).toISOString(), until: new Date(folder.until).toISOString() })),
  files: session.files, likely: session.likely });
const print = text => process.stdout.write(`${text}\n`);
const json = value => print(JSON.stringify(value, null, 2));

// Logs of sessions long gone, except one that still explains a changed file.
function prune(config, survey, dryRun) {
  if (dryRun) return;
  pruneChanging(config);
  if (!survey.git) return;
  for (const session of survey.sessions) {
    if (session.state === 'live' || session.you || session.files.length || Date.now() - (session.lastAt ?? Infinity) < LOG_RETENTION_MS) continue;
    for (const log of session.logs) removeOldLog(log);
  }
}

function runMine(survey, asJson) {
  const mine = survey.sessions.find(session => session.you);
  if (!availableSessionId()) die('No agent session here, so there are no files of its own. `runlist sessions` lists everyone\'s.');
  if (!survey.git) die('This folder is not in a Git repository, so there is nothing to commit.');
  const files = mine?.files ?? [];
  const shared = files.filter(file => file.sharedWith.length || !file.certain);
  const own = files.filter(file => !shared.includes(file));
  if (asJson) { json({ files: own.map(file => file.path), fromCommand: own.filter(file => file.fromCommand).map(file => file.path), check: shared, likely: mine?.likely ?? [], unclaimed: survey.unclaimed }); return; }
  // From the current folder, as Git reads the paths it is given.
  for (const file of own) print(path.relative(realPath(process.cwd()), path.join(survey.top, file.path)) || '.');
  const inferred = own.filter(file => file.fromCommand);
  if (inferred.length) process.stderr.write(dim(`Changed while this session ran a command that names them, so check these are yours: ${inferred.map(file => file.path).join(', ')}`) + '\n');
  for (const file of shared) {
    const others = survey.sessions.filter(session => file.sharedWith.includes(session.sessionId)).map(label);
    warn(`Not listed: ${file.path} ${others.length ? `was also edited by ${others.join(', ')}` : 'was committed after your last edit and has changed since'}. Read its diff before you commit it.`);
  }
  if (mine?.likely.length) {
    const folders = [...new Set(mine.likely.map(file => file.folder))];
    process.stderr.write(dim(`Not listed: ${mine.likely.length} ${mine.likely.length === 1 ? 'file' : 'files'} changed in ${folders.join(', ')} since you said you are changing it. Nobody is recorded for ${mine.likely.length === 1 ? 'it' : 'them'}, so check with \`git status -- ${folders.join(' ')}\` before you commit there.`) + '\n');
  }
  if (!files.length) process.stderr.write(dim('No uncommitted file is recorded as yours. Files changed by a script or formatter that the command did not name are not recorded.') + '\n');
}

function runFile(survey, arg, asJson) {
  const file = realPath(path.resolve(arg));
  if (!isPathInside(survey.top, file)) die(`${arg} is outside this checkout (${survey.top}).`);
  const name = path.relative(survey.top, file).split(path.sep).join('/');
  const holders = survey.sessions.filter(session => session.files.some(item => item.path === name));
  const likely = survey.sessions.find(session => session.likely.some(item => item.path === name));
  const changed = holders.length > 0 || Boolean(likely) || survey.unclaimed.includes(name);
  const sayers = survey.sessions.filter(session => session.changing.some(folder => covers(folder, file)));
  const editors = survey.sessions.filter(session => session.edits.has(name)).sort((a, b) => b.edits.get(name) - a.edits.get(name));
  if (asJson) {
    json({ path: name, uncommitted: survey.git ? changed : null, unclaimed: survey.unclaimed.includes(name), likely: likely?.sessionId ?? null,
      changing: sayers.map(session => ({ sessionId: session.sessionId, name: session.name, folders: session.changing.filter(folder => covers(folder, file)).map(folder => relative(survey.top, folder.path)) })),
      sessions: editors.map(session => ({ sessionId: session.sessionId, name: session.name, state: session.state, you: session.you,
        editedAt: new Date(session.edits.get(name)).toISOString(), holds: holders.includes(session) })) });
    return;
  }
  print(`${name}: ${!survey.git ? 'not in a Git repository' : changed ? 'uncommitted changes' : 'no uncommitted changes'}`);
  if (survey.unclaimed.includes(name)) print('  Unclaimed: no session is recorded as changing it. A script, a formatter or a person may have.');
  for (const session of editors) {
    const item = session.files.find(entry => entry.path === name);
    const note = !item ? (survey.git ? 'committed or undone since' : null) : item.certain ? null : 'committed since; what is left may be theirs';
    print(`  ${label(session)}${session.you ? ' (this session)' : ''} [${stateLabel(session)}] edited it ${ago(session.edits.get(name))}${note ? ` (${note})` : ''}`);
  }
  for (const session of sayers) {
    const folder = session.changing.find(item => covers(item, file));
    print(`  ${label(session)}${session.you ? ' (this session)' : ''} [${stateLabel(session)}] said ${ago(folder.since)} that it is changing ${relative(survey.top, folder.path)}${session === likely ? ', and this changed since, so it is likely theirs' : ''}`);
  }
  if (!editors.length && !sayers.length && !survey.unclaimed.includes(name)) print('  No session is recorded as changing it.');
}

const LIST_LIMIT = 10;

/** `sessions changing <path...>` and `sessions done [<path...>]`. */
function runChanging(verb, args, config, { asJson, dryRun }) {
  if (!config.configFound) die('There is no runlist config here, so sessions are not told about each other.');
  if (!availableSessionId()) die(`No agent session here. \`runlist sessions ${verb}\` is for the session that ${verb === 'changing' ? 'is about to change files' : 'said what it is changing'}.`);
  const survey = surveySessions(config);
  const places = [...new Set(args.map(arg => realPath(path.resolve(arg))))];
  const show = files => files.map(file => relative(survey.top, file)).join(', ');

  if (verb === 'done') {
    const held = readChanging(config).filter(said => saidByMe(said, availableSessionId())).flatMap(said => said.folders.map(folder => folder.path)).filter(place => isPathInside(survey.top, place));
    const unknown = places.filter(place => !held.includes(place));
    if (unknown.length) die(`${unknown.map(place => relative(survey.top, place) || '.').join(', ')} is not marked as being changed by this session.${held.length ? ` Marked: ${show(held)}.` : ''}`);
    const ended = places.length ? places : [...new Set(held)];
    if (!dryRun && ended.length) sayDone(config, ended);
    if (asJson) { json({ done: ended.map(file => relative(survey.top, file)), dryRun }); return; }
    print(!ended.length ? 'Nothing was marked as being changed by this session.' : `${dryRun ? '[dry-run] Would stop telling' : 'No longer telling'} other sessions that you are changing ${show(ended)}.`);
    return;
  }

  for (const [i, place] of places.entries()) {
    if (place === survey.top) die('That is the whole checkout. Name the folders you are changing.');
    if (!isPathInside(survey.top, place)) die(`${args[i]} is outside this checkout (${survey.top}).`);
    if (changedAt(place) === null) die(`${args[i]} is not there. Name a folder or file that exists.`);
  }
  const until = dryRun ? null : sayChanging(config, places);
  const meets = file => places.some(place => covers({ path: place }, file) || covers({ path: file }, place));
  const before = new Set(readChanging(config).filter(said => saidByMe(said, availableSessionId())).map(said => said.sessionId));
  const others = survey.sessions.filter(session => !session.you && !session.ids.some(id => before.has(id)) && session.state !== 'ended').map(session => ({ session,
    changing: session.changing.filter(folder => meets(folder.path)).map(folder => relative(survey.top, folder.path)),
    files: [...session.files, ...session.likely].map(file => file.path).filter(file => meets(path.join(survey.top, file))) })).filter(({ changing, files }) => changing.length || files.length);
  const unclaimed = survey.unclaimed.filter(file => meets(path.join(survey.top, file))).length;
  if (asJson) { json({ changing: places.map(file => relative(survey.top, file)), until: until && new Date(until).toISOString(), dryRun, unclaimed,
    others: others.map(({ session, ...rest }) => ({ sessionId: session.sessionId, name: session.name, state: session.state, ...rest })) }); return; }
  print(dryRun ? `[dry-run] Would tell other sessions that you are changing ${show(places)}.`
    : `Other sessions are told that you are changing ${show(places)} when they open a file there, for 4 hours or until this session ends. When you have committed: \`runlist sessions done\`.`);
  if (config.guard?.sessions === false) warn('`guard.sessions` is off here, so nobody is told. `runlist sessions` still shows it.');
  for (const { session, changing, files } of others) {
    if (changing.length) print(`${label(session)} [${stateLabel(session)}] said it is changing ${changing.join(', ')}.`);
    if (files.length) print(`${label(session)} [${stateLabel(session)}] has ${files.length} uncommitted ${files.length === 1 ? 'file' : 'files'} there: ${files.slice(0, LIST_LIMIT).join(', ')}${files.length > LIST_LIMIT ? ` and ${files.length - LIST_LIMIT} more` : ''}.`);
  }
  if (others.length) print('Keep their lines, and leave them out of your commit.');
  if (unclaimed) print(dim(`${unclaimed} ${unclaimed === 1 ? 'file' : 'files'} there ${unclaimed === 1 ? 'was' : 'were'} already changed by nobody known, and ${unclaimed === 1 ? 'is' : 'are'} not counted as yours.`));
}

export function runSessions(argv, config, { dryRun = false } = {}) {
  const asJson = argv.includes('--json');
  const [verb, ...places] = argv.filter(arg => arg !== '--json');
  if (verb === 'changing' || verb === 'done') return runChanging(verb, places, config, { asJson, dryRun });
  const all = argv.includes('--all');
  const fileAt = argv.indexOf('--file');
  if (argv.includes('--mine') && fileAt !== -1) die('Use --mine or --file, not both.');
  const survey = surveySessions(config);
  prune(config, survey, dryRun);
  if (argv.includes('--mine')) return runMine(survey, asJson);
  if (fileAt !== -1) return runFile(survey, argv[fileAt + 1], asJson);

  // A session that is over matters only for what it left behind.
  const shown = survey.sessions.filter(session => session.state === 'live' || session.you || session.files.length || session.changing.length
    || (session.state === 'unknown' && Date.now() - session.lastAt < 60 * 60 * 1000));
  if (asJson) { json({ checkout: survey.top, git: survey.git, sessions: shown.map(publicSession(survey)), unclaimed: survey.unclaimed }); return; }

  const live = shown.filter(session => session.state === 'live').length;
  const list = (files, indent) => {
    for (const file of all ? files : files.slice(0, LIST_LIMIT)) print(`${indent}${file}`);
    if (!all && files.length > LIST_LIMIT) print(dim(`${indent}+${files.length - LIST_LIMIT} more (--all)`));
  };
  print(`${live} live ${live === 1 ? 'session' : 'sessions'} in this checkout${survey.git ? ` · ${survey.changed} uncommitted ${survey.changed === 1 ? 'file' : 'files'}` : ''}`);
  for (const session of shown) {
    const state = stateLabel(session);
    print(`\n${bold(label(session))}${session.you ? ' (this session)' : ''}  ${session.state === 'live' ? green(`[${state}]`) : yellow(`[${state}]`)}`);
    for (const plan of session.plans) print(`  Plan: ${plan}`);
    if (session.changing.length) print(`  Changing: ${session.changing.map(folder => `${relative(survey.top, folder.path)} (said ${ago(folder.since)})`).join(', ')}`);
    if (session.files.length) {
      print(`  ${session.state === 'ended' ? 'Left uncommitted' : 'Uncommitted'}, last edit ${ago(Date.parse(session.files[0].editedAt))}:`);
      list(session.files.map(file => `${file.path}${file.sharedWith.length ? yellow(' (shared)') : ''}${file.certain ? '' : dim(' (maybe; committed since)')}`), '    ');
    }
    if (session.likely.length) {
      print(session.you ? '  Likely yours, changed there since you said so:' : '  Likely theirs, changed there since they said so:');
      list(session.likely.map(file => file.path), '    ');
    }
  }
  if (survey.unclaimed.length) {
    print(`\n${bold('Unclaimed')}  no session is recorded as changing these. A script, a formatter or a person may have.`);
    list(survey.unclaimed, '    ');
  }
}
