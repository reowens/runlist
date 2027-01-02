#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { resolveConfig, locateConfig } from '../src/config.mjs';
import { readPlanStage } from '../src/stages.mjs';
import { scopeFilingCoverage } from '../src/filing.mjs';
import { die, warn, levenshtein, isArchivedPath, toRepoPath } from '../src/util.mjs';
import { recordCliInvocation, recordGlobalError, sanitizeTelemetryArgv } from '../src/journal.mjs';
import { outsideHandoffs, outsideHandoffsLine } from '../src/handoffs-scope.mjs';
import { findRepeatFailureHint } from '../src/hints.mjs';
import { focusedCommandHelp, unsupportedCommandHelp } from '../src/help.mjs';
import {
  KNOWN_COMMANDS,
  canonicalCommand,
  commandDefinition,
  commandOwnsOption,
  commandPlanning,
  commandPolicy,
  commandUsage,
  validateCommandArgs,
  fileArgIndexes,
} from '../src/commands.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const QUERY_VALUE_FLAGS = new Set([
  '--type', '--status', '--keyword', '--owner', '--surface', '--module',
  '--domain', '--audience', '--execution-mode', '--updated-since', '--limit',
  '--sort', '--group', '--group-by', '--stage', '--summarize-limit', '--model',
]);

function requireCommandPolicy(command, policy) {
  if (policy) return policy;
  const correction = unsupportedCommandHelp(command);
  if (correction) die(`Unknown command: ${command}\n\n${correction}`);
  const matches = KNOWN_COMMANDS
    .map(cmd => ({ cmd, dist: levenshtein(command, cmd) }))
    .sort((a, b) => a.dist - b.dist);
  if (matches[0] && matches[0].dist <= 3) {
    die(`Unknown command: ${command}\n\nDid you mean \`runlist ${matches[0].cmd}\`?`);
  }
  die(`Unknown command: ${command}\n\nRun \`runlist --help\` for available commands.`);
}

function resolveExistingPath(input, config) {
  if (!input) return null;
  const candidates = [];
  if (path.isAbsolute(input)) {
    candidates.push(input);
    if (!input.endsWith('.md')) candidates.push(`${input}.md`);
  } else {
    candidates.push(path.resolve(config.repoRoot, input));
    if (!input.endsWith('.md')) candidates.push(path.resolve(config.repoRoot, `${input}.md`));
    for (const root of config.docsRoots || [config.docsRoot]) {
      candidates.push(path.resolve(root, input));
      if (!input.endsWith('.md')) candidates.push(path.resolve(root, `${input}.md`));
    }
  }
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

function applyPathScopeToIndex(index, config, inputs) {
  if (!inputs.length) return;

  const selected = new Set();
  for (const input of inputs) {
    // A handoffs-only project checks its prompts and nothing else; any other
    // path hears that planning is off (src/handoffs-scope.mjs).
    if (outsideHandoffs(input, config)) die(outsideHandoffsLine(input));
    const resolved = resolveExistingPath(input, config);
    if (!resolved) die(`Could not resolve check path: ${input}`);

    const stat = statSync(resolved);
    if (stat.isDirectory()) {
      const dir = path.resolve(resolved);
      const before = selected.size;
      for (const doc of index.docs) {
        const abs = path.resolve(config.repoRoot, doc.path);
        if (abs === dir || abs.startsWith(dir + path.sep)) selected.add(doc.path);
      }
      if (selected.size === before) {
        die(`No runlist documents found under check path: ${toRepoPath(dir, config.repoRoot)}`);
      }
      continue;
    }

    if (!stat.isFile() || !resolved.endsWith('.md')) die(`Check path is not a markdown file or directory: ${input}`);
    const repoPath = toRepoPath(resolved, config.repoRoot);
    if (!index.docs.some(d => d.path === repoPath)) {
      die(`Check path is outside configured docs roots: ${repoPath}`);
    }
    selected.add(repoPath);
  }

  if (index.scanCoverage?.failures) {
    const failures = index.scanCoverage.failures;
    index.scanCoverage = {
      complete: !failures.some(f => !f.path || selected.has(f.path)),
      failures: failures.filter(f => !f.path || selected.has(f.path)),
      excludedFailures: failures.filter(f => f.path && !selected.has(f.path)),
    };
  }
  index.docs = index.docs.filter(d => selected.has(d.path));
  index.errors = index.errors.filter(e => selected.has(e.path));
  index.warnings = index.warnings.filter(w => selected.has(w.path));
  index.countsByStatus = {};
  index.countsByType = {};
  for (const doc of index.docs) {
    const status = doc.status ?? 'unknown';
    index.countsByStatus[status] = (index.countsByStatus[status] ?? 0) + 1;
    const type = doc.type || 'unknown';
    if (!index.countsByType[type]) index.countsByType[type] = {};
    index.countsByType[type][status] = (index.countsByType[type][status] ?? 0) + 1;
  }
}

const NO_CONFIG = 'No runlist config found — using defaults. Run `runlist setup` to create one and carry over saved prompts and plans.';

// Help where planning is off (a handoffs-only project, src/handoffs-mode.mjs):
// the handoff verbs and the command that turns planning on, nothing else.
const HANDOFFS_HELP = `runlist v${pkg.version} — session handoffs (planning is off in this project)

Commands:
  baton <slug> @<draft-file>   Save a resume prompt for the next session (resume-<slug>)
  prompts                      List saved prompts
  prompts show <name...>       Read saved prompts without consuming them
  use [<name>]                 Resume a saved prompt (no name: the saved handoff)
  new prompt <name> @<file>    Save a prompt under a name of its own
  hud                          What a new session is told at startup
  setup                        Turn planning on (plans, docs and an index); prompts stay put

More help:
  runlist help statuses   Prompt statuses
  runlist <cmd> --help    Per-command details

Global flags: --config <path>  --dry-run/-n  --verbose  --version`;

// `runlist` alone where nothing has been set up or saved: somebody's first look.
const START = `runlist v${pkg.version} — save where you are, pick it up in your next session

Nothing is saved in this project yet, and there is nothing to set up first.

In Claude Code (\`runlist install claude\` adds the plugin):
  "Save where we are."             Claude writes a short note and saves it
  "Pick up where we left off."     In a new session, Claude continues from it

In a terminal:
  runlist save <name> @<file>      Save the note in <file>
  runlist resume                   Read the saved note
  runlist prompts                  List saved notes

Runlist can also manage plans and docs: \`runlist setup\` previews that first.
Every command: \`runlist --help\`
`;

const HANDOFFS_STATUS_HELP = `runlist help statuses — prompt statuses (planning is off in this project)

  pending    Saved for a later session. \`runlist use <name>\` resumes it.
  archived   Consumed or set aside; kept under docs/prompts/archived/.

Plan and doc statuses come with planning; \`runlist setup\` turns it on.`;

const HELP = {
  _main: `runlist v${pkg.version} — session handoffs, plans and docs in Markdown

Common commands:
  save <name> @<file>   Save where you are for the next session (same as baton)
  resume                Pick up the saved handoff (same as use)
  setup                 Guided project setup; preview changes before applying
  plans                 Live plans (excludes archived)
  show <file>           Plan/doc outline and open boxes; --section reads one section;
                        --agent-brief drafts a sub-agent brief from one section
  prompts               Prompt queue/admin (list, next, archive, new)
  briefing              Full briefing with plan counts + next steps
  agent-context         Compact bounded JSON context for agents
  workspace             Repositories in a workspace folder; commands there route to their owner
  set <status> [file]   Transition status (start work, finish, archive — all via target status)
  tick <file> <item>    Close a checklist box by line number or text (--undo reopens)
  new <type> <name>     Create plan/doc/prompt (pipe stdin or @path for body)
  use [<file-or-slug>]  Open a doc by type: prompt → consume, plan → start, doc → read
                        (no file: consume oldest pending prompt; outside an
                        agent session a prompt is printed, not consumed)
  baton [<plan>] @<file>  Save a resume prompt and release the plan in session
  archive <file>        Close out a plan (status → archived, move, update refs)

More help:
  runlist help all        Full command list
  runlist help statuses   Status vocabulary + transitions
  runlist <cmd> --help    Per-command details

Global flags: --config <path>  --root <name>  --type <t,…>  --dry-run/-n  --verbose  --version`,

  guard: `runlist guard — PreToolUse hook handler (reads the tool-call JSON on stdin)

Wire it into Claude Code as a PreToolUse hook to intercept the wrong-moves
sessions keep making, and to log every one for audit:

  {"matcher":"Bash|Read|Edit|Write","hooks":[{"type":"command","command":"runlist guard"}]}

Rules:
  commit-prompt  policy  git add/commit including a pending prompt:
                        untracked warns, tracked allows, local denies
  cat-prompt     warn  cat/less/head of a docs/prompts/*.md (use \`runlist use\`)
  read-prompt    warn  Read tool on a saved prompt (use \`runlist use\`)
  edit-status    deny  CHANGING a \`status:\` line — via Edit/Write or in-place
                       stream editors (sed -i, perl -pi, awk -i inplace).
                       Use \`runlist set <status> <file>\`. Edits that merely
                       carry an unchanged status: line as context don't fire.
  others-files   stop  a Git command that would take or discard files not recorded
                       as this session's while others share the checkout.
                       The same command again within 10 minutes goes through
                       (others-files-repeat)
  others-file-open     a line when opening a file another live session changed
  others-folder-open   a line when opening a file in a folder another session
                       said it is changing (\`runlist sessions changing\`)
                       \`guard: { sessions: false }\` turns these four off

\`guard: { deny: false }\` in runlist.config.mjs drops edit-status back to
warn-only. Every catch is appended to the cross-repo misuse log. Disable the
guard entirely with RUNLIST_GUARD=0. Read the log with \`runlist misuse\`; when one
rule trips ≥3× in 7 days in a repo, \`runlist hud\` opens the next session there
with a one-line recap naming the habit to break.

The guard also notes which files a session changes, for \`runlist sessions\`:
file names, words in a command that look like one, and times, never the
command itself, in .runlist/sessions/. RUNLIST_GUARD=0 stops that too.`,

  install: `runlist install [<host>] — install runlist's integration into an agent host

  runlist install                report what is installed for each known host
  runlist install claude         install the Claude Code plugin (marketplace + plugin)
  runlist install codex          install/refresh the Codex plugin (personal marketplace)
  runlist install codex --remove take runlist's hooks out of your Codex hooks.json
  runlist install opencode       install/refresh the OpenCode plugin (global config dir)
  runlist install opencode --remove
  runlist install opencode --path <dir>   write to a specific plugin directory
  runlist install opencode --force        overwrite a runlist.js runlist did not write

The CLI on its own gives an agent no orientation and no session identity. Each
host gets that a different way:

  claude    Drives \`claude plugin marketplace add ${'reowens/runlist'}\` +
            \`claude plugin install runlist@runlist\`. This is the FIRST install;
            \`runlist update\` only refreshes a plugin already present (it skips
            with "plugin not installed"), and the README's slash commands only
            work from inside a session. Without the \`claude\` CLI on PATH the
            two in-session commands are printed instead.
            It also repairs a plugin Claude lists as "failed to load: Marketplace
            runlist not found" — an install record whose marketplace registration
            is gone — by re-adding the marketplace and updating the plugin. If
            Claude refuses the marketplace, ~/.claude/settings.json declares it
            under extraKnownMarketplaces with a source that no longer matches;
            runlist names the field but never edits that file.

  codex     Copies the npm-packaged runlist-codex plugin into the personal
            marketplace and invokes \`codex plugin add\`. It supplies a compact
            skill, and adds SessionStart orientation and a PreToolUse guard to
            your ~/.codex/hooks.json, leaving your other hooks where they are.
            Start a new thread and trust them once in /hooks; updating runlist
            does not change them. \`codex plugin remove\` leaves them running, so use
            --remove as well. CODEX_THREAD_ID remains the ownership identity.

  opencode  Writes one auto-discovered plugin file. OpenCode has no plugin
            registry but globs \`{plugin,plugins}/*.{ts,js}\` under its global
            config dir, so no opencode.json edit is needed. It supplies two
            things the CLI cannot get on its own:
              - Per-session ownership identity. OpenCode exports no session id
                to a tool shell, so without it every session in one OpenCode
                process shares one identity and can release the others'
                in-session plans.
              - The \`runlist hud\` primer at session start, the equivalent of
                Claude Code's SessionStart hook. OpenCode's Claude Code
                compatibility covers skills and the system prompt — not hooks —
                so nothing else runs it.
            The file is version-stamped and refreshed by \`runlist update\`. A
            \`runlist.js\` without that stamp is treated as hand-authored and is
            never overwritten or removed without --force.

The Claude Code plugin carries its own copy of runlist and needs Node.js 22
or newer. For Codex and OpenCode, warns before installing if no persistent
CLI is on PATH. Temporary npx, pnpm dlx, bunx, Yarn wrapper bins and
npm-injected project bins do not count. Run \`npm install -g runlist@latest\`, then restart/reload the host.
--json reports persistentCliMissing only when true.

Writing outside the repo is why this is an explicit verb: \`runlist doctor\`
reports a missing integration but never installs one.`,

  update: `runlist update — update the CLI and already installed host integrations

  runlist update                 update the CLI on PATH and installed integrations
  runlist update --verbose       show every command as it runs, not one line per update
  runlist update --check         report CLI vs plugin versions, do nothing (network-free)
  runlist update --check --json  offline executable/profile/source report; no host programs run
  runlist update --cli-only      only the PATH CLI (npm global or pinned; pull checkout links manually)
  runlist update --plugin-only   only installed host integrations
  runlist update --host codex    only this installed host integration (no npm CLI/GUI update)
  runlist update --host claude --claude-config /absolute/profile --claude-bin /absolute/native/claude

--host accepts claude, codex or opencode and conflicts with --cli-only.
Repeat --claude-config to select separate profiles; shared stores update once.
--claude-bin preserves the chosen executable path. Unknown wrapper/profile
mapping requires an explicit native binary; no profile is guessed.
Missing integrations stay missing during update; use install or an explicitly
selected doctor repair. Unmarked files remain user-owned. Catalog/source parity
and installed records are checked separately from live activation, which still
requires reload/trust. Unpublished checkout differences are labelled separately.

The plugin and CLI ship in lockstep; a release bumps both. Updating the plugin
requires a session restart (or /reload-plugins) to apply. The plugin step needs
the \`claude\` CLI on PATH — otherwise it prints the \`/plugin update\` command to
run from a session instead. The OpenCode file is refreshed in the same run when
it is present and behind. The hosts are independent, so a failing step does not
stop the others: every step runs, the failures are listed together, and the
exit code is 1. A plugin whose marketplace registration is gone gets the
marketplace re-added before the update (see \`runlist install claude\`).`,

  errors: `runlist errors — the newest failed runlist commands, newest first

Every runlist command that fails (an error, or a non-zero exit such as
\`check\` finding errors) appends one line to ~/.claude/logs/runlist-errors.log
(RUNLIST_ERROR_LOG_DIR moves it): when, the command with secrets redacted, and
the error's one-line message. It rolls over at 5 MB or a new version, retaining
up to eight backups for 30 days; this reads all retained files. Dry runs and the session-start hud are
never logged.

  runlist errors                 last 20
  runlist errors --limit 50      last N (--tail is the same)
  runlist errors --repo <name>   only failures in a matching repo
  runlist errors --by-family     group all retained failures by actionable family
  runlist errors --json          [{ at, command, message, repo, exit }]`,

  misuse: `runlist misuse — read the cross-repo guard log (~/.claude/logs/runlist-misuse.log,
merged by time with the legacy dotmd-misuse.log that older CLIs wrote)

  runlist misuse                last 20 intercepted wrong-moves
  runlist misuse --tail 50      last N
  runlist misuse --by-rule      counts per rule (deny/warn split)
  runlist misuse --repo <name>  filter by repo
  runlist misuse --json         machine-readable

Populated by the \`runlist guard\` PreToolUse hook — see \`runlist help guard\`.`,

  // Full command list — opt-in via \`runlist help all\`. Kept exhaustive so the
  // top-level \`--help\` can stay terse without losing discoverability. When you
  // add a new command, add it here too.
  'help:all': `runlist v${pkg.version} — full command list

View & Query:
  hud [--json]                      Session-start handoff orientation + pending-prompt triage
  (no command) [--verbose] [--json] List docs grouped by status
  briefing [--json]                 Full briefing with plan status counts + next steps
  context [--summarize] [--json]    Full briefing (LLM-oriented; use --json --compact for bounded JSON)
  agent-context [--json]            Compact bounded JSON context for agents
  focus [status] [--json]           Detailed view for one status group
  query [filters] [--json]          Filtered search (--status, --keyword, --body, --stale, etc.)
  grep <term>                       Keyword search incl. document bodies (query --keyword --body --all)
  plans                             Live plans (excludes archived; --include-archived for all)
  plans --tree                      Live plans under their parents, plans with no parent last
  app [document] [--port 5173]      Local Markdown document library with reviewed saves and draft recovery
  use [<file-or-slug>]              Open a doc by type: prompt → consume, plan → start, doc → read
                                    (a doc over 500 lines prints its brief; --full prints it whole)
  baton [<plan>|<slug>] @<draft>     Save a resume prompt; releases the plan + prints the commit when one is in-session
  prompts [list|show|archive|new] Prompt admin (list / peek / archive / save). Use \`runlist use\` to consume.
  stale                             Stale docs (preset)
  actionable                        Docs with next steps (preset)

Analyze:
  stats [--json]                    Doc health dashboard
  health [--json]                   Plan velocity, aging, and pipeline health
  coverage [--json]                 Metadata and configured filing coverage
  graph [--dot] [--json]            Visualize document relationships
  deps [file] [--json]              Dependency tree or overview
  modules [--sort cleanup] [--json] Module dashboard (plans grouped by module)
  module <name> [--json]            Plans for one module, grouped by status
  surfaces [--json]                 List configured surface taxonomy
  unblocks <file> [--json]          Show what completes when this doc ships
  diff [file] [--summarize]         Show changes since last updated date
  summary <file> [--json]           AI summary of a document
  model [start|stop|use|cap]        The local model: server, which model, memory cap
  glossary <term> [--list] [--json] Look up domain terms + related docs
  record <file> <action> --note <reason> Act on a native decision
  decision <file> <id> --disposition <state> --note <reason> Record an outcome
  decisions [doc|id] [--all|--check] Open and held decisions, read from the corpus
  show <file...> [--section <h>]    One document's card, outline and open boxes with line numbers; one section
  show [<file> --section <h>] --agent-brief  A sub-agent brief outline, with that section quoted and its cited files
  xref <file...> | --check         Cross-references: what names it, its decisions, its cited code
  history <plan> | --find <text>    A plan's records, before and after, links, commits, decisions; where a text came from

Validate & Fix:
  doctor [--apply]                  Auto-fix everything: refs, membership, lint, long fields, dates, index (preview by default)
  doctor --caps [--check]           Report plan line and KB overages and optionally fail on regressions
  doctor --transactions             Report/clear wedged mutation transactions (run this if mutations refuse repo-wide)
  doctor --migrate-hubs [--apply]    Preview migrating ordered hub fields (apply writes)
  doctor --claims                   Report/release plan claims held by sessions that are gone ("busy in another session")
  self-check                        Project/version skew diagnostic (alias: doctor --project)
  lint [files...] [--fix]                      Check and auto-fix frontmatter issues
  fix-refs [--dry-run]              Auto-fix broken reference paths + body links
  refs <old> <new> [--fix]          Report (or rewrite) code-root citations of a moved document
  refs repair [--fix]               Same, for every archived document still cited at its old path
  fix-membership [<hub>...]         Add unambiguous missing child parent_plan back-references
  sync-status [<hub>...] [--adopt]  Rewrite hub table rows whose printed status drifted from the plan

Lifecycle:
  use <file>                        Open a plan (mark in-session + print it) or consume a prompt
  set <status> <file>               Change a document's status (frontmatter write; archive also moves the file)
  tick <file> <line|text>           Close a checklist box (--undo reopens it; --note appends evidence); writes the working tree only
  blockers                         Blocked [!] boxes in live documents, grouped by blocker
  boxes [file...] [--label <word>] [--since <date>]  Open boxes in live documents, by document
  children <plan>                  A plan's children, by parent_plan (alias: child)
  parent <plan> <parent> | --clear  Put a plan under a parent plan, or take it out
  hubs [--json]                    List coordination hubs and their next available plan
  hub <hub> | hub show|next|add|remove|reorder <hub>
                                    Inspect a hub, start its next plan or change its members
  roadmap [<hub>] [next]            Tier-3: show a roadmap (runlists + rolled-up progress), or pick up its next action
  roadmaps                          List roadmap hubs (the Roadmaps dashboard)
  status <file> <status>            Transition document status (deprecated; prefer \`set\`)
  archive <file>                    Archive (status + move + update refs)
  yardstick show [plan]             Read the product goal beside a plan's delivery
  yardstick mark|close|fold|clear   Record an explicit owner assessment
  bulk archive <f1> <f2> ...        Archive multiple files at once
  ship [patch|minor|major]          Regen + commit + bump in one step (default: patch)
  bulk-tag [files...]               Tag pre-existing untagged .md files
  touch <file>                      Bump updated date
  touch --git [<file>...]           Sync dates from substantive git history
  rename <old> <new>                Rename doc and update all references
  split <plan> --section <h> --to record|child <slug>|<plan>  Move a section out whole, repairing its links and citations (--apply writes)
  migrate <field> <old> <new> [f...]Batch update a frontmatter field value (optional file filter)

Create & Export:
  new <type> <name> [body]          Create doc of given type (plan, doc, prompt)
  index [--print]                   Generate/update docs.md index block
  export [--format md|html|json]    Export docs as markdown, HTML, or JSON

Setup:
  setup [--yes] [--json]            Guided setup, meaningful first plan and selected document adoption
  init                              Create starter config + docs directory
  config show|get|set                Inspect project layout/policy; explicitly edit prompt tracking
  install [claude|codex|opencode]  Install the agent-host integration (no arg = status)
  update [--check|--cli-only|--plugin-only]  Update the CLI + Claude Code plugin (--check reports skew, no network)
  statuses [list|add|set|remove|migrate]  Manage per-project status taxonomy
  help statuses                     Full status vocabulary + unstuck-actions + transitions
  watch [command]                   Re-run a command on file changes
  desktop [install|--app <path>]    Install or open the optional native GUI
  completions <shell>               Shell completion script (bash, zsh)
  sessions [--mine|--file <path>|--all|--json]
                                    Agent sessions in this checkout and whose uncommitted files are whose
  sessions changing <folder>...    Tell the others what you are about to change; \`sessions done\` ends it
  journal [--tail N|--errors|--by-command|--session id|--since iso|--json]
                                    View opt-in JSONL command journal (enable: RUNLIST_JOURNAL=1 or journal: true)
  errors [--limit N] [--json]       The newest failed runlist commands, from the cross-repo error log

Global Options:
  --config <path>        Explicit config file path
  --root <name>          Filter to a specific docs root
  --type <t1,t2>         Filter by document type (plan, doc, prompt)
  --dry-run, -n          Preview changes without writing anything
  --verbose              Show config details and doc count
  --help, -h             Show help (per-command: runlist <cmd> --help)
  --version, -v          Show version`,

  overview: `runlist — list docs grouped by status (run with no command)

Options:
  --verbose              Show full details per doc
  --json                 Output full index as JSON (same as runlist json)`,

  json: `runlist json — full index as JSON

Outputs the complete document index as JSON to stdout.`,

  // Help topic accessed via \`runlist help statuses\` (not a command — see dispatch
  // below). Single-source-of-truth for the built-in status vocabulary across all
  // three doc types. User-defined types/statuses live in config; introspect them
  // with \`runlist statuses list\`.
  'help:statuses': `runlist help statuses — status vocabulary, unstuck-actions, and transitions

Every document has a \`type:\` field; each type has its own valid statuses.
Status validation is type-aware (type > root > global). To inspect or edit
the status taxonomy in a specific project, use \`runlist statuses list\`.

────────────────────────────────────────────────────────────────────
plan statuses (each maps to a distinct unstuck-action)

  in-session     A Claude session is working on it now.
                 \`runlist use <file>\` marks it in-session and prints the plan.

  active         Ready to be worked on.
                 \`runlist use <file>\` → in-session.

  planned        Queued for future work, not yet ready to execute.
                 Transition to active when ready to start.

  blocked        External arrival wait — monitor.
                 Hardware, vendor delivery, third-party rollout. Quiet
                 (skipStale) — you can't speed it up by nagging.

  partial        Shipped + deferred tail — spawn successor plans.
                 Plan body should reference the successor plan(s). Quiet.

  paused         Started but stopped mid-work — re-evaluate to resume.
                 Short stale window (3 days) so resume-decisions don't decay.

  awaiting       Needs human input/decision — chase the answer.
                 NOT quiet — generates stale pressure so pings aren't forgotten.

  queued-after   Sequenced behind another plan — check predecessor.
                 Quiet. Can start once the predecessor ships.

  archived       No longer relevant; auto-moved to archive directory.

Canonical transitions:
  active → in-session              \`runlist use <file>\` (or \`runlist set in-session <file>\`)
  in-session → active              \`runlist set active <file>\`
  in-session → partial             \`runlist set partial <file>\`
  in-session → awaiting            \`runlist set awaiting <file>\`
  any → archived                   \`runlist set archived <file>\` (or \`runlist archive\`)

────────────────────────────────────────────────────────────────────
doc statuses

  draft          Work-in-progress reference doc.
  active         Living document, kept up-to-date.
  review         Awaiting peer review.
  reference      Stable canonical reference (excluded from stale checks).
  deprecated     Superseded but kept for history.
  archived       No longer relevant; moved to archive directory.

────────────────────────────────────────────────────────────────────
prompt statuses

  A prompt has two states and no third.

  pending        Ready for the next session to consume.
                 \`runlist prompts use <file>\` prints body + archives atomically.
                 \`runlist prompts next\` does the same for the oldest pending.
                 Outside an agent session both only print, and the
                 prompt stays pending.

  archived       Consumed prompt; body preserved in the archive directory,
                 which is the only directory a prompt ever moves into.

  \`held\`, \`shelved\` and \`claimed\` were removed 2026-08-30, along with
  \`prompts hold\` / \`unhold\` / \`shelve\` / \`unshelve\` and the
  prompts/held/ bucket. A prompt directs work, so parking one instead of
  archiving it left work state outside the plan that owns it, fighting with
  that plan's own status. If a prompt should not be consumed, lift its content
  into the plan and archive the prompt.

────────────────────────────────────────────────────────────────────
Related commands:
  runlist statuses              Inspect/manage per-project status taxonomy
  runlist status <f> <new>      Transition a document's status
  runlist briefing              See plans grouped by status
  runlist plans --status <s>    Filter live plans by status
  runlist hud                   Command primer + pending-prompt triage

Run \`runlist statuses list --type plan\` to see the full set (including any
project-specific custom statuses) with their flags.`,

  completions: `runlist completions <bash|zsh> — output shell completion script

Add to your shell config:
  bash: eval "$(runlist completions bash)"
  zsh:  eval "$(runlist completions zsh)"`,

  sessions: `runlist sessions — who works in this checkout, and whose uncommitted files are whose

Usage:
  runlist sessions                 # live sessions, their plans and uncommitted files
  runlist sessions --mine          # this session's files to commit, one per line
  runlist sessions --file <path>   # who changed one file, and when
  runlist sessions changing <folder|file>...   # tell the others what you are about to change
  runlist sessions done [<folder|file>...]     # you are finished there (default: everywhere)

The guard hook records each file an agent session edits, or changes with a
shell command that names it, in .runlist/sessions/ on this machine. Git says
which of them are still uncommitted. Session names come from Claude Code when
it is installed. The same hook tells a session when it opens another's file, and
stops a commit or discard that would include one: see \`runlist guard --help\`.

  (shared)     another session edited the file too
  (maybe)      the file was committed after the session's edit, and differs again
  Unclaimed    no session is recorded. A script or formatter can change files its
               command does not name, so this never means "free to take"
  Likely       nobody is recorded, but one session said it is changing that folder
               and the file changed after it said so

\`changing\` is for work whose files no command names: a script, a formatter, or
several agents in one folder. Any other session that opens a file there gets one
line about it, and a commit or discard of a likely file is stopped like one of
theirs. It ends with \`done\`, when the session ends, or after 4 hours; saying it
again starts the 4 hours over. It also shows who else is working there. It
reserves nothing, and it never makes a file count as yours without a check.

--mine leaves out shared and maybe files and names them on stderr: read their
diff first. It also names there the files it credits to a shell command. A session that ended is listed while a file it changed is
uncommitted. Its log is removed after 14 days without one.

Options:
  --all                  List every file (default: 10 for each session)
  --json                 Output as JSON`,

  journal: `runlist journal — view opt-in command-usage journal

runlist's primary user is an agent (per docs/audit-example-project.md F17),
but the CLI gives no usage signal by default. Turn on the journal and every
invocation appends one JSONL line to .runlist/journal.jsonl with argv, exit
code, elapsed ms, session id, and (on error) a single-line err message.

Enable:
  - env:    RUNLIST_JOURNAL=1
  - config: \`export const journal = true;\` in runlist.config.mjs

The env var beats config (RUNLIST_JOURNAL=0 forces off). The journal is
default-off so non-agent users don't pay the size/PII cost.

Reader options:
  --tail N            Last N entries (default: 20 when no other filter)
  --errors            Only non-zero exits
  --session <id>      Only entries from one session
  --since <iso>       Only entries with ts >= iso
  --by-command        Group by argv[0]: count, median ms, error rate
  --help-topics       Help topic counts, sessions, versions, retained denominator
  --json              Emit selected entries as a JSON array

Storage:
  Rotates to .runlist/journal.jsonl.1 at >5MB, or when the oldest entry is
  >30 days.
  Up to eight backups are retained for 30 days; readers include them.
  Help calls record only topic and outcome, without authored arguments.
  Passive context, HUD, and dry runs remain excluded from the journal.

Examples:
  RUNLIST_JOURNAL=1 runlist plans
  runlist journal --tail 5
  runlist journal --errors
  runlist journal --by-command
  runlist journal --help-topics --json
  runlist journal --since 2025-01-01 --json`,

  query: `runlist query — filtered document search

Filters:
  --type <t1,t2>         Filter by type (plan, doc, prompt)
  --status <s1,s2>       Filter by status (comma-separated)
  --keyword <term>       Search title, summary, state, path
  --body                 Extend --keyword into document bodies (lazy scan, shows matching-line excerpts)
  --module <name>        Filter by module
  --surface <name>       Filter by surface
  --domain <name>        Filter by domain
  --owner <name>         Filter by owner
  --updated-since <date> Only docs updated after date
  --stale                Only stale docs
  --has-next-step        Only docs with a next step
  --has-blockers         Only docs with blockers
  --checklist-open       Only docs with open checklist items
  --sort <field>         Sort by: updated (default), title, status
  --stage <word>         Filter ships stage; @unset selects missing values
  --group-by <field>     Group by: stage, module, surface, owner (plans view)
  --group <field>        Alias for --group-by
  --limit <n>            Max results (default: 20)
  --all                  Show all results (no limit)
  --git                  Use git dates instead of frontmatter
  --json                 Output as JSON
  --summarize            Add AI summaries to results
  --summarize-limit <n>  Max docs to summarize (default: 5)
  --model <name>         Model for AI summaries`,

  grep: `runlist grep <term> — keyword search across frontmatter AND document bodies

Alias for \`runlist query --keyword <term> --body --all\`. Answers "which doc
discussed X?" with full doc cards (type, status, updated, path) plus 1-2
matching-line excerpts per body hit — instead of raw-grep's bare paths.

Bodies are read lazily: frontmatter filters run first, only surviving
candidates are opened. Archived docs are included but clearly labeled.

Composes with the usual query flags:
  runlist grep skipStale                     everything mentioning skipStale
  runlist grep retries --type plan           only plans
  runlist grep retries --status active       only active docs
  runlist grep retries --limit 5             cap results (default: unlimited)
  runlist grep retries --json                machine-readable (bodyMatches per doc)`,

  ship: `runlist ship [patch|minor|major] — commit + bump in one step

Bundles the release steps into a single command:
  1. Auto-stage every dirty file matching the release allowlist
     (src/, test/, bin/, docs/, plugins/, .claude-plugin/,
     .claude/commands/, package*.json, runlist.config*.mjs, README.md,
     CLAUDE.md, .gitignore). A real ship refuses while anything outside
     the allowlist is dirty; dry-run reports those files without changing them.
  2. Commit with an auto-generated \`chore: release <version>\` message.
  3. Run \`npm version <bump>\` to bump package.json, tag, push, run
     the publish workflow, and reinstall locally.

(Per-repo \`.claude/commands\` scaffolding is retired — the runlist plugin's
SKILL.md is canonical now — so ship no longer regenerates anything.)

Options:
  --dry-run, -n          Show what would happen without staging or bumping.

Defaults to patch. Pass \`minor\` or \`major\` to bump those instead.

Network failures after the version tag exists are resumed with
\`npm run release:resume\`. Never push tags or publish manually.`,

  set: `runlist set <status> [<file-or-slug>] — change a document's status
runlist set [<file-or-slug>] --next-step "…" [--current-state "…"] — write its next step

Writes the new status into the file's frontmatter. In-session plans carry a
local, gitignored ownership record under .runlist/ so one session cannot release
another session's work.
  - target is an archive status → archive the file (move + ref update)
    Plans require a completed \`## Closeout\` section.
  - everything else             → plain frontmatter status bump

<file-or-slug> resolves like \`runlist use\`/\`archive\`: exact path first, then
a unique bare slug / basename across the doc roots (\`set paused auth-revamp\`).
Ambiguous slugs error with the candidate list instead of guessing.
When the path is omitted, exactly one plan must be owned by this session.
Claude Code and Codex session IDs are recognized automatically (Codex exports
CODEX_THREAD_ID to every tool shell), as is OpenCode (via OPENCODE_PID — per
OpenCode process, not per session). Other hosts must set RUNLIST_SESSION_ID;
anonymous ownership mutations fail closed.
Pickup hooks use at-least-once delivery with a stable operationId; hook side
effects must deduplicate that ID.

Options:
  --note "<text>"        Append the reason to \`## Version History\` in the
                         same call (creates the section if missing). Saves
                         the status-change + worklog-edit round-trip.
  --no-index             Skip index regen (see \`runlist archive --help\`).
  --show-files           Append \`files: …\` footer.
  --next-step "<text>"   Write next_step (status optional).
  --current-state "<text>"  Write current_state (status optional).
  --force                Recover another session's plan (explicit path required),
                         or set a closed-box status while boxes are open.
  --dry-run, -n          Preview without writing.

Examples:
  runlist set in-session docs/plans/x  # mark a plan in-session
  runlist set docs/plans/x --next-step "Wire the retry path"
  runlist set active docs/plans/x --next-step "Review the parser" --current-state "Parser merged"
  runlist set partial docs/plans/x --note "tail tracked in y.md"
  runlist set archived docs/plans/x    # archive a specific plan
  runlist set active                   # release this session's sole owned plan

Fields: --next-step and --current-state write next_step and current_state
(one line each, caps 800 and 1500 characters). With no status they write in
place and leave the status and any claim as they are; a plan another session
holds is refused as a status change is. They do not combine with in-session
or an archive status. During a handoff, \`runlist baton --done --next-step "…"\`
writes next_step and confirms the handoff.

Closed boxes: a status declared with \`requiresClosedBoxes: true\` in the
config's \`types.<type>.statuses\` refuses this command while the document
has an open box, naming the count. A string value is the line the refusal
prints, with {slug} and {path} filled in. --force sets the status anyway.

To open a plan (mark in-session AND print its body), use \`runlist use <file>\`.`,

  tick: `runlist tick <file-or-slug> <line|text> — close one checklist box

Turns \`- [ ]\` (or a partial \`- [~]\`) into \`- [x]\` and bumps \`updated\`.
<line|text> is the box's line number as \`runlist show\` prints it, or a piece
of the box's text (case-insensitive) that names one box. Boxes inside code
fences are not boxes, as in \`show\`. A missing or ambiguous item is refused
with the candidate boxes listed; a box already in the target state is left
alone.

It writes the working tree only and never stages or commits, so the change
rides the next commit of the work it records. Like hand edits, it does not
check which session holds the plan.

Options:
  --undo                 Reopen a ticked box (\`- [x]\` → \`- [ ]\`).
  --note "<text>"        Append the evidence to the box line (one line).
  --dry-run, -n          Print the line it would write.

Examples:
  runlist tick docs/plans/x 42
  runlist tick docs/plans/x "retry budget" --note "(commit abc1234; 12 tests pass)"
  runlist tick docs/plans/x 42 --undo

A status configured with \`requiresClosedBoxes\` refuses \`runlist set\` while
any box is open; see \`runlist set --help\`.`,

  status: `runlist status <file> <new-status> — transition document status

Moves the document to the new status. If transitioning to an archive
status, automatically moves the file to the archive directory and
regenerates the index (if configured).

Options:
  --no-index             Skip index regen (useful in concurrent-session repos
                         doing path-limited commits — see \`runlist archive --help\`).
  --show-files           Append \`files: …\` line to stderr (see \`runlist archive --help\`).

Default plan statuses (each maps to a distinct unstuck-action):
  in-session     A Claude session is working on it now
  active         Ready to be picked up
  planned        Queued for future work
  blocked        External arrival wait — monitor (hardware, vendor, rollout)
  partial        Shipped + deferred tail — spawn successor plans
  paused         Intentionally set aside — re-evaluate to resume
  awaiting       Needs human input/decision — chase the answer
  queued-after   Sequenced behind another plan — check predecessor
  archived       No longer relevant; auto-moved to archive directory

Run \`runlist help statuses\` for the full vocabulary across all doc types
(plan, doc, prompt) plus canonical transitions and related commands.

Use --dry-run (-n) to preview changes without writing anything.`,

  check: `runlist check — validate frontmatter and references

By default the warning list is suppressed: you see counts plus a one-line
pointer to \`runlist doctor\` (auto-fix) or \`runlist check --verbose\`
(per-doc detail). Errors are always shown in full.
With \`filing\` enabled in config, reports missing/multiple/uncategorized plan
homes from status-bearing subject rows. These are warnings, never auto-filed.
A live plan over \`planSize.warnKB\` (default 50) or \`planSize.problemKB\`
(default 100) is a warning that lists its largest sections and suggests
consolidating it or splitting it into child plans or a history record.

Options:
  --verbose              Show every warning per-doc (with category collapse
                         applied — high-frequency auto-fixable categories
                         summarize to a one-line bulk-fix hint).
  --no-collapse          Like --verbose but disables category collapse too —
                         every warning prints raw.
  --errors-only          Show only errors, suppress warnings entirely
  --fix                  Auto-fix broken refs, lint issues, and regenerate index
  --fix-citations        Rewrite a \`<doc>.md:N\` or \`#LN\` line citation whose
                         text git places exactly at a new line of the same
                         doc. Drifted citations are warnings either way; a
                         citation is read against its target as of the commit
                         that last changed the citing line. \`citations\` in
                         config skips files ({ skip, skipArchived, skipDated })
                         or turns the pass off (false).
  --json                 Output errors and warnings as JSON (always full detail)
  --min-docs <n>         Fail if fewer than <n> docs were scanned — a floor that
                         tells "nothing is wrong" apart from "nothing was looked
                         at". Overrides \`minDocs\` in config for this run;
                         skipped when checking specific paths.
  --dry-run, -n          Preview fixes without writing (with --fix)`,

  archive: `runlist archive <file-or-slug> — archive a document

Sets status to 'archived', moves to the archive directory, auto-updates
references in other docs, and regenerates the index. Links to a saved prompt
are left as they are; \`runlist fix-refs\` repoints them.

For a plan, write what shipped or why it closed under \`## Closeout\` first.
A history note, comments and blank template labels do not count. The same
requirement applies with \`--force\` and custom archive statuses.
Open deploy blockers and deployments still owed according to the repository's
\`owedDeploys\` reader prevent archival. Without a reader, plans still marked
\`ready-to-deploy\` cannot be archived.

<file-or-slug> resolves like \`runlist use\`: an exact path wins, but a bare
slug / basename (e.g. \`archive resume-foo\`) falls back to a recursive
basename match under the doc roots. An ambiguous basename (the same name in
two places) errors with the candidate list instead of guessing.

Options:
  --note "<text>"        Append \`Archived — <text>\` to \`## Version History\`
                         in the same call (creates the section if missing).
  --no-index             Skip index regen. Use when multiple sessions are
                         working concurrently and you want a path-limited
                         commit that doesn't pull other agents' uncommitted
                         index changes into your staging area. Run \`runlist index\`
                         later (or wire it into a commit hook) to refresh.
  --show-files           Append a final \`files: a b c …\` line to stderr
                         listing every doc/index path the command touched
                         (deduped, sorted, repo-relative). Lets agents do
                          \`git add\` with the exact set instead of guessing.
  --force                Recover another session's plan (explicit path required).
  --closeout-template    If the plan lacks \`## Closeout\`, add the one from
                         your plan template (or the standard one) in place
                         and stop. Fill it in, then rerun archive.
                         A completed closeout is preserved when archiving.
  --fix-refs             Also repoint what the move only lists: Markdown links
                         in files it does not edit, and code references (see
                         \`runlist refs --help\`). Not for a saved prompt.
  --dry-run, -n          Preview changes without writing anything.`,

  yardstick: `runlist yardstick — compare a plan with the owner's product goal

Configure one repository-relative Markdown source:
  export const yardstick = 'docs/product-yardstick.md';

  runlist yardstick show [plan] [--json]
  runlist yardstick mark <plan> serves [--reason "why"]
  runlist yardstick close <plan> --reason "why"
  runlist yardstick fold <plan> --into <replacement-plan> --reason "why"
  runlist yardstick clear <plan>

Show is read-only. Pickup cards display the same goal and literal delivers field.
Close/fold archive the plan and require a completed \`## Closeout\` section.
Clear removes an assessment; it does not reopen an archived plan. Assessment
commands record explicit owner choices and never infer fit. Changed goal bodies
label older assessments for review. Writes support --dry-run, --json and
--no-index; they respect ownership and preserve archive/reference repair.
The feature is optional. No model, provider or server is required.`,

  coverage: `runlist coverage — metadata and configured plan-filing coverage

Shows which docs are missing surface, module, or audit metadata.
With \`filing\` enabled in config, also lists direct/inherited plan homes,
their hub row locations and categories, and the three filing defect counts.

Options:
  --json                 Machine-readable JSON output`,

  focus: `runlist focus [status] — detailed view for one status group

Shows detailed info for all docs matching the given status (default: active).

Options:
  --json                 Output as JSON`,

  hud: `runlist hud — actionable triage for session start

Prints pending prompts, this session's owned plan, and actionable notices.
Before the first saved handoff, a configured repo with no pending prompts or
owned plan gets one orientation line. Otherwise silent when nothing needs
attention. --json returns structured state and the check-error count.
Distinct from \`runlist briefing\`, which dumps the full plan-status pipeline and per-plan next_step bodies (kilobytes
on large repos). Use hud for ergonomic session boot; use briefing for
explicit "give me the full picture."

The pending-prompts line says to resume only when asked, via
\`runlist use <name>\`. --prompt-submit reads a hook JSON payload from stdin:
save requests get baton instructions; pickup requests get a distinct hint only
when prompts are pending. Text hooks read prompt frontmatter and ownership
records without building the index.

Recommended SessionStart hook (in ~/.claude/settings.json):
  "SessionStart": [{ "hooks": [{ "type": "command", "command": "runlist hud", "timeout": 5 }] }]

Options:
  --prompt-submit        Request-specific save/pickup hint (hook JSON on stdin)
  --subagent             Compact workflow primer for child agents
  --json                 Output as JSON ({ owned, prompts, errors, previousSelf,
                         fleet, recentRejections, misuseRecap, drift })`,

  workspace: `runlist workspace — the repositories in a workspace folder

A folder that holds several repositories, and is not one itself, lists them
in \`.runlist/workspace.mjs\`:

  export const members = { app: 'app', infra: 'infra' };
  export const maxLines = 40;   // optional: lines shown per member

Run in that folder, every command runs in the member that owns it, with that
member's own config: a path inside a member (or a path or name that exists in
exactly one) picks it, and \`--repo <name>\` names it. Reads with no owner
(\`plans\`, \`prompts\`, \`hud\`, \`briefing\`, …) run in every member and
print each one under its name. A write with no owner is refused with the
member list; a handoff saved in the folder stays in its \`.runlist/prompts/\`.
Inside a member, \`<member>:<path>\` in a reference field names a document in
another member; one that is not checked out is reported, not an error.

This command lists the members, their configs and their open plan and prompt
counts. Inside a repository it lists the workspace above it, if any.

Options:
  --json                 Output as JSON`,

  briefing: `runlist briefing — comprehensive live-work summary

Shows every live plan with its next step, plus doc/research counts and health.
Output grows with the corpus; use \`runlist plans\` for compact orientation or
\`runlist agent-context\` for structured agent context.

Options:
  --json                 Output as JSON`,

  context: `runlist context — full briefing (LLM-oriented)

Generates a status briefing designed for AI/LLM consumption. The default
JSON form is the full index grouped by type/status; use --compact for bounded
agent-safe JSON.

Options:
  --json                 Output as JSON
  --compact              With --json, return counts + bounded next-action lists
  --sections <names>      With --json --compact, select agent-context sections
  --max-bytes <N>         With --json --compact, cap UTF-8 JSON bytes (default 16384)
  --summarize            Add AI summaries for expanded docs
  --model <name>         Model for AI summaries`,

  'agent-context': `runlist agent-context — compact bounded JSON for agents

Equivalent to \`runlist context --json --compact\`. Returns counts,
validation totals, pending prompt next item, and bounded plan action lists.

Options:
  --sections <names>      Comma-separated statusVocabulary,counts,prompts,plans,issues
  --max-bytes <N>         Maximum UTF-8 JSON bytes, including formatting (minimum
                         2048). Keeps claims, next prompt, and first action; fails
                         explicitly if they cannot fit. Without it the output aims
                         for 16384 and grows only as far as they need.

Collections retain total, shown, truncated, and items. Budget metadata reports
the actual emitted bytes and whether the byte budget reduced the item lists.
Ownership claims remain local state, distinct from a plan's accountable owner.`,

  stats: `runlist stats — doc health dashboard

Shows aggregated metrics: status counts, staleness, errors/warnings,
freshness, completeness, checklist progress, and audit coverage.

Options:
  --json                 Machine-readable JSON output`,

  graph: `runlist graph — visualize document relationships

Output formats:
  (default)              Text adjacency list
  --dot                  Graphviz DOT format (pipe to dot -Tpng)
  --json                 Machine-readable JSON

Filters:
  --status <s1,s2>       Show only docs with these statuses
  --module <name>        Show only docs with this module
  --surface <name>       Show only docs with this surface`,

  deps: `runlist deps [file] — dependency tree or overview

Without a file, shows a flat overview: most blocking docs, most blocked
docs, docs with blockers, and orphans.

With a file, shows document connections plus explicit Markdown gates.
Existing JSON relationship keys retain their meaning; gates are additive.
Shared nodes expand once; output is capped at 1000 expanded nodes, 4000
examined edges and 512 KiB, with truncated and truncationReasons when cut.
A value over 4096 characters is clipped and reported as truncated.
Gate diagnostics do not establish acceptance or permission to execute.

Options:
  --depth <n>            Max tree depth, 0 through 64 (default: 5)
  --json                 Machine-readable JSON output`,

  modules: `runlist modules — module dashboard (plans grouped by module)

One row per module discovered in plan frontmatter. Dynamic status columns
(only statuses with ≥1 plan render). Defaults to --type plan; pass --type
to scope to docs/prompts.

Sort modes:
  --sort total           Plan count, desc (default)
  --sort stale           Stale-plan count, desc
  --sort age             Average age in days, desc
  --sort nextstep        % of plans with a next_step set, desc
  --sort cleanup         Triage score: (stale × avgAge) / max(total, 1)

Options:
  --limit <n>            Cap rows (default: 20)
  --all                  Show every module
  --json                 Machine-readable shape (includes _totalUnique to
                         detect modules: [a, b] double-counting)

A plan with \`modules: [a, b]\` counts in both rows — intentional, so
multi-module plans surface in every relevant triage view. \`(none)\` is a
literal row for plans with no module tag.`,

  module: `runlist module <name> — plans for one module, grouped by status

Status groups follow config.statusOrder. Stale plans are flagged inline.

Sort modes (within each status group):
  --sort status          By config.statusOrder, then age (default)
  --sort updated         Most-recently-updated first
  --sort age             Oldest first

Options:
  --json                 Machine-readable shape

Unknown module name suggests close matches (or lists what's available).`,

  surfaces: `runlist surfaces — list configured surface taxonomy

Prints the values accepted in \`surfaces:\` frontmatter, one per line.
Source: \`config.taxonomy.surfaces\` in runlist.config.mjs.

Options:
  --json                 Machine-readable shape: { surfaces: [...] }

When the project has no taxonomy configured, any surface value is accepted —
the command says so instead of printing an empty list.`,

  doctor: `runlist doctor — auto-fix everything in one pass

Runs in sequence: fix broken references, repair unambiguous membership
back-references, lint --fix, move over-cap frontmatter prose into body sections,
sync hub status rows, sync dates from git, regenerate the index, then show
remaining issues.

Modes:
  --caps                 List live plans over limits.planLines or limits.planKB
                         with the three largest sections for each exceeded cap.
                         limits.exclude globs exempt plans from both caps.
                         Also shown by ordinary doctor.
  --caps --check         Exit 1 for new overages or growth above the baseline.
  --caps --write-baseline
                         Preview creating or lowering limits.planLinesBaseline
                         and limits.planKBBaseline for the configured caps.
                         Add --apply to write. All --caps modes support --json.
  --hosts                Unified Claude/Codex/OpenCode inventory: executables,
                         profiles/shared stores, installed/expected versions,
                         source parity and unknown live-session loading.
                         Read-only, offline, no project JS import; supports --json.
  --hosts --live          Ask Codex for Runlist hook trust in this directory
  --hosts --repair <h>    Preview repairs for named hosts only; repeat --repair
                         for more hosts. Add --apply to execute those targets.
                         --dry-run always wins. --apply alone is refused here.
                         Use --claude-config /absolute/profile (repeatable) and
                         --claude-bin /absolute/native/claude for explicit targeting.
                         Repair may install a selected missing integration;
                         foreign/unreadable content and ambiguous wrappers are refused.
  (default)              Auto-fix pass — previews by default since 0.37.0
                         (F4). Use --apply (alias --yes) to actually write;
                         explicit --dry-run still wins over --apply if both
                         are passed (safety prevails).
  --transactions         Report pending mutation transactions. A transaction
                         abandoned mid-flight can reach \`failed-manual\`, and
                         recovery sweeps the whole repo on every mutation —
                         so ONE wedged transaction makes \`set\`, \`archive\`,
                         \`use\`, \`baton\`, and \`rename\` refuse repo-wide,
                         naming a file the failing command never touched.
                         Run this first when that happens. Add --apply to
                         clear the transactions whose files already agree on
                         one generation (no document content is touched);
                         the rest are reported for manual review.
  --claims               Report which plans are claimed by which session, how
                         old each claim is, and whether the owning session's
                         process is still alive. A claim is what makes \`set\`,
                         \`archive\`, \`baton\`, and \`rename\` refuse a single
                         plan ("Plan is busy in another session"); nothing
                         expires one, so a session that died holds its plan
                         until someone takes it back. Add --apply to release
                         the claims whose owning process is provably gone
                         (their plans return to \`active\`).
  --claims --apply --older-than <24h|3d>
                         Also release claims runlist cannot judge — ones written
                         before it recorded the owning process, or held on
                         another machine — that are older than the duration.
                         That threshold is your judgement, not runlist's: it
                         cannot tell a dead session from a slow one.
                         --claims also lists in-session plans with no claim.
                         The holder may be on another machine or gone, so
                         --apply leaves them alone. --json adds them as
                         \`unclaimed\`.
  --session              Read-only: what session identity runlist resolved, from
                         which environment variable, and whether it names THIS
                         session or something coarser that its siblings share
                         (a host process, a terminal) — sessions sharing an id
                         can release each other's plans. Also reports whether
                         the current host's integration is installed. Run this
                         when a verb says "No authoritative session identity",
                         or on any host runlist has never been tried on.
  --session --json       Machine-readable identity + host-integration state.
  --prompts              Read-only parent-link findings: linked, inferred, missing, archived,
                         ambiguous or invalid. Supports --json; never consumes or repairs.
  --statuses             Read-only diagnostic: detect overloaded status
                         buckets where one status holds plans pursuing
                         multiple distinct unstuck-actions. Suggests how
                         a bucket might split (e.g. backlog → partial /
                         paused / queued-after). Heuristic only — verify
                         before migrating.
  --statuses --json      Machine-readable suggestion shape for tooling.
  --migrate-template     Plan-template migrator for plans created before
                         v0.21. Auto-fixes:
                           - drops singular \`surface:\` when \`surfaces:\`
                             array is populated (same for \`module:\`/\`modules:\`)
                           - renames \`## Open questions\` → \`## Open Questions\`,
                             \`## Out of scope\` / \`## Non-goals\` → \`## Non-Goals\`
                           - adds \`## Version History\` section if missing,
                             seeded with the file's \`updated\` timestamp
                         Skips non-plans. Per-file diff. Doesn't touch
                         long next_step/current_state or unmarked phase
                         headings (those need human input).
  --migrate-prompts      Retrofit pre-existing markdown files under any docs
                         root's prompts/ subdirectory with proper prompt
                         frontmatter (type, status, created from git
                         history, runlist_version, context, related_plans).
                         Skips files that already have frontmatter.
  --migrate-template <file>  Migrate just one plan.
  --migrate-template --include-archived
                         Also touch plans in the archive directory.
                         Default skips archived plans (they're closed
                         history; a "Migrated to v0.21 template" entry
                         in their Version History would be misleading).
  --migrate-template --json  Machine-readable result.
  --migrate-hubs [path] Preview moving live plans' ordered runlist: fields
                         to hub:. Use --apply to write. Conflicting fields
                         are reported before any files are changed.
  --frontmatter-fix [path]  Repair only that document when supplied; otherwise auto-fix the long-frontmatter warnings that
                         \`runlist check\` flags: \`current_state\` >1500 chars
                         or \`next_step\` >800 chars. Truncates the
                         frontmatter field at the nearest sentence
                         boundary under the target (1200 / 600) and
                         appends the remainder to a \`## Current State\`
                         / \`## Next Step\` body section (created above
                         the first H2 if absent, appended otherwise).
                         Plans only; honors --dry-run.
  --project              Report CLI/project version skew, generated command
                         drift, and detectable deprecated command mentions.

--apply (or --yes) opts into writes for the default auto-fix pass and
--migrate-hubs. Other repair sub-modes write by default and honor --dry-run.`,

  'sync-status': `runlist sync-status — rewrite hub rows whose printed status drifted

A runlist / coordination / roadmap hub rows its children in a table and prints
each child's status by hand. This sweeps every hub, compares each row's status
word against the plan it links to, and rewrites the ones that drifted. Case is
preserved (\`Active\` stays capitalized), and nothing else in the cell is touched.

  runlist sync-status                  every hub in the repo (the normal case)
  runlist sync-status <hub>...         narrow to named hubs
  runlist sync-status --adopt          also wrap managed status words in <!--s-->…<!--/s-->
  runlist sync-status --dry-run --json

The status word is found positionally — comments stripped, cell's leading token,
matched against the vocabulary the CHILD's type declares — so no marker is
needed. A marker pins the span for the rows position can't read (a status sitting
behind a bolded headline). \`runlist check\` warns on positional drift and ERRORS on
marked drift: the marker is the author saying runlist owns that word.

Rows under a status column with no readable status word are reported by
\`runlist check\` and left alone here; rows in a table with no status column at all
are not findings. Not to be confused with \`runlist set <status>\`, which changes a
document's OWN status — this only rewrites what a hub prints about others.`,

  'fix-membership': `runlist fix-membership — repair unambiguous missing parent_plan back-references

A repair is safe only when one live hub has already declared the relationship
in its frontmatter runlist or body execution order and the live child plan has
no parent_plan at all. The command writes the child-relative back-reference and
updated date atomically.

It never creates or edits hub prose, never overwrites another parent, and skips
a parentless child ranked by multiple hubs as ambiguous.

  runlist fix-membership                 every hub in the repo
  runlist fix-membership <hub>...        narrow to named hubs
  runlist fix-membership --dry-run       preview without writing
  runlist fix-membership --dry-run --json`,

  refs: `runlist refs <old> <new> — code-root citations of a moved document
       runlist refs repair          — every archived document still cited at its old path

Reference repair inside the doc roots is what archive and rename already do.
This is the other half: a source comment, docstring or string literal that
cites a document by its repo-relative path, in the roots \`codeRoots\` names.
Absent that key, no source file is scanned.

It also covers Markdown links to the old path that a move does not edit: files
outside the doc roots (a README, \`.claude/commands/\`), files with no
frontmatter, and the text of a record below its header. These need no \`codeRoots\`, only Git. \`--fix\`
repoints them, except in a file whose SHA-256 is written down in the
repository or beside it. \`refs repair\` does not read them.

What it matches:
  - The full repo-relative path only (\`docs/plans/<slug>.md\`). Never a bare
    basename — a corpus cites slugs as words, and matching one is how a rename
    corrupts an unrelated line.
  - A trailing \`§\` or \`#\` anchor is kept as written: only the path is
    replaced, so quotes, backticks and punctuation around it survive.

What it writes:
  - Report is the default. \`--fix\` rewrites citations in comments.
  - A citation inside a string literal (or bare in code) is reported in its own
    group and rewritten only with \`--strings\` — a test or a guard may assert
    on it.
  - A file listed in \`codeRefsUntouched\` is reported and never written.
  - A file that is not writable, or that resolves outside the repository, is
    refused by name.

  runlist refs docs/plans/a.md docs/plans/archived/a.md
  runlist refs docs/plans/a.md docs/plans/archived/a.md --fix
  runlist refs repair                   report every stale archived citation
  runlist refs repair --fix --strings   rewrite them, string literals included

\`repair\` reads each previous path from the archive directory mapping, which is
the one move the tool leaves a readable trace of. A rename records none, so a
renamed document is covered by the two-argument form.`,

  'fix-refs': `runlist fix-refs — auto-fix broken reference paths

Scans all docs for reference fields that point to non-existent files,
then attempts to resolve them by matching the basename against all known
docs. Fixes are applied by rewriting the frontmatter path.

Use --dry-run (-n) to preview changes without writing anything.`,

  touch: `runlist touch <file> — bump updated date
       runlist touch --git [<file>...]  — sync dates from git history

Without --git, updates a single file's frontmatter updated date to today.
With --git, scans all docs (or the specified files) and syncs their updated
date to match the last substantive git commit date, fixing date drift warnings.
Commits that only changed the updated line are ignored so the fix converges.

Use --dry-run (-n) to preview changes without writing anything.`,

  index: `runlist index [--print] — generate/update docs.md index

Updates the configured index file in place (writes by default as of 0.34.0).
Use --print to dump the regenerated content to stdout without writing.

Use --dry-run (-n) to preview without writing.`,

  new: `runlist new <type> <name> [body] — create a new document

Usage (write the draft to a file first):
  runlist new plan <slug> @<draft-file>     # plan from a draft
  runlist new doc <slug> @<draft-file>      # reference doc from a draft
  runlist new prompt <slug> @<draft-file>   # saved prompt (body required)
  runlist new plan <slug>                    # empty scaffold to fill in

What the draft does:
  - Draft with its own \`## \` headings → it IS the body. Only a \`# Title\` is
    added if missing; the template's outline is not appended. This holds for a
    repo's own plan/doc template too.
  - Draft with no \`## \` headings → lands in the template's first section
    (\`## Problem\` for plans).
  - Draft opening with a \`---\` frontmatter block → those keys replace the
    scaffold's (status, surfaces, modules, current_state, next_step, …), so no
    frontmatter edit is needed afterwards. \`type:\` is fixed by <type>.
    A status invalid for that type is replaced with its normal starting status.
  To change status later, use \`runlist set <status> <file>\`.

The repo's own types, starting statuses and folders are listed at the end of
this help when it runs inside a runlist repo.

Body input (required for prompt, optional for plan/doc):
  @path                  Read body from a file (preferred)
  -                      Read stdin explicitly (heredoc: \`runlist new … - <<'EOF'\`)
  piped stdin            Read when something is piped or redirected in
  --render-preview      With --dry-run, explicitly execute template JavaScript and print its rendered document
  --body "<text>"        Inline body (alias: --message), one-liners only
  <text>                 Inline body as 3rd positional, one-liners only

Inline bodies put the whole content on the command line, which breaks on
backticks and dollar signs and trips hooks that scan commands; use @path.

\`<type>\` can be omitted; defaults to \`doc\`. \`<name>\` is slugified for the
filename; a name with a \`/\` is read relative to the repo (or to --root).

Examples:
  runlist new plan auth-revamp @<draft-file>
  runlist new prompt resume-foo @<draft-file>
  runlist new plan full-spec - <<'EOF'
  ---
  status: planned
  next_step: Phase 1, extract the token store.
  ---
  ## Problem
  …
  ## Phases
  …
  EOF
  runlist new prompt cleanup-tomorrow "look at remaining lint warnings"

Hubs and decisions:
  runlist new hub <slug>                     # coordination hub (a plan)
  runlist new hub <slug> --hub a,b,c         # ordered hub plus child plans
  runlist new hub <slug> --roadmap           # roadmap hub
  runlist new decision <plan> --question "<question>" [--answers "<…>"] @record.md
                       Adds a numbered question at the end of the plan's
                       Questions section, \`5. ABC-Q5 **<question>?** <record>\`,
                       with the plan's \`question_code:\` (given first when the
                       plan has none) and the next number no question of the
                       plan has used; a plan with no such section gets
                       \`## Questions\`. The record (the situation, what exists
                       today, what each answer leaves in place) is required, and
                       --answers is added to its end. Decision records a plan
                       already holds stay as written; none is written.

Scaffolding hubs (plans only):
  --hub <a,b,c>        Create an ordered hub with hub: and one child per slug.
  --runlist <a,b,c>    Legacy spelling. Create the same hub using runlist:.
                       Both add an \`## Order of operations\` list; each child is
                       a \`planned\` stub with a \`parent_plan:\` back-ref. Children
                       are named by the documented \`<hub>-NN-<slug>\` convention.
  --coordination       Create a prose-first coordination hub: \`execution_mode:
                       coordination\` + a \`## Ranked queue\` skeleton (no children).
                       Surfaces in \`runlist hubs\`, held out of the active count.
  --roadmap            Create a tier-3 roadmap hub: \`execution_mode: roadmap\` + a
                       \`## Runlists\` skeleton. A roadmap composes *runlists* (not
                       leaf plans) and rolls their done/total up — see
                       \`runlist roadmap\`. Wire child runlists via \`related_plans:\`.
  (\`--hub\` / \`--runlist\`, \`--coordination\`, \`--roadmap\` are mutually exclusive.)

  runlist new plan auth-revamp --hub extract,rewrite,cleanup
  runlist new plan platform --coordination
  runlist new plan q3 --roadmap

Plan body variants (plans only — pick one body shape):
  --lite / --minimal   Trimmed plan: Problem → Phases → Version History. Drops
                       the full build-up scaffold (Goals / Non-Goals / What
                       Exists Today / Constraints / Decisions / Deferred /
                       Closeout) for a quick plan that doesn't need it.
  --audit / --findings Audit plan: Problem → Findings (ranked) → Suggested order
                       → Open Questions. The "investigated X, here's what I
                       found" shape, instead of build-up phases.
  (The body variants and \`--hub\`/\`--runlist\`/\`--coordination\`/\`--roadmap\` are all
  mutually exclusive — a plan has exactly one body shape.)

  runlist new plan quick-fix --lite
  runlist new plan perf-audit --audit

Other options:
  --status <s>         Set initial status (defaults to first valid status for the type)
  --title <t>          Override the auto-derived title
  --root <name>        Create in a specific docs root. Applies to a nested name
                       too: \`new doc prospects/kim --root docs\` writes
                       docs/prospects/kim.md. Without it, a name containing a
                       \`/\` is read relative to the repo.
  --show-files         Append \`files: …\` line to stderr listing what was touched
                       (the new doc + the index file). See \`runlist archive --help\`.
  --list-types         Show registered types (alias: --list-templates)

For plans, the default status vocabulary is: in-session, active, planned,
blocked, partial, paused, awaiting, queued-after, archived.
For prompts: pending (default), archived.

Use --dry-run (-n) to preview without creating the file.`,

  watch: `runlist watch [command] — re-run a command on file changes

Watches the docs root for .md file changes and re-runs the specified
command. Defaults to the docs-by-status view (plain \`runlist\`) if no command given.

Examples:
  runlist watch              # re-run the docs-by-status view on changes
  runlist watch check        # re-run check on changes
  runlist watch context      # live briefing`,

  export: `runlist export — export docs as markdown, HTML, or JSON

Without a file, exports all docs (with optional filters).
With a file, exports that doc plus all its dependencies.

Options:
  --format <md|html|json>  Output format (default: md)
  --output <path>          Write to file/directory (default: stdout for md/json)
  --status <s1,s2>         Filter by status
  --type <t1,t2>           Filter by type (plan, doc, prompt)
  --module <name>          Filter by module
  --root <name>            Filter by root
  --dry-run, -n            Preview without writing`,

  summary: `runlist summary <file> — AI summary of a document

Generates an AI-powered summary using a local model.

Options:
  --model <name>         Model to use (default: the one \`runlist model\` shows)
  --max-tokens <n>       Max tokens for generation (default: 200)
  --json                 Output as JSON`,

  diff: `runlist diff [file] — show changes since last updated date

Shows git diffs for docs that changed after their frontmatter updated date.
Without a file argument, shows all drifted docs.

Options:
  --stat                 Summary only (files changed, insertions/deletions)
  --since <date>         Override: diff since this date instead of frontmatter
  --summarize            Generate AI summary using local model
  --model <name>         Model to use (default: the one \`runlist model\` shows)`,

  lint: `runlist lint [files...] [--fix] — check and auto-fix frontmatter issues

Scans the selected documents, or all docs when no file is supplied, for fixable problems:
  - Missing status (inferred via local AI model when available)
  - Missing updated date (set to today)
  - Status casing (e.g. Active → active)
  - camelCase key names (e.g. nextStep → next_step)
  - Comma-separated surface values (converted to surfaces: array)
  - Trailing whitespace in frontmatter values
  - Missing newline at end of file

Without --fix, reports all issues. With --fix, applies fixes in place.
Use --dry-run (-n) with --fix to preview without writing anything.`,

  split: `runlist split <plan> --section <heading> --to record [topic] | child <slug> | <plan> [--apply]

Moves 1 section of a plan, whole, to a dated record beside it
(<plan dir>/assets/<plan>/<topic>-<date>.md), to a new child plan made by
\`runlist new plan <slug>\`, or to the end of an existing plan. The heading
stays with 1 pointer line under it.

A new child is ready to work: its title, summary, current_state and next_step
(the first open box) come from the section, its status from the parent
(in-session gives active, partial gives the template's default), and a line
says what it owns. The parent lists it under \`## Child plans\`. parent_plan is
set, and related_plans both ways: with the parent, each live plan the moved
lines link, and the parent's own parent when that plan lists the parent.

Links to the moved headings are repointed, and their text renamed where it
opened with the plan's name. Line citations into the plan (\`plan.md:20\`, or
\`plan.md line 20\` in prose) follow their text, read with git as
\`check --fix-citations\` reads them, and a typed count the move made untrue is
corrected. Each moved line is checked to land once, unchanged but for link
paths and citations, before anything is written.

Refuses an open box bound for a record, and a block matching config
split.rulings or split.holds; --allow open-boxes,rulings,holds overrides.
--section takes a heading or its line number, or the line number of a list item:
the item stays, and the lines nested under it move, dedented. --title names the
child. Without --apply it previews.`,

  rename: `runlist rename <old> <new> — rename doc and update references

Renames a document using git mv and updates the frontmatter references and
body links in other docs that point to the old filename.

Links in Markdown it does not edit, and code references, are listed.
\`--fix-refs\` repoints them too; see \`runlist refs --help\`.
Use --dry-run (-n) to preview changes without writing anything.`,

  migrate: `runlist migrate <field> <old-value> <new-value> [files...] — batch update a frontmatter field

Finds all docs where the given field equals old-value and updates it
to new-value. With no file args, every matching doc in the project is
rewritten (whole-bucket rename).

Pass one or more file args to scope the rewrite — only those files
are considered. This is how you split one overloaded status into
several distinct ones (e.g. moving some \`backlog\` plans to
\`paused\` and others to \`partial\`). File args use the same matching
as \`bulk archive\`: exact path, then substring fallback.

Examples:
  runlist migrate status research scoping
  runlist migrate module auth identity
  runlist migrate status backlog paused docs/plans/foo.md docs/plans/bar.md

Use --dry-run (-n) to preview changes without writing anything.`,

  setup: `runlist setup — guided project setup, with a concrete preview

Run in a terminal for choices and confirmation. Without an interactive terminal,
setup previews only; add --yes to apply selected actions. --dry-run always
previews without writing. The CLI works without the optional desktop app.

  --handoffs              Save your place between sessions: no plans, no index, one saved handoff
  --planning              Handoffs, plans, docs and an index (what --yes alone sets up)
  --docs-root <path>       Fresh project docs folder (default docs); existing roots preserved
  --prompt-tracking <p>    untracked (recommended), tracked, or local; existing choice preserved
  --gitignore             Explicitly add missing ignore rules; default leaves ignore files alone
  --host <host>           none (default), claude, codex, or opencode; explicit host install
  --first-plan <slug>     Create a plan from the following user-supplied state and next action
  --current-state <text>  What is true now (required with --first-plan)
  --next-step <text>      Concrete next action (required with --first-plan)
  --adopt <path>          Preview/adopt selected untagged Markdown; repeat for more paths
  --no-carry-prompts      Leave pre-setup prompts and plans in place (default carries them over)
  --json                  Structured preview or completed/outstanding report
  --yes                   Apply choices without terminal questions

Examples:
  runlist setup
  runlist setup --handoffs --yes
  runlist setup --docs-root notes --dry-run
  runlist setup --first-plan example --current-state "Requirements agreed." --next-step "Build a prototype." --dry-run
  runlist setup --first-plan example --current-state "Requirements agreed." --next-step "Build a prototype." --yes
  runlist setup --adopt docs/notes.md --dry-run

In a terminal, setup first asks which of the two you want. --handoffs also works
in a folder without Git, once you have confirmed it is the project's own folder;
a home folder, a whole disk or a folder of projects is refused. In a project
that uses plans it turns planning off: plans stay on disk, unmanaged. It refuses
while a plan is being worked on or several handoffs wait, and prints the lines
to set when the config has settings of its own.
Existing JavaScript hooks, configured folders and prompt locations are preserved.
In a handoffs-only project (the config the first baton writes), setup turns
planning on: it rewrites that config's mode, widens its root from docs/prompts
to docs, adds plans and an index, and leaves the prompts where they are. The
preview counts the existing Markdown under docs/ that planning starts checking.
--docs-root cannot choose another folder there.
Fresh setup carries runlist prompts and plans (including archives, and prompts an
older runlist left in a root prompts/) into the new folders, fixing references
and local handoff/ownership state. Foreign files stay put.
Setup must finish transaction recovery before writing the first config; unresolved
transactions stay Outstanding. Inspect them with runlist doctor --transactions.
Untracked does not mean ignored: git add -A may include prompts (.runlist/ hides itself).
For Codex and OpenCode, setup lists a missing persistent CLI on PATH under Outstanding.
JSON includes checks.host.persistentCliMissing only when true.
Run \`npm install -g runlist@latest\` before reloading.
Setup reports pre-existing document issues and unfinished host integration;
installed integration still needs a new/reloaded host session.`,

  init: `runlist init [--prompt-tracking <untracked|tracked|local>] [--gitignore]

Creates starter config and missing scaffold files; respects configured roots
and index paths. Existing files are preserved. Existing Markdown can be
inspected to pre-populate a new config; adoption hints identify untagged docs.

New projects default to untracked prompts (recommended to reduce commit churn).
Untracked does not mean ignored: git add -A can still include them. Existing
configs keep their policy; use runlist config set promptTracking <value> to change it.
No ignore files are edited by default; .runlist/ hides itself with its own
.gitignore, but a legacy .dotmd/ may be staged by git add -A. --gitignore appends missing
state rules and prompt rules (unless tracked). Preview with --dry-run.
Host integration is separate: runlist install <claude|codex|opencode>.`,

  config: `runlist config — inspect or change supported onboarding settings

  runlist config show [--json]
  runlist config get promptTracking [--json]
  runlist config get root [--json]
  runlist config get promptDirectory [--json]
  runlist config set promptTracking <untracked|tracked|local> [--dry-run] [--json]
  runlist config set maxPrompts <number|none> [--archive] [--dry-run] [--json]

Shows effective values and their sources: promptTracking, maxPrompts, mode (plans, or
handoffs when planning is off), root, docsRoots, index.path, archiveDir and
promptDirectory. Resolved roots, index and prompt
directory use absolute paths; root keeps its configured string or array.
Only promptTracking and maxPrompts are CLI-editable; other settings give manual
config guidance. maxPrompts is how many saved prompts can wait at once, with
planning on or off. With 1, saving archives the last one. Past a higher number,
saving archives nothing: it says how many wait and names the oldest. none (what no
export means) is no limit. Held prompts and subagents' handoffs do not count. A limit
below what is waiting shows what would stay and what would be archived, and
changes nothing; --archive does it.
Inspection imports the trusted project's JavaScript config but invokes no hooks.
untracked recommends leaving pending prompts out of commits and warns in guards;
tracked allows prompt Git operations; local denies them (legacy default for
existing configs without an explicit choice). A new project defaults to untracked.
Untracked does not mean ignored; git add -A can include pending prompts.
Writes preserve hooks and refuse symlinks, computed or ambiguous exports. Run setup first
if no config exists. Changing policy never edits ignore files or Git state.`,

  plans: `runlist plans — list live plans (excludes archived by default)

Shows documents with type: plan, excluding terminal/archive statuses,
sorted by recent updates. Supports all query flags (--status, --module, --json,
--sort, --group-by, etc.).

Stages use the plan's ships: field, independently of status. Stage groups
follow taxonomy.milestones order and show each stage's meaning. Unknown
values, Unset, and Invalid remain visible. Stage groups show all plans
unless --limit is supplied. --stage @unset selects only missing values;
plain unset is a shorthand when the repository has no stage named unset.
Use word:<literal> to select an exact word such as word:@unset or
word:word:beta when a stage name itself starts with word:.

Default plan statuses: in-session, active, planned, blocked, partial,
paused, awaiting, queued-after, archived. Run \`runlist help statuses\` for
the unstuck-action behind each one and canonical transitions.

An in-session plan shows who holds it: [IN-SESSION · yours], [IN-SESSION · other],
[IN-SESSION · gone] (its session's process has ended) or [IN-SESSION · no claim].
With no session id, nothing reads as yours. --json adds these as \`claim\`
on in-session plans.

Examples:
  runlist plans                          # live plans (default)
  runlist plans --include-archived       # all plans including archived
  runlist plans --status active          # active plans only
  runlist plans --status awaiting        # plans waiting on a human decision
  runlist plans --status partial,paused  # shipped-tail and parked plans
  runlist plans --module auth            # plans for the auth module
  runlist plans --group module           # plans grouped by module
  runlist plans --stage later            # plans explicitly assigned to later
  runlist plans --stage @unset           # plans without a stage
  runlist plans --group-by stage         # stage groups in repository order
  runlist plans --json                   # JSON output`,

  prompts: `runlist prompts — manage saved prompts (subcommand namespace)

Prompts are documents with \`type: prompt\`, typically saved under
docs/prompts/. They seed future Claude sessions; consuming a prompt
prints its body to stdout and atomically archives it (one-shot).

Only an agent session consumes (Claude Code, Codex, OpenCode, or a shell
with RUNLIST_SESSION_ID set). In a plain terminal \`use\`, \`resume\` and
\`next\` print the body and a closing line naming the command the session
runs to consume it; the prompt stays pending and its plan unclaimed.

\`runlist prompt\` (singular) is an alias for \`runlist prompts\` — every
subcommand below works under either spelling.

The list marks a handoff [LOOKS FINISHED] when its plan is archived, or when
no open box is left where it points: the section on its
\`Owning plan: <path> § <heading>\` line, or the whole plan. Consuming one
says so too, with the plan's commits and the boxes ticked since the save.

Subcommands:
  list                       List pending prompts (default)
  next                       Consume the oldest pending prompt:
                             print body to stdout, flip status to archived
  use <file-or-slug>         Consume a specific prompt (same as next, but
                             targets the named prompt instead of picking oldest)
  resume <file-or-slug>      Alias for \`use\` — same behavior, easier name
                             when continuing a session
  show <file-or-slug>        Read-only peek: print the body WITHOUT consuming
                             (triage). \`peek\` is an alias.
  archive <file-or-slug>     Archive a prompt without printing its body
  link <child...> --parent <resume-name>
                             Attach existing children without replacing their handoffs
  new <slug> [body]          Create a new prompt (alias for
                             \`runlist new prompt <slug> [body]\`)

\`<file-or-slug>\` accepts: an exact path (with or without .md), a bare
slug matching a prompt basename, or a unique substring of a prompt
path. Ambiguous substrings error with the candidate list.

A prompt saved by \`runlist baton\` links its plan; consuming it (\`use\`,
\`next\`, or top-level \`runlist use\`) also claims that plan for this session.
Pass \`--no-claim\` to read and archive the prompt without starting the plan.

Default prompt statuses: pending, archived.

The default list shows [+N subagent] on their resume-* parent's line.
Use --verbose to expand their names and targets.
Record the parent with \`baton --subagent <task> --parent resume-<name>\`;
legacy child names sharing the parent's name stem also group. Missing-parent
children share a separate count. Grouping does not change which prompt is consumed next.
Showing or consuming a parent also lists its pending children for inspection;
the children remain pending until explicitly consumed or archived.

Examples:
  runlist prompts                        # pending prompts (default)
  runlist prompts list --verbose         # one row per prompt + target plan ref
                                       # (from related_plans, parent_plan,
                                       #  or the first body .md link)
  runlist prompts list --include-archived # all prompts including archived
  runlist prompts list --status archived  # already-consumed prompts
  runlist prompts --json                 # JSON output

  runlist prompts use resume-foo        # in a session: consume by slug
  runlist prompts use docs/prompts/foo.md  # by path
  runlist prompts resume resume-foo     # \`resume\` is an alias for \`use\`
  claude "$(runlist prompts next)"       # from a terminal: start claude on the oldest
                                       # pending; the session consumes it itself
  runlist prompt list                    # singular alias for \`runlist prompts list\`

  runlist prompts show resume-foo        # peek without consuming (triage)
  runlist prompts                       # survey names before selecting bodies
  runlist prompts show --all --limit 10  # peek a capped batch
  runlist prompts show a b c             # peek several by name
  runlist prompts next --dry-run         # preview without consuming
  runlist prompts archive old-thing
  runlist prompts new my-prompt "Body text here"`,

  baton: `runlist baton — save a resume prompt for whatever you're doing (and release the plan, if there is one)

Usage (start a draft, fill it in, run the save command it prints):
  runlist baton --start [<plan-file>|<slug>]
or save a file you wrote yourself, with the form that matches:
  runlist baton @<draft-file>               # a plan is in-session: save resume-<plan-slug>, release the plan
  runlist baton <plan-file> @<draft-file>   # hand off a named plan
  runlist baton <slug> @<draft-file>        # no plan: save resume-<slug>, change nothing else
  runlist baton --done [<plan-file>] --next-step "..."   # after a plan handoff: write next_step, confirm it
  The resume can also come from stdin (\`-\`, or a pipe) or --message "..." for one-liners.
  Baton prints the prompt name it saved, as its last line too, and, in plan mode, the git commit to run.

No setup needed: in a Git repository with no runlist config, the first saved
prompt also creates a handoffs-only runlist.config.mjs at the project's top,
with prompts in docs/prompts/ (planning stays off until \`runlist setup\`).
Such a project keeps one saved handoff: the next baton archives the last and
names it, and refuses without --replace when another open session saved it.
--separate refuses there while one is waiting.
\`runlist config set maxPrompts <number|none>\` changes how many are kept, there and
in a project with plans. Past a number above 1, a save archives nothing: it says how
many wait and names the oldest. In a Git worktree the handoff is kept in the project's
main checkout, one for each worktree, so it outlasts the worktree. Where the
project has plans it stays in the worktree, and is deleted with it unless committed.
Outside Git, \`runlist setup --handoffs --yes\` sets up the folder first.
Prompts an older runlist saved in a root prompts/ move to docs/prompts/ first,
in one line of output (--dry-run lists the moves); a name collision there
refuses the save and writes no config. Other files in prompts/ stay put.
Only type: prompt files in docs/prompts/ are runlist's: plan views and reads
filtered to another --type say planning is off; plan actions and files outside
that folder refuse with the same line. Outside a Git working tree
baton refuses. Plans and prompts saved before any config elsewhere in the
repository stay where they are; the planning-off line counts the ones
\`runlist setup\` brings in.

--start writes a draft under .runlist/drafts/ (or the temporary folder before
setup) and changes no document, plan or claim.
The draft comes from the project's template with the plan and its next step
filled in. If a handoff for that work is waiting, its text is at the end: carry
over what still holds, then delete the marked line and everything after it.
Saving that file refuses while a part of the template is blank or missing; write
None where there is nothing to say. Change the parts in runlist.templates.json
("handoff:resume") or the desktop app's Templates editor.

1 handoff for 1 piece of work: a save refuses when one is waiting under the same
name, or for the same plan. A plan is read from the \`plan:\` field, or from a
\`Plan: <path>\` or "Owning plan: <path>" line near the top. --replace refreshes
the waiting one and keeps the date it was started; --separate saves other work
on that plan under a name of its own.

The resume (10–20 lines): the next concrete decision plus any gotchas, and the
paths of the plans/docs it concerns — not a recap of the plan body.

Options:
  --status <s>           Target status for the plan (default: active; plan mode only)
  --note "why"           Append the reason to ## Version History (plan mode only)
  --message / --body     Inline body (one-liners; prefer @path or stdin)
  --force                Recover another session's plan (explicit path required)
  --subagent             Save subagent-<name> instead of the parent default resume-<name>
  --parent <resume-name>  Group this --subagent handoff under its parent in prompts listings
  --start                Write a draft to fill in, and print the command that saves it
  --template             Print a resume draft (or --subagent draft), using saved Markdown settings
  --replace              Replace exactly one pending handoff; archive its prior text
  --separate             Save beside a waiting handoff for the same plan (other work, its own name)
  --done                 Report a plan handoff done once next_step changed after the prompt was saved
  --next-step "..."      With --done: write the plan's next_step (one line; must differ from the saved one)
  --current-state "..."  With --done: also write current_state (never counts as done on its own)
  --json                 Structured repository/session/generated file result
  --dry-run, -n          Preview without writing

Repo-specific commit hint (runlist.config.mjs):
  export function batonCommitCommand(message, paths) {
    return ['just', 'commit', message, ...paths];
  }
The function returns argv; baton shell-quotes each argument before printing.

Examples:
  runlist baton --start checkout-fixes
  runlist baton --start docs/plans/auth.md
  runlist baton @<draft-file>
  runlist baton checkout-fixes @<draft-file>
  runlist baton --subagent totals-review @<draft-file>
  runlist baton --subagent totals-review --parent resume-session-name @<draft-file>
  runlist baton --subagent --template --parent resume-session-name > <child-draft-file>
  runlist baton docs/plans/auth.md @<draft-file>
  runlist baton docs/plans/auth.md @<new-draft-file> --replace
  runlist baton --status paused --note "blocked on review" @<draft-file>
  runlist baton --done --next-step "wire the retry path" --current-state "parser merged"
  cat <draft-file> | runlist baton

Plan mode (a plan is in-session, or you pass one) publishes in one atomic
cooperating transaction:
  1. A resume prompt named resume-<plan-slug>, stamped with a plan: link so
     consuming it re-claims the plan (see \`runlist use\`). The next session's
     hud surfaces it; never paste resume text
     into chat.
  2. Releases the plan: one status flip, in-session → active by default.
  3. Defers the shared generated index and prints exact repository-only commit
     guidance for the plan. Prompts stay out of this generated pathspec; use
     \`runlist config get promptTracking\` for the project's prompt Git policy.
     Ownership records are local runtime state.
  4. When the plan was in-session and has a next_step field, the handoff is not
     done yet: update the plan body first, then run
     \`runlist baton --done --next-step "<next move>"\` (plus
     \`--current-state "..."\` if that changed). It writes the frontmatter,
     creating a missing key, and refuses a next_step that still reads as it did
     when the prompt was saved. The prompt is saved first, so a stop between the
     two steps loses nothing, and \`--done <plan-file>\` works from any session.
     \`--dry-run\` with --next-step previews the write and removes nothing.
     The fields go only to the plan at the path the handoff was saved for. If
     it moved, update it where it is now and run \`--done <new-path>\`, or clear
     the handoff with \`--done <old-path>\`.
  Which plan? Pass it explicitly, or baton resolves exactly one plan owned by
  this authoritative session. Journal entries and global in-session counts never
  grant ownership. A live pickup-hook delivery lease blocks release and force
  takeover; hooks are at-least-once and deduplicate the stable operationId.

Use --subagent for a delegated agent handoff, named subagent-<plan-slug> or
subagent-<slug>. Under a parent-owned plan, pass a task-specific slug rather
than releasing the parent plan. A child owning its own plan can hand it off.
Matching prefixes are kept once; conflicting or nested prefixes are refused.
Existing prompts keep their names. --subagent --replace refuses a parent-named
handoff rather than reclassifying it.
Use --parent resume-<name> to record the owning parent prompt (it may be saved
later). Prompt listings show linked child counts on that parent's line; legacy child
names sharing its name stem also group. Consumption order is unchanged.
The child draft template covers Task, State, Next, Evidence and Boundaries.
Its parent_prompt field travels with the draft. A launcher can instead pass
RUNLIST_PARENT_PROMPT to the child; explicit --parent wins and replacement
preserves a retained link. An unlinked child save warns with a repair command.
Keep the full record at a durable repo-relative path, with commits and checked
results. On completion, say what the parent must record and what remains.

Slug mode (no plan involved) saves resume-<slug> by default without a status change or
commit. A bare word that names a plan is treated as that plan.

Baton saves nothing while a handoff for the same work is pending (resume-<name>,
or a pending prompt linked to the plan): inspect it with \`runlist prompts show\`.
Keep it if current; use \`--replace\` with a new draft if stale. Replacement
preserves the prior text under archived/ and refuses multiple matches.
With no @file, \`-\` or --message, baton reads stdin only when something is piped
in; an open pipe that sends nothing is given up on after a moment.`,

  stale: `runlist stale — list stale documents

Shows docs that haven't been updated within their staleness threshold.
Supports all query flags (--status, --json, --sort, etc.)

Examples:
  runlist stale --group module       Stale plans grouped by module (triage view)`,

  actionable: `runlist actionable — list docs with next steps

Shows active/ready docs that have a next_step defined.
Supports all query flags (--status, --json, --sort, etc.)`,

  unblocks: `runlist unblocks <file> — show what completes when this doc ships

Shows documents that reference or depend on the given file.
Useful for impact analysis before archiving or changing a plan.

Explicit inverse prerequisites appear under gates, from dependencyField
(default depends_on). Legacy reference and blocker keys remain unchanged.
Gates preserve plan fragments, resolve decision file#id through existing
linked peers, and retain external/deploy prose as unevaluated requirements.
An archived target or closed decision is not assumed satisfied.

Options:
  --json                 Output as JSON`,

  health: `runlist health — plan velocity, aging, and pipeline health

Shows plan pipeline status, active plan aging, recently archived
plans, and checklist progress. Plans-only view.

Options:
  --json                 Output as JSON`,

  record: `runlist record — act on an existing native decision

  runlist record <file> held|ruled|closed|open --note <reason> [--option <option-id>]

Ruled selects an existing option; closed withdraws a ruling. Human authority is
required to record or withdraw a ruling.
--dry-run prints source; --expected-revision checks a prior read; --json returns
the durable receipt. Old evidence and history remain in the record.`,
  decision: `runlist decision — record an outcome in an existing decision

  runlist decision <file> <id> --disposition open|held|ruled|closed --note <reason>
  Add --choice <answer> for a human ruling. Earlier outcomes remain in the source.
  --expected-revision <sha256:hash> refuses changes since a previous read.
  --dry-run prints the prepared source without writing. --json returns the saved receipt.

The source editor checks ownership and records the operation. Agent sessions may
record open, held or closed outcomes; only a human may record a ruling.`,
  decisions: `runlist decisions — the open and held decisions, read from the corpus

  runlist decisions             every open and held decision, one line each
  runlist decisions <doc>       one document, by path, filename or slug
  runlist decisions <ID>        one record, whole, as it is written
  runlist decisions --all       every disposition, not only the pending ones
  runlist decisions --json      the same rows as data, each with its question, its
                                document's title and what it blocks
  runlist decisions --check     every item it could not read or that is incomplete; exit 1 if any

A decision is an item in a decisions section (a heading naming the section word
in its first 4 words): a heading, bold lead, bullet or table row whose first
token is an id. A register is a fenced block whose first line carries
decisions.register.statusLine; its rows are \`ID  text\`. A disposition is read
from a \`Disposition:\` line or a row's opening word, then from prose when
decisions.prose is on, then from the block or bold lead above it. Configure it
with \`export const decisions = { ... }\` (see src/decisions.mjs).

What a decision blocks, in --json as \`blocks: [{ doc, line, kind, section, text }]\`:
what its record says it blocks or gates (kind "stated"), and every unticked
checklist item (kind "item") or frontmatter blocker (kind "blocker") that
names its id, alone or inside a written range such as \`A2 to A12\`. In
another document the id has to sit beside a link to the decision's document.`,

  questions: `runlist questions — the questions plans put to a person, and the ones raised for an answer

  runlist questions                 every open question in the live plans, its ID first
  runlist questions <plan>...       every question of each plan, answered ones included
  runlist questions <ID>            one question, whole, as it is written (ABC-Q3, abc q3, ABC-3)
  runlist questions --raised        the open questions raised on this machine, oldest first
  runlist questions --session <id>  the open questions one session raised
  runlist questions --all           also the open and held decision records (runlist decisions)
  runlist questions --json          the same rows as data: id, plan, path, line, title,
                                    answered, nextStep, boxes, raisedAt and raisedBy

A question is a numbered item under a Questions heading (\`## Questions\`,
\`### Open Questions\`), up to the next heading of the same or a higher level,
written \`1. **Title** body\`, \`- **Q1. Title** body\`, \`- Q1: title. body\` or as a
table row with a \`Q1. Title\` cell. A plan's code is \`question_code:\` in its
frontmatter; a question's ID, \`ABC-Q3\` (or the older \`ABC-3\`), sits on its
line after the list marker and fixes its number. A question is answered when
its title, or the 40 characters after a bold title, carries a ruling word, or
when it is struck through. A box holds a question when it names its ID, alone
or in a written range, \`question 3\` or \`Q3\`; \`ABC-3.2\` never names \`ABC-3\`.
Configure it with \`export const questions = { ... }\` (see src/questions.mjs).`,

  question: `runlist question — raise a question for an answer, or give a plan its code

  runlist question raise <plan> <n>   raise question n of the plan for this session; the
                                      plan is given its code and the question its ID first
    --session <id>                    the session to raise it for (default: this session)
  runlist question code <plan> [CODE] give the plan its code (CODE when named) and write
                                      the ID beside each open question
  runlist question code <plan>...     the same for several plans

A raised question is 1 file per session and question under the state directory
(.runlist/questions/). Each raise removes the files whose question is no longer
open. A code is 2 to 4 capital letters and digits, starting with a letter; it is
never one another plan holds or numbers its own items with, archived plans
included, and never changes once given.`,

  xref: `runlist xref <file...> — one document's cross-references, read before it is edited

  runlist xref <file>           named by: every document pointing at it, and whether it points back
                                names: what it points at, with status, missing and one-way entries
                                decisions: its records with disposition and any linked peer that
                                  disagrees, and records elsewhere it cites beside their document
                                code: every cited file live, renamed (to where) or removed, and the
                                  commits since its last commit that touched a cited file
  runlist xref <file> --json    the same card as data
  runlist xref --check          across the plans: open work (an unticked item, a blocker,
                                next_step) naming a removed or renamed file, and a decision open
                                or held in one document and ruled or closed at a linked peer;
                                exit 1 if any

Code changing under a live plan is shown, never flagged: it is the normal
state of a live plan.`,

  history: `runlist history <plan> | --find "<text>" — where a plan's past lives, read-only

  runlist history <plan>          records: the files in its records folder (<dir>/assets/<slug>/,
                                    and beside the archive's parent once archived), and records
                                    elsewhere whose first 8 lines link the plan
                                  before and after: plans a frontmatter key (supersedes,
                                    superseded_by, replaces, replaced_by, predecessor, successor)
                                    or a cue word beside a link (superseded by, successor,
                                    replaces, continued in, ...) places before or after it,
                                    read both ways; then every other archived plan linked
                                    either way, as "linked"
                                  linked from: every document that names it, as runlist xref reads
                                  commits: newest first, on the plan (live and archived paths)
                                    and its records folders
                                  decisions: as runlist decisions reads them; an archived plan,
                                    which runlist decisions skips, is read alone
  runlist history --find "<text>" every Markdown file under the roots holding the exact text,
                                    record folders included; the commit that first wrote it
                                    (git log -S over those files, the plans they belong to and
                                    those plans' records folders, oldest first, following up to
                                    3 renames of a file into that scope); the plan it
                                    came from; and commit messages naming it (git log -F --grep)
  --limit N                       commits shown (default 10)
  --all                           every record, link and decision, not the first 10
  --json                          the same as data

A record belongs to the first plan its header links, else to the plan its folder
is named after. git log -S runs only when the text is in 25 files or fewer: with
no path it walks every commit's whole tree. Records folders are named by
\`export const history = { recordDirs: ['assets'] }\` (the default). Other
commands keep skipping them when excludeDirs lists them.`,

  desktop: `runlist desktop [--app /path/to/application] — open the native app
runlist desktop install [--from /path/to/installer.dmg] — install the optional GUI

Install downloads the latest Mac Apple Silicon GUI from Runlist's GitHub
releases, or uses a local signed DMG with --from. It verifies the Runlist
developer signature and Apple approval before installing. Older installed apps
are updated after you quit Runlist; replacements retain a rollback copy.
Installation does not open the app. Windows/Linux installers are not yet
available through this command. --dry-run uses no network and changes no files.

Opens an installed Runlist application. Choose a trusted
checkout in the app. The app bundles its runtime and uses private pipes;
it opens no listening server. The CLI does not load checkout configuration
for this command. macOS uses LaunchServices; Windows/Linux start the executable
directly. Use --app for a custom installation path or Linux AppImage.
The qualified release is currently macOS Apple Silicon; ports are in development.
--dry-run prints the launch action without opening the app.`,

  app: `runlist app [document] [--port <port>] — open the local document library

Starts a server on 127.0.0.1 (default port 5173) for this selected checkout.
Open the access link it prints in your browser. Browser sessions identify as
the local human, independently of the launching agent. Browse hubs, plans and
configured documents with search, filters and bounded result pages; read them,
edit Markdown, review the source diff, save with an exact revision check,
recover private drafts, review conflicts, and undo a save.

Save writes Markdown; it does not commit or share through Git. Live claims
remain owned by their CLI sessions; coordinate/release them before a human save.
Metadata and lifecycle changes continue through the CLI. Ctrl+C stops the app.
--dry-run previews startup without opening a server or writing editor state.
`,
  show: `runlist show <file...> — a document in a few KB, read-only

  runlist show <file>           card (title, status, next step, blockers, related
                                plans and docs, body links), then the outline and
                                open boxes with line numbers, then the other
                                frontmatter fields by name
  runlist show <file> --section "<heading>"
                                that section, every line numbered, to the next
                                heading at the same or a higher level
      --from <line>             continue a section read that was cut; without
                                --section, the file from that line, under the
                                same caps
      --all                     every open box, not the first 30
      --card                    the card only, including any overage above
                                limits.planLines or limits.planKB
      --frontmatter             the frontmatter as written, long values collapsed
      --json                    the same as data; a section read is
                                { path, query, heading, from, to, next, rows, others }

  runlist show --agent-brief    the brief outline for one sub-agent: Goal, Code
                                map, Already decided, Scope, Checks, Plan section
  runlist show <file> --section "<heading>" --agent-brief
                                the same outline with that section quoted under
                                a stamp (path, lines, heading, last commit, and
                                uncommitted changes), and the files it cites
                                listed under Code map: link targets, backticked
                                paths and bare paths with a / and an extension
                                that exist, each file once with its :line
                                suffixes kept, at most 40 files
      --json                    { operation, origin, path, heading,
                                lines: { from, to }, commit, paths, brief }
  runlist show <file> --agent-brief
                                no section named: the file's own outline, with
                                the command that briefs from one section. With
                                --json it is refused
  --agent-brief takes no --card, --all, --frontmatter or --from, and one file.
  A repository can replace the outline in runlist.templates.json under
  handoff:brief, where {{paths}} and {{section}} mark what is filled in.

Read a plan or long doc this way, then one section at a time, never whole. A
heading matches case-insensitively: exact first, then as a prefix, then as a
substring; other matches are named. A section read stops at 500 lines or
60 KB and prints the command that continues it. Headings and boxes inside code
fences are ignored. Several files at once get a shorter outline each.
There is no --lines option; continue with --section "<heading>" --from <line>,
or read on from any line with --from <line> alone.

A phase heading shows its own boxes as [done/total], → marks the active phase
(the one \`use\` would point at), and a marker its boxes contradict is named
(marked shipped with boxes open, or todo with every box checked). Open boxes
are grouped by phase, and the last line is the --section call for the active
phase.

\`runlist use <doc>\` prints this brief for a doc over 500 lines or 60 KB;
\`use <doc> --full\` prints the whole body.

A file is a path, filename or slug, as for \`use\`, and any Markdown file in
the repo works. Nothing is claimed or written. With --json a file that is not
found is { path, error } rather than an exit; a heading that matches nothing
exits 1 and lists the headings.`,

  model: `runlist model — the local model behind summaries and lint

One local server (Ollama by default) holds one model, serves one request at a
time and unloads it after it sits idle. runlist never starts the server or
pulls a model on its own.

Subcommands:
  status [--json]        Default. Server, model, cap, what is loaded and its memory
  start [--force]        Start \`ollama serve\` (one model, one request at a time);
                         refused where no model fits unless forced
  stop [--all]           Unload runlist's model now; --all unloads every loaded model
  measure [name...]      Load each pulled candidate (or the named ones) in turn,
                         summarise the corpus's largest documents at lower
                         priority, and record peak memory and speed for this
                         machine; a model is picked only once measured here
  use <name|auto>        Name the model; auto takes the first measured candidate
                         under the cap
  cap <gb|auto>          The most memory a model may take; auto (the default) is a
                         quarter of this machine's memory, at most 12 GB

Before a model loads here, the memory free now must hold it plus 1.5 GB and
memory pressure must be normal; otherwise the command goes on without it.

Settings live in ~/.runlist/model.json. RUNLIST_MODEL, RUNLIST_MODEL_CAP_GB and
RUNLIST_MODEL_ENDPOINT override them; \`runtime: "openai"\` there points at any
OpenAI-compatible server (mlx_lm.server, llama-server, LM Studio).`,

  glossary: `runlist glossary <term> — look up domain terms and related docs

Searches the glossary table in your docs for matching terms.
Shows definition, related docs, and see-also entries.

Options:
  --list                 List all glossary terms
  --json                 Output as JSON`,

  statuses: `runlist statuses — manage per-project status taxonomy

Subcommands:
  list [--type <t>] [--json]            Default. Table view of every status × type with all flags.
                                        --type accepts comma-separated types.
  add <name> --type <t> [--like <e>] [flags...]
                                        Add a new status. --like <existing> clones every flag from
                                        another status; user flags override. Inserts before the
                                        first terminal/archive status. Refuses if name already
                                        exists or is invalid.
  set <name> --type <t> <flags...>      Edit flags on an existing status. Refuses if status doesn't
                                        exist. Flags overwrite individually.
  remove <name> --type <t>              Delete a status entry. Refuses if any docs use the status
                                        (lists offenders, suggests \`runlist migrate\`). Warns if an
                                        explicit lifecycle export references the name.
  migrate <type>                        One-shot conversion of array-form types.<t>.statuses to
                                        rich form, pulling in peer staleDays/context and per-status
                                        requiresModule from taxonomy.moduleRequiredFor.

Flags accepted by add/set:
  --context <expanded|listed|counted>   Briefing layout bucket
  --staleDays <n|null>                  Stale threshold; null = never stale
  --requiresModule / --no-requiresModule
  --terminal / --no-terminal            Closure state — excluded from active-work scope
  --archive / --no-archive              Auto-move to archive dir on transition
  --skipStale / --no-skipStale
  --skipWarnings / --no-skipWarnings
  --quiet / --no-quiet                  Sugar for skipStale + skipWarnings (explicit overrides win)

Workflow flags:
  --yes                                 Skip the confirmation prompt
  --dry-run, -n                         Show the diff without writing
  --ignore-lifecycle-override           Write even when an explicit \`lifecycle\` export
                                        would silently mask the per-status flags

Examples:
  runlist statuses                                                  # list everything
  runlist statuses add paused --type plan --like blocked --quiet
  runlist statuses set archived --type plan --no-quiet
  runlist statuses remove obsolete --type plan
  runlist statuses migrate plan                                     # array → rich

Lifecycle-override gotcha: if your config has both rich-form types and an explicit
\`export const lifecycle\`, the runtime ignores per-status flags. The CLI refuses
to write in that case unless you pass --ignore-lifecycle-override; the recommended
fix is to delete the explicit \`lifecycle\` block so flags take effect.`,

  bulk: `runlist bulk archive <f1> <f2> ... — archive multiple files at once

Archives each file in an independent per-item transaction: sets status to
archived, moves to archive directory, and updates references (links to a saved
prompt are left as they are). This is explicitly not all-or-none; --json
reports archived/failed for every item. The index is regenerated once after
all item attempts. Plans without a completed \`## Closeout\` fail individually,
including in previews.

Use --dry-run (-n) to preview changes without writing anything.`,

  blockers: `runlist blockers — what blocks work, and how much

Lists every [!] box in a live document, grouped by its \`blocked:\` tail
(\`plan:\`, \`decision:\`, \`external:\` or \`deploy:\` and what), the blocker
holding the most boxes first. A [!] box with no tail is listed under
"(no blocker named)"; \`runlist check\` warns on it.

  runlist blockers          One line per blocker, its boxes under it.
  runlist blockers --json   The same groups as JSON.`,
  boxes: `runlist boxes [file...] [--label <word>] — open boxes, by document

Lists every open box (\`[ ]\`, \`[~]\` and \`[!]\`) in live documents, the document
with the most first. The first line is the total, with how many are blocked and
partway. It only reports: boxes never make it exit with an error.

  --label <word>      Only boxes that start with the word, such as bug
  --since <date>      Only boxes added since the start of that day (YYYY-MM-DD)
  --status <s1,s2>    Only documents with these statuses
  --type <t1,t2>      Only documents of these types
  --count             The totals, without the list
  --json              The same as JSON

Starting with a label: any letter case, singular or plural, so \`**Bugs: x**\`
and \`Bug, found 2026-01-02: x\` both start with \`bug\`, and \`Bugfix x\` does not.
What may come first is bold or italic marks, an HTML anchor, an ID (\`[AB-12]\` or
\`4-2-1:\`), \`Partway <date>:\` or \`Pinned <date>:\`, a \`blocked: <kind>: <reason>.\`
and a word of doubt: suspected, possible, probable, likely, potential or known.

Any word is a label with no setup. To count several words as 1 label:

  export const boxLabels = { bug: ['bug', 'defect'] };

--since: a box is new when no tracked Markdown file had a box with that label
and the same first 60 characters after it at the last commit before the date,
leaving out markup and a short note such as \`, found 2026-01-02:\`.
So a box that moved, was ticked and reopened, or changed its mark is not new.
One that was reworded, or got the label since, is. When a document has new boxes
and lost some that were open then, the new ones may be those reworded: the
smaller of the 2 numbers is printed. Boxes that start the same as an older one,
but are more now than then, are counted apart and not listed. A file Git does
not track has no history, so all its boxes count as new.`,
  children: `runlist children <plan> — a plan's children

Alias: \`runlist child\`.

Lists the live plans whose \`parent_plan\` names the plan, by status and then
the most recently updated, each with its age and the start of its next step.
Ranked children appear first. Each plan can have one parent. Use
\`related_plans\` for other links and \`runlist hub <hub>\` for the full list,
including plans ranked under a different owner. To move a plan, use
\`runlist parent <plan> <parent>\`.

  runlist children <plan>          The plan's children, one line each.
  runlist children <plan> --json   The same rows as JSON.`,

  hubs: `runlist hubs [--json] [--limit N] [--sort <order>] — list coordination hubs

Shows one row per live coordination hub, with its status, plan count, age and
next available plan. Roadmaps have their own view (runlist roadmaps).

  runlist hubs                Show all rows, most stale first.
  runlist hubs --limit N      Limit the printed rows.
  runlist hubs --sort recent  Sort by age, recent, related, title or status.
  runlist hubs --json         Return { count, lists } with plans and nextPlan per hub.

For one hub, use \`runlist hub <hub>\`. The legacy commands \`runlist lists\` and
\`runlist list\` select the same hubs and return the same JSON.`,

  hub: `runlist hub <hub> — inspect a hub and work through its plans

A hub is a plan. Its ranked plans come first, followed by live plans that name
it as their parent, then other live plans listed in its \`related_plans\`.
An ordered hub ranks its plans with a \`hub:\` array. The legacy \`runlist:\`
array still works. A coordination hub can rank plans with links under
\`## Ranked queue\` or \`## Order of operations\`.

  runlist hub <hub> [--json]            Show its plans and statuses.
  runlist hub show <hub> [--json]       Same view, with an explicit subcommand.
  runlist hub next <hub> [--json]       Start the first available plan and print its card.
                                       Skips archived and parked plans.
  runlist hub add <hub> <plan...>       Add existing plans or scaffold bare slugs.
                                       Sets parent_plan only when the plan has no parent.
  runlist hub remove <hub> <plan...>    Remove plans from the order.
                                       --clear-parent also clears their back-references.
  runlist hub reorder <hub> <plan> --before|--after <other>
  runlist hub reorder <hub> <plan...>   Move one plan or supply the full new order.

Add, remove and reorder work on ordered hubs and accept --dry-run and --json.
For next, --full prints the full plan, --no-index skips index regeneration and
--show-files prints the files footer.

Use \`runlist new hub <hub> --hub a,b,c\` to scaffold an ordered hub. To
convert existing \`runlist:\` arrays to \`hub:\`, preview with
\`runlist doctor --migrate-hubs\` and write with
\`runlist doctor --migrate-hubs --apply\`.`,

  lists: `runlist lists [show|next|add|remove|reorder] — legacy hub commands

Alias: \`runlist list\`.

Without a subcommand, this is the dashboard. See \`runlist hubs --help\` for
its options. The subcommands accept the same arguments as \`runlist hub\`.
See \`runlist hub --help\` for details.`,

  'bulk-tag': `runlist bulk-tag [files...] — fill in type/status frontmatter on pre-existing markdown

Scans the docs tree for files that are missing either \`type:\` or \`status:\`
(or have no frontmatter block at all) and writes minimal frontmatter so they
appear in \`runlist list\`, \`query\`, and \`briefing\`.

Type is inferred from the file's subdir under docsRoot:
  docs/plans/foo.md    → type: plan,   status: planned
  docs/prompts/bar.md  → type: prompt, status: pending
  docs/baz.md          → type: doc,    status: draft

Already-tagged files (both \`type:\` and \`status:\` set) are skipped. Files
under the archive directory are excluded.

Flags:
  --type <t>       Override inferred type for every candidate.
  --status <s>     Override the per-type default status.
  --json           Emit a structured candidate list.
  --dry-run (-n)   Preview without writing.

Pass file paths as positional args to scope to those files only; otherwise
the whole docs tree is scanned.`,
};

const GLOBAL_VALUE_OPTIONS = new Set(['--config', '--root', '--type']);
const GLOBAL_BOOLEAN_OPTIONS = new Set(['--dry-run', '-n', '--verbose']);

function splitGlobalArgs(args) {
  let commandIndex = -1;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (GLOBAL_VALUE_OPTIONS.has(arg)) {
      if (args[i + 1] === undefined || args[i + 1].startsWith('-')) die(`Missing value for global option \`${arg}\`.`);
      i += 1;
      continue;
    }
    if (GLOBAL_BOOLEAN_OPTIONS.has(arg)) continue;
    commandIndex = i;
    break;
  }

  const command = canonicalCommand(commandIndex === -1 ? 'overview' : args[commandIndex]);
  const rest = [];
  let explicitConfig = null;
  let rootArg = null;
  let typeArg = null;
  const typeArgs = [];
  let dryRun = false;
  let verbose = false;

  for (let i = 0; i < args.length; i += 1) {
    if (i === commandIndex) continue;
    const arg = args[i];
    const beforeCommand = commandIndex === -1 || i < commandIndex;
    if (GLOBAL_VALUE_OPTIONS.has(arg)) {
      const local = !beforeCommand && commandOwnsOption(command, arg);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('-')) die(`Missing value for \`${arg}\`.`);
      if (local) rest.push(arg, next);
      else if (arg === '--config') explicitConfig = next;
      else if (arg === '--root') rootArg = next;
      else { typeArg = next; typeArgs.push(next); }
      i += 1;
      continue;
    }
    if (arg === '--dry-run' || arg === '-n') { dryRun = true; continue; }
    if (arg === '--verbose') {
      if (!beforeCommand && commandOwnsOption(command, arg)) rest.push(arg);
      else verbose = true;
      continue;
    }
    rest.push(arg);
  }

  return { command, typed: commandIndex === -1 ? null : args[commandIndex], rest, explicitConfig, rootArg, typeArg, typeArgs, dryRun, verbose };
}

// Every value given for `option`, as `--type x` or `--type=x`.
function optionValues(args, option) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === option && args[i + 1] !== undefined) values.push(args[++i]);
    else if (args[i].startsWith(`${option}=`)) values.push(args[i].slice(option.length + 1));
  }
  return values;
}

// Where planning is off, the briefing views end with the planning-off line.
async function writePlanningOffLine(config) {
  const { planningOffLine } = await import('../src/handoffs-scope.mjs');
  const { documentsWaitingForSetup } = await import('../src/setup-waiting.mjs');
  process.stdout.write(`${planningOffLine(await documentsWaitingForSetup(config))}\n`);
}

// A type a command takes as a positional argument rather than --type, which
// the planning gate reads like one: `statuses migrate <type>` and the new
// value of `migrate type <old> <new>`.
function positionalTypeSelector(command, args) {
  const positional = args.filter(arg => !arg.startsWith('-'));
  if (command === 'statuses' && positional[0] === 'migrate' && positional[1]) return { type: positional[1], spelling: `statuses migrate ${positional[1]}` };
  if (command === 'migrate' && positional[0] === 'type' && positional[2]) return { type: positional[2], spelling: `migrate type ${positional[1]} ${positional[2]}` };
  return null;
}

// The verbs that can change a document, for the carry that runs before them
// in a repository with no config (src/handoffs-mode.mjs carryBeforeChange).
const DOCUMENT_CHANGES = new Set(['parent', 'use', 'next', 'archive', 'set', 'tick', 'status', 'bulk', 'bulk-tag', 'touch', 'rename', 'migrate', 'fix-refs', 'sync-status', 'fix-membership', 'record', 'decision', 'question']);
function savesPrompts(command, args) {
  return command === 'baton' || (command === 'new' && args.find(arg => !arg.startsWith('-')) === 'prompt') || (command === 'prompts' && args[0] === 'new');
}
function changesDocuments(command, args) {
  if (DOCUMENT_CHANGES.has(command)) return true;
  if (command === 'prompts') return ['use', 'resume', 'next', 'archive', 'link', 'hold', 'shelve', 'unhold', 'unshelve'].includes(args[0]);
  if (command === 'hub' || command === 'lists') return commandPlanning(command, args)?.requirement === 'action';
  if (command === 'roadmap') return args.some(arg => ['next', 'add', 'remove', 'reorder'].includes(arg));
  if (command === 'yardstick') return ['mark', 'close', 'fold', 'clear'].includes(args[0]);
  if (command === 'split') return args.includes('--apply');
  if (command === 'lint' || command === 'check') return args.includes('--fix') || (command === 'check' && args.includes('--fix-citations'));
  // Not the transaction, claim and session tools: they are how a stuck move or
  // claim is resolved, so nothing may run ahead of them. Hub migration also
  // needs to preflight its full batch before any document changes.
  if (command === 'doctor') return (args.includes('--apply') || args.includes('--yes')) && !args.some(arg => ['--transactions', '--claims', '--session', '--migrate-hubs', '--caps'].includes(arg));
  return false;
}

async function main() {
  const args = process.argv.slice(2);

  // Pre-config flags
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }

  // Before-command options are global. After the command, a schema-declared
  // local option wins; otherwise the historical anywhere-global form remains.
  const parsed = splitGlobalArgs(args);
  let { command, explicitConfig, rootArg, typeArg, typeArgs, dryRun, verbose } = parsed;
  let restArgs = parsed.rest;
  const captureHelpConfig = async topic => {
    _resolvedCommand = 'help';
    _helpTopic = topic;
    _suppressObservability = dryRun || topic === 'desktop';
    if (topic === 'desktop') return;
    try { _resolvedConfig = await resolveConfig(process.cwd(), explicitConfig); } catch { /* help works with broken config */ }
  };

  // Tolerate accidentally pasting the command prefix twice, while leaving all
  // remaining arguments to the normal `use` grammar and path validation.
  if (command === 'use') {
    while ((restArgs[0] === 'runlist' || restArgs[0] === 'dotmd') && restArgs[1] === 'use') restArgs = restArgs.slice(2);
  }

  // Reconstruct the active global flags for proxy commands (e.g. `watch`) that
  // re-invoke the CLI in a child process and must propagate them through.
  const globalFlagArgs = () => {
    const out = [];
    if (explicitConfig) out.push('--config', explicitConfig);
    if (rootArg) out.push('--root', rootArg);
    if (typeArg) out.push('--type', typeArg);
    if (dryRun) out.push('--dry-run');
    if (verbose) out.push('--verbose');
    return out;
  };

  // Apply global --root / --type filters to an index in place. Shared by the
  // common index path below AND the early-dispatched commands (plans, runlists,
  // presets) that build their own index, so filtering is consistent everywhere.
  // Recomputes BOTH countsByStatus and countsByType so filtered JSON never
  // reports corpus-wide tallies.
  function applyIndexFilters(idx) {
    if (rootArg) {
      idx.docs = idx.docs.filter(d => d.root === rootArg || d.root.endsWith('/' + rootArg) || d.root.split('/').pop() === rootArg);
    }
    if (typeArg) {
      const types = typeArg.split(',').map(t => t.trim()).filter(Boolean);
      idx.docs = idx.docs.filter(d => types.includes(d.type));
    }
    if (rootArg || typeArg) {
      idx.errors = idx.errors.filter(e => idx.docs.some(d => d.path === e.path));
      idx.warnings = idx.warnings.filter(w => idx.docs.some(d => d.path === w.path));
      idx.countsByStatus = {};
      idx.countsByType = {};
      for (const doc of idx.docs) {
        const status = doc.status ?? 'unknown';
        idx.countsByStatus[status] = (idx.countsByStatus[status] ?? 0) + 1;
        const type = doc.type || 'unknown';
        if (!idx.countsByType[type]) idx.countsByType[type] = {};
        idx.countsByType[type][status] = (idx.countsByType[type][status] ?? 0) + 1;
      }
    }
  }

  // One help renderer for `runlist help <cmd>` and `runlist <cmd> --help`, so
  // both spellings say the same thing, including where planning is off.
  const renderCommandHelp = async (name, helpArgs) => {
    if (_resolvedConfig?.mode === 'handoffs') {
      if (commandPlanning(name, helpArgs)) {
        const { planningOffLine } = await import('../src/handoffs-scope.mjs');
        const { documentsWaitingForSetup } = await import('../src/setup-waiting.mjs');
        return `${planningOffLine(await documentsWaitingForSetup(_resolvedConfig))}\n`;
      }
      const { handoffsCommandHelp } = await import('../src/handoffs-help.mjs');
      const text = handoffsCommandHelp(name);
      if (text) return `${text}\n`;
    }
    const focused = focusedCommandHelp(name, helpArgs);
    let text = focused?.fallback ? `No focused help for this request; showing complete \`runlist ${name} --help\`.\n\n` : '';
    text += `${focused?.text ?? HELP[name] ?? commandUsage(name)}\n`;
    if (name === 'new' && !focused?.text) {
      // Best effort: outside a runlist repo, or with a broken config, the
      // static help above is the whole answer.
      try {
        const repoConfig = _resolvedConfig;
        if (repoConfig?.configFound !== false) {
          const { newHelpForRepo } = await import('../src/new.mjs');
          text += `\n${newHelpForRepo(repoConfig)}\n`;
        }
      } catch { /* static help already printed */ }
    }
    return text;
  };

  if (command === 'help' || command === '--help' || command === '-h') {
    const topic = restArgs[0];
    const topicCommand = topic && commandDefinition(topic) && !HELP[`help:${topic}`] ? commandDefinition(topic).name : null;
    await captureHelpConfig(topic ? (HELP[topic] || HELP[`help:${topic}`] || topicCommand ? topic : '(unknown)') : '_main');
    if (_resolvedConfig?.mode === 'handoffs' && (!topic || topic === 'all' || topic === 'statuses')) {
      process.stdout.write(`${topic === 'statuses' ? HANDOFFS_STATUS_HELP : HANDOFFS_HELP}\n`);
      return;
    }
    if (topic) {
      const key = `help:${topic}`;
      if (HELP[key]) { process.stdout.write(`${HELP[key]}\n`); return; }
      if (topicCommand) { process.stdout.write(await renderCommandHelp(topicCommand, [])); return; }
      if (HELP[topic]) { process.stdout.write(`${HELP[topic]}\n`); return; }
      process.stderr.write(`Unknown help topic: ${topic}\n\nAvailable topics: all, statuses\nPer-command help: runlist <cmd> --help\n`);
      process.exitCode = 1;
      _exitFailureMessage = 'Unknown help topic';
      return;
    }
    process.stdout.write(`${HELP._main}\n`);
    return;
  }

  const dispatchPolicy = commandPolicy(command);
  _resolvedCommand = command;
  const doctorSubMode = command === 'doctor' && (
    args.includes('--statuses') || args.includes('--migrate-template')
    || args.includes('--migrate-prompts') || args.includes('--frontmatter-fix')
    || args.includes('--project') || args.includes('--prompts')
  );
  const doctorExplicitApply = args.includes('--apply') || args.includes('--yes');
  const doctorPreview = command === 'doctor' && (!doctorSubMode || args.includes('--migrate-hubs')) && !doctorExplicitApply;
  const effectiveDryRun = dryRun || doctorPreview;
  const passiveMachineContext = command === 'agent-context' || command === 'config' || command === 'setup'
    || (command === 'context' && args.includes('--json') && args.includes('--compact'));
  // Git/frontmatter drift is validation work, not index construction. Keep the
  // bounded history scan on commands that report or repair that drift; ordinary
  // reads still run schema/reference validation without walking 10k commits.
  const gitStaleness = command === 'check' || command === 'doctor';
  _suppressObservability = effectiveDryRun || command === 'hud' || passiveMachineContext;
  const hostDiagnostics = command === 'doctor' && restArgs.includes('--hosts');
  const updateInspection = command === 'update' && restArgs.includes('--check');
  if (hostDiagnostics || updateInspection) _suppressObservability = true;

  // Per-command help
  if (args.includes('--help') || args.includes('-h')) {
    requireCommandPolicy(command, dispatchPolicy);
    if (!hostDiagnostics && !updateInspection) await captureHelpConfig(command);
    const helpArgs = restArgs.filter(arg => arg !== '--help' && arg !== '-h');
    process.stdout.write(await renderCommandHelp(command, _resolvedConfig?.mode === 'handoffs' ? helpArgs : restArgs));
    return;
  }

  if (command === 'completions') {
    requireCommandPolicy(command, dispatchPolicy);
    try { restArgs = validateCommandArgs(command, restArgs); } catch (err) { die(err.message); }
    const { runCompletions } = await import('../src/completions.mjs');
    runCompletions(restArgs);
    return;
  }

  if (command === 'doctor' && restArgs.some(arg => ['--caps', '--check', '--write-baseline'].includes(arg))) {
    if (!restArgs.includes('--caps')) die('Use --check or --write-baseline with runlist doctor --caps.');
    if (rootArg || typeArg || restArgs.some(arg => !['--caps', '--check', '--write-baseline', '--apply', '--yes', '--json'].includes(arg))) {
      die('runlist doctor --caps checks all plan roots and runs separately from other doctor modes.');
    }
    if (restArgs.includes('--check') && restArgs.includes('--write-baseline')) die('Choose either --check or --write-baseline.');
    if (doctorExplicitApply && !restArgs.includes('--write-baseline')) die('Only --write-baseline accepts --apply with --caps.');
  }

  // Host diagnostics must work before project setup and with a broken project
  // config. This branch deliberately imports no project JavaScript and runs no
  // state migration or document sweep. Only selected repairs can write.
  if (command === 'doctor' && restArgs.includes('--hosts')) {
    requireCommandPolicy(command, dispatchPolicy);
    try { restArgs = validateCommandArgs(command, restArgs); } catch (err) { die(err.message); }
    const { runDoctorHosts } = await import('../src/doctor-hosts.mjs');
    await runDoctorHosts(restArgs, { repoRoot: process.cwd() }, { dryRun });
    return;
  }

  if (command === 'update') {
    requireCommandPolicy(command, dispatchPolicy);
    try { restArgs = validateCommandArgs(command, restArgs); } catch (err) { die(err.message); }
    const { runUpdate } = await import('../src/update.mjs');
    await runUpdate(restArgs, { repoRoot: process.cwd() }, { dryRun, verbose });
    return;
  }

  if (command === 'install') {
    requireCommandPolicy(command, dispatchPolicy);
    try { restArgs = validateCommandArgs(command, restArgs); } catch (err) { die(err.message); }
    const { runInstall } = await import('../src/install.mjs');
    await runInstall(restArgs, { repoRoot: process.cwd() }, { dryRun });
    return;
  }

  if (command === 'doctor' && restArgs.some(arg => ['--live', '--repair', '--claude-config', '--claude-bin'].includes(arg))) {
    die('Live diagnostics, host repair and Claude selectors require runlist doctor --hosts.');
  }

  if (command === 'baton' && restArgs.includes('--template')) {
    _suppressObservability = true;
    requireCommandPolicy(command, dispatchPolicy);
    try { restArgs = validateCommandArgs(command, restArgs); } catch (err) { die(err.message); }
    const { runBaton } = await import('../src/baton.mjs');
    await runBaton(restArgs, locateConfig(process.cwd(), explicitConfig), { dryRun });
    return;
  }

  if (command === 'desktop') {
    requireCommandPolicy(command, dispatchPolicy);
    try { restArgs=validateCommandArgs(command,restArgs); } catch(err) { die(err.message); }
    if(restArgs[0]==='install') {
      const {runDesktopInstall}=await import('../src/desktop-install.mjs');
      await runDesktopInstall(restArgs,{dryRun});
    } else {
      const {runDesktop}=await import('../src/desktop.mjs');
      runDesktop(restArgs,{dryRun});
    }
    return;
  }

  // In a Desktop worktree session a hook runs in the main checkout, and only
  // its input names the folder Claude works in. Commands run there, so the
  // hook answers for that folder. Outside a hook nothing is read: a session's
  // own `runlist hud` may have an input that never ends.
  let hookInput = null;
  if (command === 'guard' || (command === 'hud' && (restArgs.includes('--prompt-submit') || (process.env.CLAUDE_PLUGIN_ROOT && !process.stdin.isTTY)))) {
    const { readHookStdin } = await import('../src/guard.mjs');
    hookInput = await readHookStdin(command === 'guard' || restArgs.includes('--prompt-submit') ? {} : { timeout: 500 });
    try {
      const { cwd } = JSON.parse(hookInput);
      // Only to a worktree of the project the hook started in: Claude's own
      // folder can also be one a command moved to, outside any project.
      if (typeof cwd === 'string' && path.isAbsolute(cwd) && path.resolve(cwd) !== process.cwd()) {
        const { sameProjectWorktree } = await import('../src/main-checkout.mjs');
        if (sameProjectWorktree(cwd, process.cwd())) process.chdir(cwd);
      }
    } catch { /* no input, or a folder that is gone: this one */ }
  }

  // A folder of repositories (src/workspace.mjs): with no repository config
  // here, a workspace config at or above this folder runs the command in the
  // member that owns it. Inside any repository nothing changes.
  if (!explicitConfig && (command === 'workspace' || !locateConfig(process.cwd()).configPath)) {
    const { workspaceAt, findWorkspaceFile, loadWorkspace, runWorkspace, runWorkspaceSummary } = await import('../src/workspace.mjs');
    const workspaceFile = workspaceAt(process.cwd());
    if (workspaceFile) {
      process.exitCode = await runWorkspace(workspaceFile, command, [...globalFlagArgs(), ...restArgs], { input: hookInput ?? '' });
      return;
    }
    if (command === 'workspace') {
      try { restArgs = validateCommandArgs(command, restArgs); } catch (err) { die(err.message); }
      const found = findWorkspaceFile(process.cwd());
      if (!found) {
        process.stdout.write(`No workspace: no ${'.runlist/workspace.mjs'} in this folder or any folder above it.\n`);
        return;
      }
      process.exitCode = await runWorkspaceSummary(await loadWorkspace(found), { json: restArgs.includes('--json') });
      return;
    }
  }

  let config;
  try {
    config = await resolveConfig(process.cwd(), explicitConfig);
    // A linked worktree of a handoffs-only project shares its main checkout's
    // handoffs. Setup and init change the checkout they run in.
    if (!explicitConfig) {
      const { assertOwnSetup, shareHandoffs } = await import('../src/worktree-handoffs.mjs');
      if (!['setup', 'init'].includes(command)) config = await shareHandoffs(config, process.cwd());
      else if (!restArgs.includes('--handoffs')) assertOwnSetup(config, process.cwd());
    }
  } catch (err) {
    if (command === 'guard') {
      process.stdout.write('{}\n');
      return;
    }
    // A prompt hook runs on every user message; a broken config must not
    // turn each one into an error.
    if (command === 'hud' && restArgs.includes('--prompt-submit')) return;
    throw err;
  }
  _resolvedConfig = config;
  // The one place that reaches an OpenCode session running without the
  // integration — whatever verb it reaches for first. stderr, so `--json`
  // consumers are untouched, and once per session so it informs rather than
  // nags. `install`/`doctor`/`update` are skipped: they report this themselves,
  // and telling `runlist install opencode` to run `runlist install opencode` is
  // noise.
  if (!['install', 'doctor', 'update', 'hud', 'guard', 'setup', 'config'].includes(command)) {
    const { degradedIdentityNotice } = await import('../src/host-integration.mjs');
    const notice = degradedIdentityNotice(config?.repoRoot, { version: pkg.version });
    if (notice) process.stderr.write(`${notice}\n`);
  }

  const suppressSideEffects = effectiveDryRun || command === 'hud' || command === 'guard' || passiveMachineContext;
  Object.defineProperty(config, '_execution', {
    value: { dryRun, passive: command === 'hud' || passiveMachineContext, suppressSideEffects, gitStaleness },
    enumerable: false,
  });
  // Init owns scaffolding and validates policy before writing. Do not migrate
  // legacy state ahead of that validation (including a refused init request).
  if (!suppressSideEffects && command !== 'init') {
    const { migrateStateDirectory } = await import('../src/state-migration.mjs');
    const { LEGACY_STATE_DIR, STATE_DIR } = await import('../src/naming.mjs');
    const migration = migrateStateDirectory(config.repoRoot);
    if (migration.status === 'migrated') {
      process.stderr.write(`[runlist] migrated ${LEGACY_STATE_DIR}/ → ${STATE_DIR}/ (session state moved; repository files unchanged)\n`);
    } else if (migration.status === 'refused') {
      warn(migration.message);
    }
  }
  // Unknown names may still be user-defined query presets. Every built-in
  // dispatcher branch, including mutators above the shared index path, must be
  // present in the centralized command policy registry.
  // A project's own preset called `save` or `resume` is that preset.
  if (parsed.typed && parsed.typed !== command && config.presets[parsed.typed]) command = parsed.typed;
  if (!config.presets[command]) requireCommandPolicy(command, dispatchPolicy);

  // Handoffs-only projects (src/handoffs-mode.mjs) have no plans or docs. A
  // command the registry marks as needing planning, or any command whose
  // arguments ask for a type other than prompts, says planning is off and
  // names the command that turns it on. The arguments are read as the command
  // will run them: a preset's own arguments included, every --type counted
  // (repeated, comma-separated, or --type=x), and the positional type a
  // command takes (`statuses migrate <type>`, `migrate type <old> <new>`).
  // This runs before argument validation so `runlist runlist` with no hub
  // gets the same answer.
  if (config.mode === 'handoffs') {
    const { requirePlanning } = await import('../src/handoffs-scope.mjs');
    const preset = config.presets[command];
    const effective = [...(preset ?? []), ...restArgs];
    const json = effective.includes('--json');
    const types = [...typeArgs, ...optionValues(effective, '--type')].flatMap(value => value.split(',')).map(type => type.trim()).filter(Boolean);
    const others = types.filter(type => type !== 'prompt');
    const positionalType = preset ? null : positionalTypeSelector(command, restArgs);
    const planning = commandPlanning(command, restArgs);
    const typed = !planning && others.length > 0;
    const selected = !planning && !typed && positionalType && positionalType.type !== 'prompt';
    const requirement = planning?.requirement ?? (typed ? (preset || commandPolicy(command)?.mutation === 'none' ? 'view' : 'action') : selected ? 'action' : null);
    if (requirement) {
      for (const w of config.configWarnings ?? []) warn(w);
      const what = selected ? `\`runlist ${positionalType.spelling}\``
        : `\`runlist ${[command, planning?.subcommand].filter(Boolean).join(' ')}${typed ? ` --type ${others.join(',')}` : ''}\``;
      const { documentsWaitingForSetup } = await import('../src/setup-waiting.mjs');
      if (requirePlanning(config, what, requirement, { json, waiting: await documentsWaitingForSetup(config) })) return;
    }
  }

  try {
    restArgs = validateCommandArgs(command, restArgs, { preset: Boolean(config.presets[command]) });
  } catch (err) {
    die(err.message);
  }

  if (config.checkout && fileArgIndexes(command, restArgs).length) {
    const { assertOneMeaning } = await import('../src/worktree-handoffs.mjs');
    const { promptDirectory } = await import('../src/new.mjs');
    assertOneMeaning(config, promptDirectory(config), restArgs, fileArgIndexes(command, restArgs));
  }

  // Sharing handoffs with the main checkout: say so before anything changes if
  // it cannot be written, and bring along what an older runlist saved here.
  if (config.checkout && !effectiveDryRun && (changesDocuments(command, restArgs) || savesPrompts(command, restArgs))) {
    const { assertMainWritable, bringLeftPrompts, namedHere, namesPath } = await import('../src/worktree-handoffs.mjs');
    assertMainWritable(config.checkout);
    const moved = await bringLeftPrompts(config, { saving: savesPrompts(command, restArgs) });
    // A name or path given for one of them means that one, also when it had to
    // take another name beside a handoff already there.
    const { promptDirectory } = await import('../src/new.mjs');
    const items = moved.map(item => ({ ...item, name: path.basename(item.source) }));
    const targets = new Set(moved.map(item => item.target));
    for (const at of moved.length ? fileArgIndexes(command, restArgs) : []) {
      const arg = restArgs[at];
      const named = moved.find(item => namesPath(arg, item.source, config.checkout.worktree))
        ?? (path.basename(arg) === arg ? namedHere(items, promptDirectory(config), config.archiveDir, arg, targets).own : null);
      if (named) restArgs[at] = named.target;
    }
  }

  // A prompt committed on this worktree's branch is used where it is.
  let committedNext = null;
  if (config.checkout) {
    const files = fileArgIndexes(command, restArgs);
    const picks = ['use', 'next', 'resume'].includes(command === 'prompts' ? restArgs[0] : command);
    if (files.length || picks) {
      const { committedPromptCommand } = await import('../src/worktree-handoffs.mjs');
      const { promptDirectory } = await import('../src/new.mjs');
      const own = await committedPromptCommand(config, promptDirectory(config), restArgs, { files, picks, changes: changesDocuments(command, restArgs), dryRun: effectiveDryRun });
      if (own?.moves?.length) {
        const shared = file => toRepoPath(file, config.repoRoot);
        process.stderr.write(`[dry-run] Would move ${own.moves.length === 1 ? 'a handoff' : `${own.moves.length} handoffs`} saved in this worktree to the project's main folder, ${config.repoRoot}:\n${own.moves.map(move => `  ${toRepoPath(move.source, config.checkout.worktree)} → ${shared(move.target)}\n`).join('')}`);
        if (!picks) {
          process.stderr.write(`[dry-run] \`runlist ${command}\` then runs there; nothing else is previewed until ${own.moves.length === 1 ? 'it has' : 'they have'} moved.\n`);
          return;
        }
        const { promptArchiveTarget } = await import('../src/lifecycle.mjs');
        const { target } = own.moves.find(move => move.source === own.file);
        own.config.archivesAfterMove = { from: shared(target), to: shared(promptArchiveTarget(target, config)) };
      }
      if (own) {
        Object.defineProperty(own.config, '_execution', { value: config._execution, enumerable: false });
        _resolvedConfig = config = own.config;
        restArgs = own.args;
        // `prompts next` takes no name; `use` with the file does the same.
        if (!restArgs.includes(own.file) && command === 'prompts') restArgs = ['use', own.file, ...restArgs.slice(1)];
        else if (!restArgs.includes(own.file) && command === 'use') restArgs = [own.file, ...restArgs];
        if (command === 'next') committedNext = own.file;
      }
    }
  }

  // Before any config, prompts an older runlist saved in the root prompts/
  // move to docs/prompts/ ahead of a command that changes documents
  // (src/handoffs-mode.mjs), so none is consumed, archived or rewritten where
  // runlist no longer writes. A file argument naming a moved prompt follows it.
  if (!config.configFound && changesDocuments(command, restArgs)) {
    const { carryBeforeChange } = await import('../src/handoffs-mode.mjs');
    const carried = await carryBeforeChange(config, { dryRun: effectiveDryRun });
    if (carried?.preview) {
      process.stderr.write(`[dry-run] \`runlist ${command}\` then runs on the moved prompts; nothing else is previewed until they have moved.\n`);
      return;
    }
    if (carried) {
      restArgs = restArgs.map(arg => {
        const move = carried.moves.find(item => [process.cwd(), config.repoRoot].some(base => path.resolve(base, arg) === item.source));
        return move ? move.target : arg;
      });
      // Run from a subfolder, the docs root is that subfolder, and the moved
      // prompts are in docs/prompts/ at the project's top: the command reads
      // them there.
      if (path.resolve(config.docsRoot) !== path.resolve(config.repoRoot)) {
        const execution = config._execution;
        config = await resolveConfig(config.repoRoot);
        Object.defineProperty(config, '_execution', { value: execution, enumerable: false });
        _resolvedConfig = config;
      }
    }
  }

  // Init — runInit re-resolves the config from disk internally (after any
  // starter-config write), so we don't need to pre-pass it.
  if (command === 'init') {
    const { runInit } = await import('../src/init.mjs');
    await runInit(process.cwd(), config, { dryRun, argv: restArgs });
    return;
  }

  if (command === 'config') {
    if (rootArg || typeArg) die('Config inspection does not use --root/--type query filters. Inspect root with runlist config get root; edit project layout manually.');
    const { runConfig } = await import('../src/config-command.mjs');
    await runConfig(restArgs, config, { dryRun });
    return;
  }

  if (command === 'setup') {
    if (rootArg || typeArg) die('Setup does not use --root/--type query filters. Choose a fresh docs folder with --docs-root; existing configured roots are preserved.');
    const { runSetup } = await import('../src/setup.mjs');
    await runSetup(restArgs, config, { dryRun });
    return;
  }

  // Watch is a proxy — re-inject the active globals so the child re-resolves
  // the same config/filters.
  if (command === 'watch') { const { runWatch } = await import('../src/watch.mjs'); runWatch([...globalFlagArgs(), ...restArgs], config); return; }

  // Hook commands (`hud`, `guard`) fire in EVERY repo via the globally-enabled
  // plugin — `guard` runs on every Bash/Read/Edit. They must stay silent where
  // runlist isn't used, so don't nag them about a missing config (they no-op
  // cleanly on their own). The warning is still useful for interactive commands.
  const HOOK_COMMANDS = new Set(['hud', 'guard']);
  // A prompt saved here creates a handoffs-only config itself (src/handoffs-mode.mjs).
  const savesPrompt = command === 'baton' || (command === 'new' && restArgs.find(a => !a.startsWith('-')) === 'prompt')
    || (command === 'prompts' && restArgs[0] === 'new');
  if (!config.configFound && command !== 'init' && command !== 'overview' && !(command === 'use' && !restArgs.length) && !HOOK_COMMANDS.has(command) && !savesPrompt) {
    warn(NO_CONFIG);
  }

  if (config.configWarnings && config.configWarnings.length > 0) {
    for (const w of config.configWarnings) {
      warn(w);
    }
  }

  if (verbose) {
    process.stderr.write(`Config: ${config.configPath ?? 'none'}\n`);
    const roots = config.docsRoots || [config.docsRoot];
    process.stderr.write(`Docs root${roots.length > 1 ? 's' : ''}: ${roots.join(', ')}\n`);
    process.stderr.write(`Repo root: ${config.repoRoot}\n`);
  }

  // A printed list shows status, title, age and next step, none of which the
  // validating passes produce, so it reads the index the way `prompts` and
  // `hud` do. `--json` emits each document's warnings and errors, so it still
  // pays for the full pass.
  const listIndexOptions = listArgs => (listArgs.includes('--json') ? {} : { fast: true });

  // Preset aliases (user config can override built-in commands below)
  if ((command === 'stale' || command === 'actionable') && !config.configuredPresetNames.has(command)) {
    const { buildIndex } = await import('../src/index.mjs');
    const { runQuery } = await import('../src/query.mjs');
    const { statusMetadataFor } = await import('../src/status-metadata.mjs');
    const index = buildIndex(config, listIndexOptions(restArgs));
    applyIndexFilters(index);
    const docs = index.docs.filter(doc => {
      const metadata = statusMetadataFor(config, doc.type, doc.status);
      if (command === 'stale') return doc.isStale && !metadata?.skipStale;
      return metadata?.context === 'expanded'
        && doc.hasNextStep
        && !metadata.terminal
        && !metadata.archive
        && !isArchivedPath(doc.path, config);
    });
    runQuery({ ...index, docs }, ['--sort', 'updated', '--all', ...restArgs], config, { preset: command, type: typeArg, root: rootArg });
    return;
  }
  if (config.presets[command]) {
    const { buildIndex } = await import('../src/index.mjs');
    const { runQuery } = await import('../src/query.mjs');
    const index = buildIndex(config, listIndexOptions([...config.presets[command], ...restArgs]));
    applyIndexFilters(index);
    runQuery(index, [...config.presets[command], ...restArgs], config, { preset: command, type: typeArg, root: rootArg });
    return;
  }

  // Built-in list commands — stable across projects regardless of preset config.
  // Two views per type:
  //   `runlist plans`         triage — top 10 by recency, flat with right-aligned [TAG]
  //   `runlist plans status`  pipeline — grouped by status, no per-row tag, all plans
  if (command === 'plans' && restArgs.includes('--tree')) {
    const { loadIndex, renderPlanTree } = await import('../src/children.mjs');
    process.stdout.write(renderPlanTree(loadIndex(config), config));
    return;
  }
  if (command === 'plans') {
    const { buildIndex } = await import('../src/index.mjs');
    const { runQuery, parseQueryArgs } = await import('../src/query.mjs');
    const index = buildIndex(config, listIndexOptions(restArgs));
    applyIndexFilters(index);
    const sub = restArgs[0];
    let defaults;
    let extras = restArgs;
    if (sub === 'status') {
      defaults = ['--type', 'plan', '--exclude-archived', '--sort', 'status', '--all'];
      extras = restArgs.slice(1);
    } else {
      const stageGrouped = parseQueryArgs(restArgs).group === 'stage';
      defaults = ['--type', 'plan', '--exclude-archived', '--sort', 'updated',
        ...(stageGrouped && !restArgs.includes('--limit') ? ['--all'] : ['--limit', '10'])];
    }
    runQuery(index, [...defaults, ...extras], config, { preset: 'plans', type: typeArg, root: rootArg });
    return;
  }
  if (command === 'hub' || (command === 'lists' && commandPlanning(command, restArgs)?.subcommand)) {
    const { runHub } = await import('../src/hub-commands.mjs');
    await runHub(restArgs, config, { dryRun, related: true });
    return;
  }
  if (command === 'hubs' || command === 'lists') {
    const { buildIndex } = await import('../src/index.mjs');
    const { runHubs } = await import('../src/query.mjs');
    const index = buildIndex(config, listIndexOptions(restArgs));
    applyIndexFilters(index);
    runHubs(index, restArgs, config, { legacy: command === 'lists' });
    return;
  }
  // `runlist roadmaps` (dashboard over every roadmap hub) and `runlist roadmap
  // [<hub>] [next]` (one roadmap, or pick up the next action across its
  // runlists). The tier-3 layer above `runlists`.
  if (command === 'roadmaps') {
    const { buildIndex } = await import('../src/index.mjs');
    const { runRoadmaps } = await import('../src/roadmap.mjs');
    const index = buildIndex(config, listIndexOptions(restArgs));
    applyIndexFilters(index);
    runRoadmaps(index, restArgs, config);
    return;
  }
  if (command === 'roadmap') {
    const { buildIndex } = await import('../src/index.mjs');
    const index = buildIndex(config);
    applyIndexFilters(index);
    if (restArgs[0] === 'next') {
      const { runRoadmapNext } = await import('../src/roadmap.mjs');
      await runRoadmapNext(index, restArgs.slice(1), config, { dryRun });
      return;
    }
    const { runRoadmap } = await import('../src/roadmap.mjs');
    runRoadmap(index, restArgs, config);
    return;
  }
  if (command === 'prompts') {
    const { runPrompts } = await import('../src/prompts.mjs');
    await runPrompts(restArgs, config, { dryRun, verbose });
    return;
  }
  // Top-level `runlist use [file]` — the single "start engaging with this doc"
  // verb. Dispatches by the target doc's type: prompt → consume + archive,
  // plan → mark in-session + print, doc → print. With no file: consume oldest
  // pending prompt. See src/use.mjs for the dispatch table.
  if (command === 'use') {
    const { runUse } = await import('../src/use.mjs');
    await runUse(restArgs, config, { dryRun });
    return;
  }
  // `runlist baton [plan] <@draft|->` — the one-command handoff: save the resume
  // prompt, release the plan (one status flip), print the exact commit. See
  // src/baton.mjs for why this is a single verb and not a skill choreography.
  if (command === 'baton') {
    const { runBaton } = await import('../src/baton.mjs');
    await runBaton(restArgs, config, { dryRun, verbose });
    return;
  }
  // `runlist next` is a top-level alias for `runlist use` with no arg — consume
  // the oldest pending prompt. Wired separately so agents who reach for the
  // literal verb "next" don't bounce off an Unknown-command. Any positional
  // arg is ignored (a named file goes through `use`).
  if (command === 'next') {
    const { runUse } = await import('../src/use.mjs');
    await runUse([...(committedNext ? [committedNext] : []), ...restArgs.filter(a => a.startsWith('-'))], config, { dryRun });
    return;
  }

  // Commands that handle their own index building
  if (command === 'app') { const { runApp } = await import('../src/app.mjs'); await runApp(restArgs, config, { dryRun }); return; }
  if (command === 'yardstick') { const { runYardstick } = await import('../src/yardstick-command.mjs'); await runYardstick(restArgs, config, { dryRun }); return; }
  if (command === 'diff') { const { runDiff } = await import('../src/diff.mjs'); runDiff(restArgs, config); return; }
  if (command === 'summary') { const { runSummary } = await import('../src/summary.mjs'); runSummary(restArgs, config); return; }
  if (command === 'deps') { const { runDeps } = await import('../src/deps.mjs'); runDeps(restArgs, config); return; }
  if (command === 'unblocks') { const { runUnblocks } = await import('../src/deps.mjs'); runUnblocks(restArgs, config); return; }
  if (command === 'health') { const { runHealth } = await import('../src/health.mjs'); runHealth(restArgs, config); return; }
  if (command === 'glossary') { const { runGlossary } = await import('../src/glossary.mjs'); runGlossary(restArgs, config); return; }
  if (command === 'model') { const { runModel } = await import('../src/model.mjs'); await runModel(restArgs, config); return; }
  if (command === 'show') { const { runShow } = await import('../src/show.mjs'); runShow(restArgs, config); return; }
  if (command === 'history') { const { runHistory } = await import('../src/history.mjs'); runHistory(restArgs, config); return; }
  if (command === 'xref') {
    const { runXref } = await import('../src/xref.mjs');
    const findings = runXref(restArgs, config);
    if (restArgs.includes('--check') && findings.length) {
      const first = findings[0];
      _exitFailureMessage = `${findings.length} cross-reference finding(s); first: ${first.file}:${first.line}: ${first.text}`;
    }
    return;
  }
  if (command === 'record') {const {runRecordAction}=await import('../src/record-action.mjs');runRecordAction(restArgs,config,{dryRun});return;}
  if (command === 'decision') {const {runDecisionAction}=await import('../src/decision-action.mjs');await runDecisionAction(restArgs,config,{dryRun});return;}
  if (command === 'decisions') {
    const { runDecisions } = await import('../src/decisions.mjs');
    const result = runDecisions(restArgs, config);
    if (result?.defects?.length) {
      const first = result.defects[0];
      _exitFailureMessage = `${result.defects.length} decision defect(s); first: ${first.doc}:${first.line} ${first.message}`;
    }
    return;
  }
  if (command === 'questions') { const { runQuestions } = await import('../src/questions.mjs'); await runQuestions(restArgs, config); return; }
  if (command === 'question') { const { runQuestion } = await import('../src/questions.mjs'); await runQuestion(restArgs, config, { dryRun }); return; }
  if (command === 'export') { const { runExport } = await import('../src/export.mjs'); runExport(restArgs, config, { dryRun, root: rootArg, type: typeArg }); return; }

  // Lifecycle commands
  if (command === 'hud' && restArgs.includes('--prompt-submit')) {
    const { runPromptSubmitHud } = await import('../src/hud.mjs');
    await runPromptSubmitHud(config, { readStdin: async () => hookInput });
    return;
  }
  if (command === 'hud') { const { runHud } = await import('../src/hud.mjs'); runHud(restArgs, config); return; }
  if (command === 'guard') { const { runGuard } = await import('../src/guard.mjs'); await runGuard(restArgs, config, { dryRun, input: hookInput }); return; }
  if (command === 'update') { const { runUpdate } = await import('../src/update.mjs'); await runUpdate(restArgs, config, { dryRun, verbose }); return; }
  if (command === 'install') { const { runInstall } = await import('../src/install.mjs'); runInstall(restArgs, config, { dryRun }); return; }
  if (command === 'errors') { const { runErrors } = await import('../src/errors-read.mjs'); runErrors(restArgs); return; }
  if (command === 'misuse') { const { runMisuse } = await import('../src/misuse-read.mjs'); runMisuse(restArgs, config); return; }
  if (command === 'sessions') { const { runSessions } = await import('../src/sessions.mjs'); runSessions(restArgs, config, { dryRun }); return; }
  if (command === 'journal') { const { runJournal } = await import('../src/journal-read.mjs'); runJournal(restArgs, config); return; }
  if (command === 'unpickup' || command === 'release' || command === 'finish') {
    if (config.mode === 'handoffs') die(`\`runlist ${command}\` was removed. Handoffs: \`runlist baton <slug> @<file>\` saves one, \`runlist use <name>\` resumes one, \`runlist prompts\` lists them.`);
    die(`\`runlist ${command}\` was removed — use the ownership-aware lifecycle verbs:\n  runlist use <file>          # atomically claim + mark in-session + print the plan\n  runlist set <status> <file> # transition and release ownership when leaving in-session\n  runlist archive <file>      # close out atomically`);
  }
  if (command === 'blockers') { const { runBlockers } = await import('../src/blockers.mjs'); runBlockers(restArgs, config); return; }
  if (command === 'boxes') {
    const [{ runBoxes }, { buildIndex: indexDocs }] = await Promise.all([import('../src/boxes.mjs'), import('../src/index.mjs')]);
    const index = indexDocs(config, { fast: true });
    const everyDoc = index.docs;
    applyIndexFilters(index);
    runBoxes(restArgs, config, { everyDoc, docs: index.docs });
    return;
  }
  if (command === 'children') {
    const sub = restArgs.find(a => !a.startsWith('-'));
    if (['next', 'add', 'remove', 'reorder'].includes(sub)) die(`\`runlist children\` only lists a plan's children. To ${sub} a hub's plans: runlist hub ${sub} <hub> ...`);
    const { runHub } = await import('../src/hub-commands.mjs');
    await runHub(restArgs, config, { dryRun, childrenOnly: true });
    return;
  }
  if (command === 'parent') { const { runParent } = await import('../src/children.mjs'); await runParent(restArgs, config, { dryRun }); return; }
  if (command === 'status') { const { runStatus } = await import('../src/lifecycle.mjs'); await runStatus(restArgs, config, { dryRun }); return; }
  if (command === 'set') { const { runSet } = await import('../src/lifecycle.mjs'); await runSet(restArgs, config, { dryRun }); return; }
  if (command === 'tick') { const { runTick } = await import('../src/tick.mjs'); runTick(restArgs, config, { dryRun }); return; }
  if (command === 'ship') { const { runShip } = await import('../src/ship.mjs'); await runShip(restArgs, config, { dryRun }); return; }
  if (command === 'archive') { const { runArchive } = await import('../src/lifecycle.mjs'); runArchive(restArgs, config, { dryRun }); return; }
  if (command === 'bulk' && restArgs[0] === 'archive') { const { runBulkArchive } = await import('../src/lifecycle.mjs'); runBulkArchive(restArgs.slice(1), config, { dryRun }); return; }
  if (command === 'bulk' && restArgs[0] === 'tag') { const { runBulkTag } = await import('../src/bulk-tag.mjs'); runBulkTag(restArgs.slice(1), config, { dryRun }); return; }
  if (command === 'bulk-tag') { const { runBulkTag } = await import('../src/bulk-tag.mjs'); runBulkTag(restArgs, config, { dryRun }); return; }
  if (command === 'touch') { const { runTouch } = await import('../src/lifecycle.mjs'); runTouch(restArgs, config, { dryRun }); return; }
  if (command === 'new') { const { runNew } = await import('../src/new.mjs'); await runNew(restArgs, config, { dryRun, root: rootArg }); return; }
  if (command === 'lint') { const { runLint } = await import('../src/lint.mjs'); runLint(restArgs, config, { dryRun }); return; }
  if (command === 'split') { const { runSplit } = await import('../src/split.mjs'); await runSplit(restArgs, config, { dryRun }); return; }
  if (command === 'rename') { const { runRename } = await import('../src/rename.mjs'); await runRename(restArgs, config, { dryRun }); return; }
  if (command === 'migrate') { const { runMigrate } = await import('../src/migrate.mjs'); runMigrate(restArgs, config, { dryRun }); return; }
  if (command === 'fix-refs') { const { runFixRefs } = await import('../src/fix-refs.mjs'); runFixRefs(restArgs, config, { dryRun }); return; }
  if (command === 'refs') { const { runRefs } = await import('../src/code-refs.mjs'); runRefs(restArgs, config, { dryRun }); return; }
  if (command === 'fix-membership') { const { runFixMembership } = await import('../src/fix-membership.mjs'); await runFixMembership(restArgs, config, { dryRun }); return; }
  if (command === 'sync-status') { const { runSyncStatus } = await import('../src/sync-status.mjs'); await runSyncStatus(restArgs, config, { dryRun }); return; }
  if (command === 'self-check') {
    const { runDoctor } = await import('../src/doctor.mjs');
    runDoctor(['--project', ...restArgs], config, { dryRun });
    return;
  }
  if (command === 'doctor') {
    const filtered = restArgs.filter(a => a !== '--apply' && a !== '--yes');
    const { runDoctor } = await import('../src/doctor.mjs');
    // Awaited because --claims releases through `runSet`, which is async; the
    // other modes return undefined and are unaffected.
    await runDoctor(filtered, config, { dryRun: effectiveDryRun });
    return;
  }
  if (command === 'statuses') { const { runStatuses } = await import('../src/statuses.mjs'); await runStatuses(restArgs, config, { dryRun, type: typeArg }); return; }

  // All remaining commands need the index + render modules
  const { buildIndex } = await import('../src/index.mjs');
  const { renderCompactList, renderVerboseList, renderContext, renderBriefing, renderCheck, renderCoverage, buildCoverage, buildReferenceValidationCoverage } = await import('../src/render.mjs');
  const { runFocus, runQuery } = await import('../src/query.mjs');
  // `runlist check` is the one shared-buildIndex command that should auto-heal a
  // drifted index block (frontmatter edits by direct Edit/Write, `lint --fix`,
  // etc. leave the README out of sync; demanding the user run `runlist index`
  // each time was pure noise). Print/dry-run/read-only callers (`json`, `list`,
  // `query`, `index --print`, ...) stay opt-out so they never mutate disk.
  const checkHasPathScope = command === 'check' && restArgs.some(arg => !arg.startsWith('-'));
  const AUTO_HEAL_INDEX_COMMANDS = new Set(['check']);
  // Did-you-mean candidates cost a ranking per broken reference, so they are
  // computed only for output that carries issue messages.
  const PRINTS_ISSUE_MESSAGES = new Set(['check', 'json', 'agent-context']);
  const index = buildIndex(config, {
    autoHealIndex: AUTO_HEAL_INDEX_COMMANDS.has(command) && !checkHasPathScope && !dryRun,
    invokeHooks: !suppressSideEffects,
    bodyChecks: command === 'check',
    // agent-context prints at most a few messages, so it ranks only those.
    suggestions: command === 'agent-context' ? 'on-demand' : PRINTS_ISSUE_MESSAGES.has(command) || args.includes('--json'),
  });

  applyIndexFilters(index);

  if (verbose) {
    process.stderr.write(`Docs found: ${index.docs.length}\n`);
  }

  if (command === 'json') {
    process.stdout.write(`${JSON.stringify(index, null, 2)}\n`);
    return;
  }

  if (command === 'overview') {
    if (!config.configFound && !args.includes('--json')) {
      if (!index.docs.some(doc => doc.type || doc.status)) { process.stdout.write(START); return; }
      warn(NO_CONFIG);
    }
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(index, null, 2)}\n`);
    } else if (args.includes('--verbose')) {
      process.stdout.write(renderVerboseList(index, config));
    } else {
      process.stdout.write(renderCompactList(index, config));
    }
    return;
  }

  if (command === 'check') {
    const fix = args.includes('--fix');
    const errorsOnly = args.includes('--errors-only');
    const noCollapse = args.includes('--no-collapse');
    const verbose = args.includes('--verbose');
    // `--min-docs N` overrides the configured floor for this run (CI passes it
    // without editing config). Its value is not a path target.
    const minDocsFlagIdx = restArgs.indexOf('--min-docs');
    const minDocsRaw = minDocsFlagIdx === -1 ? null : restArgs[minDocsFlagIdx + 1];
    if (minDocsFlagIdx !== -1 && !/^\d+$/.test(minDocsRaw ?? '')) {
      die('`--min-docs` needs a positive integer, e.g. `runlist check --min-docs 500`.');
    }
    const minDocsOverride = minDocsRaw == null ? null : Number(minDocsRaw);
    const minDocsValueIdx = minDocsFlagIdx === -1 ? -1 : minDocsFlagIdx + 1;
    const checkTargets = restArgs.filter((arg, i) => !arg.startsWith('-') && i !== minDocsValueIdx);
    const { applyScanFloor, archivedBrokenRefCount } = await import('../src/validate.mjs');
    const scanFloorConfig = minDocsOverride == null ? config : { ...config, minDocs: minDocsOverride };
    const applyFloor = (idx) => applyScanFloor(idx, scanFloorConfig, { scoped: checkTargets.length > 0 });
    const skippedCheckHooks = config._execution?.suppressSideEffects
      ? ['validate', 'transformDoc', 'formatSnapshot', 'renderCheck']
          .filter(name => typeof config.hooks?.[name] === 'function')
      : [];
    const checkJson = (checkIndex) => {
      const builtInPassed = checkIndex.errors.length === 0;
      const complete = skippedCheckHooks.length === 0 && checkIndex.scanCoverage?.complete !== false && checkIndex.filingCoverage?.complete !== false;
      return {
        filingCoverage: scopeFilingCoverage(checkIndex.filingCoverage, checkIndex.docs),
        stageCoverage: checkIndex.docs.filter(doc => doc.type === 'plan').reduce((coverage, doc) => {
          const stage = readPlanStage(doc.ships);
          coverage[stage.invalid ? 'invalid' : stage.word === null ? 'unset' : 'set'] += 1;
          return coverage;
        }, { set: 0, unset: 0, invalid: 0 }),
        docsScanned: checkIndex.docs.length,
        documentsChecked: checkIndex.docs.map(doc => doc.path),
        scanCoverage: checkIndex.scanCoverage,
        errors: checkIndex.errors,
        warnings: errorsOnly ? [] : checkIndex.warnings,
        errorCount: checkIndex.errors.length,
        warningCount: checkIndex.warnings.length,
        archivedBrokenRefCount: archivedBrokenRefCount(checkIndex.docs),
        lineCitations: checkIndex.lineCitations ?? null,
        referenceValidation: buildReferenceValidationCoverage(checkIndex, config),
        passed: complete ? builtInPassed : null,
        ...(complete ? {} : {
          builtInPassed,
          validationPreview: { status: skippedCheckHooks.length ? 'built-in-only' : 'incomplete', skippedHooks: skippedCheckHooks },
        }),
      };
    };
    const writeCheckPreviewNote = () => {
      if (skippedCheckHooks.length > 0) {
        process.stdout.write(`[preview] Custom ${skippedCheckHooks.join(', ')} hook${skippedCheckHooks.length === 1 ? '' : 's'} skipped; results below cover built-in behavior only.\n`);
      }
    };

    // Line citations read git history, so they run here rather than in buildIndex.
    const readCitations = async (checkIndex) => {
      const { checkLineCitations, citationSummary } = await import('../src/line-citations.mjs');
      const fixCitations = args.includes('--fix-citations');
      const result = await checkLineCitations(checkIndex, config, { fix: fixCitations, dryRun, out: args.includes('--json') ? process.stderr : process.stdout });
      if (result && (verbose || fixCitations)) process.stderr.write(citationSummary(result.stats));
    };

    if (fix && checkTargets.length > 0) {
      die('`runlist check --fix` does not support path-scoped checks yet. Run `runlist check <path>` to validate a subset, or `runlist check --fix` to fix the whole docs tree.');
    }

    if (fix) {
      // Auto-fix: broken refs, mechanical membership back-references, lint,
      // hub status tokens, then rebuild the index.
      const { fixBrokenRefs } = await import('../src/fix-refs.mjs');
      const { fixMembershipBackrefs } = await import('../src/fix-membership.mjs');
      const { runLint } = await import('../src/lint.mjs');
      const { syncHubStatuses } = await import('../src/sync-status.mjs');
      fixBrokenRefs(config, { dryRun, quiet: false });
      fixMembershipBackrefs(config, { docs: buildIndex(config).docs, dryRun, quiet: false });
      runLint(['--fix'], config, { dryRun });
      // Rewrites drifted status TOKENS only. Adding markers is a content edit to
      // prose the user wrote, so it stays opt-in behind `sync-status --adopt`.
      syncHubStatuses(config, { docs: buildIndex(config).docs, dryRun, quiet: false });
      if (config.indexPath) {
        if (!dryRun) {
          const { writeRenderedIndex } = await import('../src/index-file.mjs');
          writeRenderedIndex(() => buildIndex(config, { fast: true }), config);
          process.stdout.write('Index regenerated.\n');
        } else {
          process.stdout.write('[dry-run] Would regenerate index.\n');
        }
      }
      // Show remaining issues
      const freshIndex = buildIndex(config, { bodyChecks: true });
      applyIndexFilters(freshIndex);
      applyPathScopeToIndex(freshIndex, config, checkTargets);
      applyFloor(freshIndex);
      await readCitations(freshIndex);
      if (args.includes('--json')) {
        process.stdout.write(JSON.stringify(checkJson(freshIndex), null, 2) + '\n');
      } else {
        writeCheckPreviewNote();
        process.stdout.write('\n' + renderCheck(freshIndex, config, { errorsOnly, noCollapse, verbose }));
      }
      if (freshIndex.errors.length > 0) {
        process.exitCode = 1;
        _exitFailureMessage = checkFailureSummary(freshIndex.errors);
        _exitFailureFamily = checkFailureFamily(freshIndex);
      }
      return;
    }

    applyPathScopeToIndex(index, config, checkTargets);
    applyFloor(index);
    await readCitations(index);

    if (args.includes('--json')) {
      process.stdout.write(JSON.stringify(checkJson(index), null, 2) + '\n');
      if (index.errors.length > 0) {
        process.exitCode = 1;
        _exitFailureMessage = checkFailureSummary(index.errors);
        _exitFailureFamily = checkFailureFamily(index);
      }
      return;
    }

    writeCheckPreviewNote();
    process.stdout.write(renderCheck(index, config, { errorsOnly, noCollapse, verbose }));
    if (index.errors.length > 0) {
      process.exitCode = 1;
      _exitFailureMessage = checkFailureSummary(index.errors);
      _exitFailureFamily = checkFailureFamily(index);
    }
    return;
  }

  if (command === 'coverage') {
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(buildCoverage(index, config), null, 2)}\n`);
    } else {
      process.stdout.write(renderCoverage(index, config));
    }
    return;
  }

  if (command === 'stats') {
    const { buildStats, renderStats, renderStatsJson } = await import('../src/stats.mjs');
    const stats = buildStats(index, config);
    if (args.includes('--json')) {
      process.stdout.write(renderStatsJson(stats));
    } else {
      process.stdout.write(renderStats(stats, config));
    }
    return;
  }

  if (command === 'index') {
    if (!config.indexPath) {
      if (config.mode === 'handoffs') die('There is no generated index: planning is off in this project. `runlist setup` turns planning on and adds one (your prompts stay where they are).');
      die('Index generation is not configured. Add an `index` section to your runlist.config.mjs.');
    }
    const print = args.includes('--print');
    const { renderIndexFile, writeRenderedIndex } = await import('../src/index-file.mjs');
    if (!print) {
      const { authorizeRepoGeneratedPath } = await import('../src/managed-path.mjs');
      authorizeRepoGeneratedPath(config.indexPath, config, { kind: 'Generated index destination' });
    }
    const rendered = renderIndexFile(index, config);
    if (print) {
      process.stdout.write(rendered);
    } else if (dryRun) {
      process.stdout.write(`[dry-run] Would update ${config.indexPath}\n`);
    } else {
      writeRenderedIndex(() => buildIndex(config, { fast: true }), config);
      process.stdout.write(`Updated ${config.indexPath}\n`);
    }
    return;
  }

  if (command === 'focus') { runFocus(index, restArgs, config); return; }
  if (command === 'query') { runQuery(index, restArgs, config, { type: typeArg, root: rootArg }); return; }
  // `runlist grep <term>` — ergonomic alias for `query --keyword <term> --body`.
  // Unlimited by default (grep semantics) unless the caller bounds it themselves.
  if (command === 'grep') {
    let term = null;
    const passthrough = [];
    for (let i = 0; i < restArgs.length; i++) {
      const arg = restArgs[i];
      if (QUERY_VALUE_FLAGS.has(arg)) { passthrough.push(arg, restArgs[i + 1]); i += 1; continue; }
      if (arg.startsWith('-') || term !== null) { passthrough.push(arg); continue; }
      term = arg;
    }
    if (!term) die('Usage: runlist grep <term> [query flags]\n\nSearches frontmatter fields AND document bodies; alias for `runlist query --keyword <term> --body --all`.');
    const defaults = ['--keyword', term, '--body'];
    if (!passthrough.includes('--limit') && !passthrough.includes('--all')) defaults.push('--all');
    runQuery(index, [...defaults, ...passthrough], config);
    return;
  }
  if (command === 'modules' || command === 'module') {
    // D3: default `--type plan` when the user didn't pass --type explicitly.
    // applyIndexFilters already narrowed by typeArg if it was set; if not, the
    // index still spans all types, and the dashboard would mix plans/docs/prompts
    // into the same module rows. Narrow here so the docs/prompts case stays a
    // deliberate `--type doc` opt-in (deferred per plan).
    const scoped = typeArg ? index : { ...index, docs: index.docs.filter(d => d.type === 'plan') };
    if (command === 'modules') {
      const { runModulesDashboard } = await import('../src/modules.mjs');
      runModulesDashboard(scoped, restArgs, config);
    } else {
      const { runModuleDetail } = await import('../src/modules.mjs');
      runModuleDetail(scoped, restArgs, config);
    }
    return;
  }
  if (command === 'surfaces') {
    const { runSurfaces } = await import('../src/surfaces.mjs');
    runSurfaces(restArgs, config);
    return;
  }

  if (command === 'agent-context') {
    const { buildAgentContext, parseAgentContextOptions } = await import('../src/agent-context.mjs');
    const skippedHooks = ['validate', 'transformDoc', 'formatSnapshot'].filter(name => typeof config.hooks?.[name] === 'function');
    process.stdout.write(JSON.stringify(buildAgentContext(index, config, {
      ...parseAgentContextOptions(restArgs),
      roots: rootArg ? [rootArg] : null,
      types: typeArg ? typeArg.split(',').map(value => value.trim()).filter(Boolean) : null,
      skippedHooks,
    }), null, 2) + '\n');
    return;
  }

  if (command === 'briefing') {
    if (args.includes('--json')) {
      const { statusMetadataFor } = await import('../src/status-metadata.mjs');
      const plans = index.docs.filter(d => d.type === 'plan');
      const docs = index.docs.filter(d => d.type === 'doc');
      const research = index.docs.filter(d => d.type === 'research');
      const stale = index.docs.filter(d => d.isStale && !statusMetadataFor(config, d.type, d.status)?.skipStale).length;
      // Coordination hubs are runlists, not actionable plans — split them out of
      // inSession/active into their own `runlists` array so the JSON mirrors the
      // rendered briefing. Empty on repos with no coordination hubs.
      const { buildCoordinationIndex } = await import('../src/hub-commands.mjs');
      const coordination = buildCoordinationIndex(index, config);
      const isHub = (d) => coordination.has(d.path);
      const closedStatuses = new Set([...config.lifecycle.archiveStatuses, ...config.lifecycle.terminalStatuses]);
      const isLiveHub = (d) => isHub(d) && !closedStatuses.has(d.status) && !isArchivedPath(d.path, config);
      process.stdout.write(JSON.stringify({
        plans: { total: plans.length, inSession: plans.filter(d => d.status === 'in-session' && !isHub(d)).map(d => ({ path: d.path, title: d.title, nextStep: d.nextStep })), active: plans.filter(d => d.status === 'active' && !isHub(d)).map(d => ({ path: d.path, title: d.title, nextStep: d.nextStep })), focus: plans.filter(d => statusMetadataFor(config, 'plan', d.status)?.context === 'expanded' && !isHub(d)).map(d => ({ path: d.path, title: d.title, status: d.status, nextStep: d.nextStep })), runlists: plans.filter(isLiveHub).map(d => ({ path: d.path, title: d.title, status: d.status, childCount: coordination.get(d.path)?.childCount ?? 0 })) },
        docs: { total: docs.length, active: docs.filter(d => !config.lifecycle.terminalStatuses.has(d.status)).length },
        research: { total: research.length, active: research.filter(d => d.status === 'active').length },
        stale, errorCount: index.errors.length, warningCount: index.warnings.length,
      }, null, 2) + '\n');
    } else {
      process.stdout.write(renderBriefing(index, config));
      if (config.mode === 'handoffs') await writePlanningOffLine(config);
    }
    return;
  }

  if (command === 'context') {
    const summarize = args.includes('--summarize');
    const compact = args.includes('--compact');
    const modelIdx = args.indexOf('--model');
    const model = modelIdx !== -1 && args[modelIdx + 1] ? args[modelIdx + 1] : undefined;

    if (args.includes('--json')) {
      if (compact) {
        const { buildAgentContext, parseAgentContextOptions } = await import('../src/agent-context.mjs');
        const skippedHooks = ['validate', 'transformDoc', 'formatSnapshot'].filter(name => typeof config.hooks?.[name] === 'function');
        process.stdout.write(JSON.stringify(buildAgentContext(index, config, {
          ...parseAgentContextOptions(restArgs),
          roots: rootArg ? [rootArg] : null,
          types: typeArg ? typeArg.split(',').map(value => value.trim()).filter(Boolean) : null,
          skippedHooks,
        }), null, 2) + '\n');
        return;
      }
      const byStatus = {};
      for (const doc of index.docs) {
        const s = doc.status ?? 'unknown';
        if (!byStatus[s]) byStatus[s] = [];
        byStatus[s].push(doc);
      }
      const byType = {};
      for (const doc of index.docs) {
        if (doc.type) {
          if (!byType[doc.type]) byType[doc.type] = [];
          byType[doc.type].push(doc);
        }
      }
      if (summarize && !config._execution?.suppressSideEffects) {
        const { summarizeDocBody } = await import('../src/ai.mjs');
        const { extractFrontmatter } = await import('../src/frontmatter.mjs');
        const { readFileSync } = await import('node:fs');
        const limit = 5;
        for (let i = 0; i < index.docs.length && i < limit; i++) {
          try {
            const absPath = path.resolve(config.repoRoot, index.docs[i].path);
            const raw = readFileSync(absPath, 'utf8');
            const { body } = extractFrontmatter(raw);
            if (body?.trim()) {
              const meta = { title: index.docs[i].title, status: index.docs[i].status, path: index.docs[i].path };
              index.docs[i].aiSummary = config.hooks.summarizeDoc
                ? config.hooks.summarizeDoc(body, meta)
                : summarizeDocBody(body, meta, { model });
            }
          } catch { /* skip */ }
        }
      }
      const { statusMetadataFor } = await import('../src/status-metadata.mjs');
      const stale = index.docs.filter(d => d.isStale && !statusMetadataFor(config, d.type, d.status)?.skipStale);
      process.stdout.write(JSON.stringify({
        generatedAt: new Date().toISOString(),
        ...(summarize && config._execution?.suppressSideEffects
          ? { summaryPreview: { status: 'skipped-preview', reason: 'side-effect-free preview' } }
          : {}),
        docsByType: Object.keys(byType).length > 0 ? byType : undefined,
        docsByStatus: byStatus,
        countsByStatus: index.countsByStatus,
        stale: stale.map(d => ({ path: d.path, title: d.title, daysSinceUpdate: d.daysSinceUpdate })),
        errorCount: index.errors.length,
        warningCount: index.warnings.length,
      }, null, 2) + '\n');
      return;
    }
    process.stdout.write(renderContext(index, config, { summarize, model }));
    if (config.mode === 'handoffs') await writePlanningOffLine(config);
    return;
  }

  if (command === 'graph') {
    const { buildGraph, renderGraphText, renderGraphDot, renderGraphJson } = await import('../src/graph.mjs');
    const statusFilter = (() => { const i = args.indexOf('--status'); return i !== -1 && args[i + 1] ? args[i + 1] : null; })();
    const moduleFilter = (() => { const i = args.indexOf('--module'); return i !== -1 && args[i + 1] ? args[i + 1] : null; })();
    const surfaceFilter = (() => { const i = args.indexOf('--surface'); return i !== -1 && args[i + 1] ? args[i + 1] : null; })();
    const graph = buildGraph(index, config, {
      statuses: statusFilter?.split(',') ?? null,
      module: moduleFilter,
      surface: surfaceFilter,
    });
    if (args.includes('--dot')) {
      process.stdout.write(renderGraphDot(graph, config));
    } else if (args.includes('--json')) {
      process.stdout.write(renderGraphJson(graph));
    } else {
      process.stdout.write(renderGraphText(graph, config));
    }
    return;
  }

  requireCommandPolicy(command, null);
}

// F17a: opt-in JSONL journal of every CLI invocation. The dispatch tail
// records argv / exit / elapsed-ms / err once main() either returns or
// throws — config is captured into the module-level _resolvedConfig the
// moment it's loaded, so even early dispatcher errors (after config) get
// journaled.
let _resolvedConfig = null;
let _resolvedCommand = null;
let _suppressObservability = false;
let _exitFailureMessage = null;
let _exitFailureFamily = null;
let _helpTopic = null;
const _startMs = Date.now();
const _invocationArgs = process.argv.slice(2);

function checkFailureSummary(errors) {
  const first = errors[0];
  return `${errors.length} check error(s); first: ${first.path ? `${first.path}: ` : ''}${first.message}`;
}

function checkFailureFamily(index) {
  return index.scanCoverage?.complete === false || index.errors.some(e => e.meta?.kind === 'scan-floor') ? 'command-error' : 'validation';
}

function _journalExit(err) {
  if (_suppressObservability || _resolvedCommand === 'hud' || _invocationArgs.includes('--dry-run') || _invocationArgs.includes('-n')) return;
  const code = Number(process.exitCode ?? 0);
  const failure = err ?? (code !== 0 ? { name: 'ExitStatus', message: _exitFailureMessage ?? `exited with status ${code}`, family: _exitFailureFamily } : null);
  try {
    recordCliInvocation({
      config: _resolvedConfig,
      startMs: _startMs,
      args: _invocationArgs,
      err: failure,
      version: pkg.version,
      helpTopic: _helpTopic,
    });
  } catch { /* never break exit on journal failure */ }
  // A command that reports its own failure through the exit code (check with
  // errors, a failed update step) is a failure too.
  if (failure) {
    try {
      recordGlobalError({
        config: _resolvedConfig,
        startMs: _startMs,
        args: _invocationArgs,
        err: failure,
        version: pkg.version,
      });
    } catch { /* never break exit on error-log failure */ }
  }
}

// A reader that stops early (`runlist plans | head`) closes the pipe; the rest
// of the output has nowhere to go, which is not a failure.
process.stdout.on('error', err => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main()
  .then(() => { _journalExit(null); })
  .catch(err => {
    let out = err.message;
    // F17c: append a repeat-failure tip when the journal shows this same shape
    // has already failed in this session within the lookup window. Lookup is
    // a no-op when the journal is disabled or RUNLIST_NO_HINTS=1.
    try {
      const hint = findRepeatFailureHint(sanitizeTelemetryArgv(_invocationArgs), _resolvedConfig);
      if (hint) out = `${out}\n\nTip: ${hint}`;
    } catch { /* hint must never break error reporting */ }
    process.stderr.write(`${out}\n`);
    process.exitCode = 1;
    _journalExit(err);
  });
