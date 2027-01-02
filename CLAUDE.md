# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

runlist (formerly dotmd) is a CLI for managing markdown documents with YAML frontmatter. It indexes, queries, validates, graphs, exports, and lifecycle-manages collections of `.md` files (plans, ADRs, RFCs, design docs). Built as ESM using Node.js builtins with zero runtime dependencies. It publishes as `runlist` on npm, from the `reowens/runlist` repo, with the Claude Code plugin `runlist@runlist`; the executables are `runlist`, `rl` and the legacy `dotmd` alias.

**Claude Code plugin.** runlist also ships as a Claude Code plugin under `plugins/runlist/` (marketplace manifest at `.claude-plugin/marketplace.json`). The plugin bundles the hooks (`SessionStart`/`SubagentStart` priming via `runlist hud`, a `UserPromptSubmit` baton hint via `runlist hud --prompt-submit`, a `PreToolUse` guard via `runlist guard`) and the canonical agent-facing workflow in `plugins/runlist/skills/runlist/SKILL.md`. That SKILL.md is the source of truth for how *other* repos' sessions learn the workflow — keep it in sync with the "Working with plans" guidance below. The plugin carries its own copy of the npm package in `plugins/runlist/cli/`, started by `plugins/runlist/scripts/runlist` (`runlist.cmd` in PowerShell); session start puts that folder on the PATH of Claude's commands through `CLAUDE_ENV_FILE`, because Anthropic's directory refuses a plugin with a top-level `bin/`, so installing the plugin is enough where Node.js 22 is. The version commit generates it (`scripts/bundle-plugin-cli.mjs`): never edit it, and expect it to differ from `src/` between releases. A `runlist` on PATH comes first in hooks and commands; updates and the release's copy check skip a plugin's own folders (`isPluginBin` in `src/util.mjs`). The irreducible verb contract lives in a marked `runlist:canonical-workflow` block duplicated in both surfaces (the checker still reads the legacy `dotmd:canonical-workflow` spelling); `runlist check` fails (via `src/skill-drift.mjs`) the moment the two copies drift, so that lockstep is mechanical, not manual. The user-typed slash commands (`/runlist:plans`, `/runlist:docs`, `/runlist:prompts`, `/runlist:baton`, `/runlist:pickup`) ship from `plugins/runlist/commands/`. The legacy per-repo `.claude/commands` scaffolding has been **retired** (see `docs/plans/package-dotmd-as-plugin.md`, Phase 4): `src/claude-commands.mjs` no longer generates anything — it only *removes* stale generated command files (gated on a `runlist-generated:` or legacy `dotmd-generated:` banner, so hand-authored ones survive). Explicit `runlist doctor` maintenance removes them; `init` preserves existing command files; passive `runlist hud` does not mutate repository state.

**Other agent hosts.** `runlist install [claude|codex|opencode]` owns first-install for every host; `runlist update` refreshes installed integrations; `runlist doctor --session` reports what session identity runlist resolved and from which variable. Codex exports `CODEX_THREAD_ID` (and its twin `CODEX_SESSION_ID`) to every tool shell, verified by running `env` inside a real `codex exec` session, so `SESSION_ID_SOURCES` reads it as session-scoped. The Codex plugin is packaged in npm under `plugins/runlist-codex/` and installed through the personal marketplace; its skill adds the workflow, and `runlist install codex` adds the orientation and guard hooks to the user's Codex `hooks.json` while Codex keeps session identity. They are not plugin hooks because Codex ties a plugin hook's trust to the plugin's whole contents, so every release turned them off; a user hook's trust covers only its definition, so changing a command or matcher in `HOOKS` (`src/codex-integration.mjs`) makes every user review it again, and a changed timeout reaches only new installs. Codex names a user hook by event and position, and a moved hook reads `modified` and stops running, so ours are appended and updated in place and nothing else moves; only `runlist install codex --remove` can shift a later hook, and it says so. OpenCode has no plugin registry, so its integration is one generated file (`assets/opencode/plugin.js` → the OpenCode global config dir, auto-discovered via its `{plugin,plugins}/*.{ts,js}` glob), written by `src/host-integration.mjs`. It exists because OpenCode exports **no session id** to a tool shell — without it runlist falls back to `OPENCODE_PID`, which names the OpenCode *process*, so sessions sharing it can release each other's plans — and because OpenCode's Claude Code compatibility covers skills and the system prompt but **not hooks**, so nothing else runs `runlist hud`. Two rules hold across host surfaces: only explicit host actions write outside the repo (`install`, `update`, or named `doctor --hosts --repair <host> --apply` targets; ordinary doctor reports remain read-only), and generated OpenCode or Codex content without its marker is never overwritten or removed.

**Never add a host's environment variable to `SESSION_ID_SOURCES` without verifying the host sets it.** The OpenCode entries were plausible-looking guesses (`OPENCODE_SESSION_ID`, `OPENCODE_SESSION`) that nothing sets, so every OpenCode session failed closed on `runlist use` — and the test could not catch it, because "runlist honors `OPENCODE_SESSION_ID` when set" stays true whether or not anything sets it. Verify against the host itself (its binary, its docs, or `env` inside a real session) and record the evidence in the source comment, then encode the *scope* (`session` / `process` / `terminal`) honestly: a process- or terminal-scoped id is shared by sibling sessions, and calling it per-session is what turns a coarse fallback into a silent ownership bug.

**Handoffs-only mode.** Handoffs need no setup. In a Git repository with no
config, the first saved prompt (`runlist baton <slug>`, `runlist new prompt`)
writes a handoffs-only `runlist.config.mjs` at the Git toplevel
(`src/handoffs-mode.mjs`): `mode: 'handoffs'` plus `root: 'docs/prompts'`, the
prompt folder itself, created with `docs/` when missing, plus
`maxPrompts: 1` unless a handoff was already waiting. The first save tells
the user to commit the config for the team; prompt commits follow
`promptTracking`. Local `.runlist/` state creates its own `.gitignore`
containing `*`, preserving an existing file and the user’s root ignore rules. The scan never reaches
the project's docs, so `check` stays quiet and there is no index. New and
baton-only projects keep prompts in `docs/prompts/` at the Git toplevel:
before any config, in handoffs mode, and in a project a fresh `runlist init`
starts (`PROMPT_DIR` in `src/naming.mjs`). A fresh `runlist setup --docs-root
<x>` puts them in `<x>/prompts/`, spelled out in the config it writes
(`SETUP_PROMPT_ROUTING`), so a root named like `review-prompts` or
`notes/prompts` is not read as the prompt folder itself. Configured planning
projects keep the prompt folder they chose (`root: '.'` keeps `prompts/`), and
`init` on an existing planning config behaves as it always did. Apart from a configured
project that chose it, nothing creates, writes to or archives into a root
`prompts/`, by its path or through a symlinked folder (`inLegacyPromptFolder`
in `src/managed-path.mjs`, checked by `authorizeManagedDestination`, export
outputs, setup's `--docs-root`, a fresh `init`'s folders and the first save).
Prompts an older runlist saved there, at any depth, are carried into the new
prompt folder with their folders by the first save, by setup, by a fresh
`init`, and before any document-changing command in a repo with no config
(`carryBeforeChange`, called from the dispatcher), with setup's transactional
carry (`src/setup-carry.mjs`). `config.planning` is false there: plan views print the
planning-off line, plan verbs refuse, and hook wording drops plan talk.
`runlist setup` upgrades the config in place (rewrites `mode`, widens `root` to
`docs`, adds the index) and keeps prompts put. Planning is blocked only in
handoffs mode: a repository with no config still starts planning as it always
did (`init`, `setup`, `new plan`, …). Plans and other runlist documents saved
before any config do not stop the first save from writing the config; they
stay where they are, and the planning-off line counts the ones setup brings in
(`documentsWaitingForSetup` in `src/setup-waiting.mjs`, setup's own carry
planner, never on a hook path). Setup's upgrade carries them (`plans/`, the
root `prompts/`) under the pre-config roots (`preConfigView`) before it
rewrites the config. Plan-mode baton (a plan handed off before setup) keeps
the old pre-setup behaviour (no config written).

**How many prompts wait.** `maxPrompts` (a number, or null for no limit) applies with
planning on or off, and turning planning on or off keeps it. `src/prompt-limit.mjs`
runs after the save, so a save is never refused for the limit. With 1 it archives the
one before: at most one for each save, never one that another open session saved
(`.runlist/prompt-savers/`). With a higher number it archives nothing: the waiting
prompts are separate work, so it says how many wait, names the oldest and gives the
command, and the user decides. `config set maxPrompts` below what is waiting lists what would go and
needs `--archive`. The earlier `handoffs: 'single'` is read as 1 in handoffs mode.

**One saved handoff.** With `maxPrompts: 1` in handoffs mode (`src/single-handoff.mjs`)
a save archives the waiting handoff and creates the new one
under one fixed lock, so two sessions saving at once leave one. No key means
no limit, so existing projects are unchanged. `subagent-*`, `parent_prompt` and
held prompts never count. Nothing in runlist chooses between several waiting
handoffs there: saves and no-name `use` refuse and `doctor` reports them, because which to keep is the user's
choice. `runlist setup --handoffs` (`src/setup-handoffs.mjs`) uses the first
save's planner and publisher, so there is one config writer; it is the only way
in for a folder without Git, where a person confirms the folder. Turning it off rewrites only a config
runlist generated: a new shape in `init`'s or setup's output has to be added to
`GENERATED` there.

**Handoffs across worktrees.** In handoffs mode every linked worktree is the same
project as its main checkout (`src/worktree-handoffs.mjs`; `src/main-checkout.mjs`
finds it from Git's files, no process). The dispatcher passes the resolved config
through `shareHandoffs`, which roots it at the main checkout, so prompts, locks and
`.runlist/` are shared, and sets `config.checkout`. Setup, init, an explicit
`--config`, and a planning or `tracked` config on either side stay per checkout. A
prompt saved in a worktree carries `worktree:` (an id in the folder Git keeps for
that worktree, so a new worktree at an old path is another one) and `branch:`; no
`worktree:` means the main checkout. Anything that counts, replaces or picks a
waiting handoff compares origins with `savedHere`. In the main checkout a newer handoff
from a worktree makes the user choose (`newerElsewhere`); a worktree always takes its
own. A save that cannot write the main
checkout refuses: never fall back to the worktree, which is where handoffs get
deleted. The one exception is a first save, with no config anywhere, where a checkout
has plans: it sets up its own worktree (`firstSaveWorktree`), because a handoffs-only
config in the main checkout turns planning off for everyone. Which arguments of a
command name files is `FILE_ARGS` in `src/commands.mjs`; a name or
relative path that fits both a file in this worktree and another shared handoff is
refused with both full paths (`assertOneMeaning`), never guessed. Hooks read `cwd` from their input, because Desktop runs them in the main
checkout.

The rules that keep it safe, and where each one lives:
- **The prompt folder is often the user's.** In handoffs mode runlist manages
  only `type: prompt` files there, and only there (a typed prompt elsewhere is
  not one of the handoffs). The filter (`src/handoffs-scope.mjs`) sits
  in `collectDocFiles`, `resolveDocArg` and `authorizeManagedSource`, so every
  scanning verb, file argument and mutation inherits it; don't patch commands
  one by one.
- **Git decides where the config goes.** The `.git` walk is only a hint; the
  writing path asks `git rev-parse` and refuses unless its worktree top and git
  dir match the nearest `.git` entry. Hooks keep to stat calls.
- **Finish, plan, check, carry, then publish.** `planHandoffsConfig` first
  finishes moves an earlier command left unfinished, under the unconfigured
  roots that authorized them (a config written over one strands it; a dry-run
  says so and stops there), then decides without writing; the caller runs every refusing check against
  `docs/prompts/` as the carry will leave it (`existsAfterCarry`,
  `carriedOnto`); only then does the carry run and `publishHandoffsConfig`
  write. A config every command imports must never
  hold reservation data, so it passes `requireAtomicPublish` to
  `createFileExclusive` and refuses on filesystems without hard links.
- **Generated JavaScript is checked before it replaces the config.** Setup's
  upgrade writes values with `jsLiteral`, uses replacement callbacks (a `$&` in
  a folder name is text), and `checkUpgradedConfig` parses the result and
  reads the values back.

## Document Types

**Project onboarding.** Before a project has a config, use the plugin's
`runlist-setup` skill and `runlist setup`. It previews noninteractively unless
`--yes` is supplied; `--dry-run` always previews. Select any host installation,
ignore rules or existing-document adoption explicitly. The setup skill routes
shell-less and remote assistants without claiming local Desktop setup.

Every document has a `type:` field in its frontmatter. Types determine which statuses are valid and how the document appears in briefings.

| type | purpose | statuses |
|------|---------|----------|
| `plan` | Execution plans that Claude sessions work on | `in-session`, `active`, `planned`, `blocked`, `partial`, `paused`, `awaiting`, `queued-after`, `archived` |
| `doc` | Reference material, design docs, specs, ADRs, RFCs, investigations | `draft`, `active`, `review`, `reference`, `deprecated`, `archived` |
| `prompt` | Saved prompts that seed future sessions (body required) | `pending`, `held`, `shelved`, `claimed`, `archived` |

### Plan statuses explained

Each stop-status maps to a distinct **unstuck-action** — that's the test for whether the status earns its keep.

- **`in-session`** — An agent session is actively working on this plan right now. `runlist use` writes the status plus a local ownership record; another session cannot resume/release it without an explicit `--force` recovery. The status travels through git but the record stays on the machine that made it, so `runlist plans` labels each in-session plan `yours`, `other`, `gone` or `no claim`, where `no claim` means none on this machine, never that the plan is free. `doctor --claims` lists those plans, and taking one over warns.
- **`active`** — Ready for a Claude session to pick up and work on.
- **`planned`** — Queued for future work, not yet ready to execute.
- **`blocked`** — *Unstuck-action: monitor.* External arrival on its own schedule (hardware, vendor delivery, third-party rollout). You can't speed it up.
- **`partial`** — *Unstuck-action: spawn successors.* Shipped most of the plan; tail work deferred. The plan body should reference the successor plan(s) tracking the tail. Visible but quiet (no nagging stale warnings).
- **`paused`** — *Unstuck-action: re-evaluate.* Started but stopped mid-work; needs near-term review. NOT quiet — short (3-day) stale threshold so resume-decisions don't decay.
- **`awaiting`** — *Unstuck-action: ask.* Needs a human decision or input. NOT quiet — pings get forgotten, so this status generates stale pressure to chase the answer.
- **`queued-after`** — *Unstuck-action: check predecessor.* Sequenced behind another plan; can start once that one ships. Quiet.
- **`archived`** — No longer relevant, moved to archive directory.

To finish work, record what shipped or why the plan closed under `## Closeout`, then run `runlist archive <plan-file>`. The legacy `done` status was dropped from defaults — `archived` is the closure state.

### Working with plans (for Claude instances)

**Workflow contract.** The bullets between the markers below are kept byte-identical across this `CLAUDE.md` and the plugin `SKILL.md`; `runlist check` guards the lockstep (`src/skill-drift.mjs`). Edit them in one surface and you must mirror them in the other — only the marked block is compared, so this framing line can differ per file.

<!-- runlist:canonical-workflow:start -->
- **Orient:** `runlist plans` — compact plan dashboard; use `runlist agent-context` when an agent needs structured state across the repo.
- **Read a plan or long doc:** `runlist show <file>` prints its card, outline and open boxes with line numbers, and names the active phase; then `runlist show <file> --section "<heading>"`, one section at a time. Never read a plan whole.
- **Create from a draft:** `runlist new plan <slug> @<draft-file>` or `runlist new doc <slug> @<draft-file>`. Draft headings become the body; opening frontmatter supplies scaffold fields while the command fixes `type`.
- **Start a plan:** `runlist use <plan-file>` — marks it `in-session` and prints the plan card.
- **Single status verb:** `runlist set <status> [<file>]` writes the status, validates it against the doc's type, runs lifecycle hooks, fixes refs, and syncs the index. **Never hand-edit a `status:` line.** Add `--note "why"` to record the reason in `## Version History` in the same call. `--next-step "…"` and `--current-state "…"` write those fields, with or without a status (`runlist set <file> --next-step "…"`).
- **Close to match reality:** `archived` (shipped, `## Closeout` filled, no deploy owed) · `partial` (tail deferred — link the successor) · `active` (more work later) · `awaiting` (needs a human decision) · `blocked` (external arrival you can't speed up). Parking a plan with a known next step? Leave a baton in the same breath — never narrate the next pickup into chat.
- **Hand off / save a resume prompt:** `runlist baton [<plan-or-slug>] @<draft-file>` — write the resume to a file first; saves the prompt and releases the in-session plan (a slug with no plan just saves `resume-<slug>`). Never paste a "here's how to resume" block into chat.
- **Child handoff:** for unfinished work, `runlist baton --subagent <task-slug> @<draft-file> --parent resume-<parent>`. Under a parent-owned plan, use a distinct task slug that does not resolve to a plan; preserve the parent's claim. Return completed results to the parent.
- **Put a question to the person:** `runlist new decision <plan> --question "…" @<record-file>` adds `<CODE>-Q<n>` to the plan's `## Questions` with the record (situation, what exists today, what each answer leaves in place); `--answers "…"` is added to its end. `runlist questions` lists the open ones, and existing decision records are read by `runlist decisions`.
- **Saved prompts:** consume with `runlist use` (no arg = oldest pending), survey names with `runlist prompts`, and peek selected bodies with `runlist prompts show a b c`. Use `show --all` only with `--limit N`. Never read them with file tools. Inspect `runlist config get promptTracking`: `untracked` recommends leaving pending prompts out of commits, `tracked` allows commits, `local` denies them. Untracked is not ignored; `git add -A` can include them.
- **Cross-reference before touching a plan:** `runlist xref <plan-file>` shows what names it, its decisions and any linked record that disagrees, and the code it cites (renamed, removed, or changed since its last commit); `runlist xref --check` lists moved-code and disagreeing-decision findings across the repo.
<!-- runlist:canonical-workflow:end -->

`runlist set <status> [<file>]` is the single status verb. It handles starting, transitioning, and closing a plan based on the target status.

1. Get oriented: `runlist plans` for a compact view; use `runlist agent-context` when structured state is needed.
2. Start work on a plan: `runlist use <plan-file>` (marks in-session + prints the plan card). To set the status without printing, `runlist set in-session <plan-file>`.
3. When done — pick the closure status that matches reality:
   - Fully shipped → complete `## Closeout`, then `runlist set archived <plan-file>` (also: `runlist archive <plan-file>`)
   - Shipped + tail deferred → `runlist set partial <plan-file>` (reference the successor plan in the body)
   - Need more work later → `runlist set active <plan-file>`
   - Stuck on a human decision → `runlist set awaiting <plan-file>`
   `set <status> <file>` writes frontmatter and atomically releases local ownership when leaving `in-session`.
   Add `--note "why"` to any `set`/`archive` to append the reason to `## Version History` in the same call (creates the section if missing) — prefer it over a separate body edit. `set partial` without a note or successor link prints a reminder.
4. To see plans: `runlist plans` (live), `runlist plans --status active`, `runlist plans --status in-session`

### Resume prompts (saved for future sessions)

When the user asks for a resume prompt — or when context is getting tight and you're about to stop mid-work — DO NOT print the resume text into chat for them to copy-paste. If a plan is in-session, start a draft, fill it in, and run the save command it prints:

```bash
runlist baton --start              # writes the draft; changes nothing in the project
runlist baton @<draft-file>        # saves resume-<plan-slug>, flips the plan
                                  # in-session → active, prints the exact git commit
```

`--start` (`startHandoff` in `src/baton.mjs`, `src/handoff-draft.mjs`) fills the `handoff:resume` template with the plan and its next step, puts a waiting handoff's text at the end, and records what the template asked for beside the draft, in its own folder under `.runlist/drafts/` (the temporary folder before setup, and from a worktree that shares the main checkout's state). Saving that file strips the template's hints and refuses while a part is blank or the older text is still there. Any other file is saved as it is.

`--status paused|awaiting|partial|blocked` overrides the release status; `--note "why"` records the reason. Baton resolves *your* plan from its local ownership record (or takes it explicitly: `runlist baton <plan-file> @<draft-file>`); journal entries and global in-session counts never grant ownership. Prompt creation, status/history, and ownership release commit together, prompt first. When the released plan was in-session and has a `next_step`, baton reports the handoff not done until the plan is brought up to date: update the plan body first, then `runlist baton --done [<plan>] --next-step "…" [--current-state "…"]` writes those fields and confirms the handoff once `next_step` differs from what it read when the prompt was saved (a local record under `.runlist/handoffs/`, so a stop between the two steps loses nothing). A `--next-step` equal to the saved value is refused, and `--current-state` alone never counts as done. Plain `runlist baton --done` still confirms a `next_step` that was changed some other way. The fields are written only to the plan at the path the handoff was saved for; when that plan has moved, update it where it is now and run plain `runlist baton --done <new-path>`, or clear the handoff with `runlist baton --done <old-path>`. A repo that defines baton in `templates.prompt.baton` has that text printed by the `UserPromptSubmit` hint in place of the tool's own steps.

If a handoff is already pending, inspect it with `runlist prompts show <slug>`. Keep it if current; for stale text, call baton with the new draft and `--replace`. It archives the old text and refreshes one pending prompt atomically. The refreshed prompt keeps its `created` date and moves `updated`; ages, order and plan changes count from the last save (`promptSavedAt` in `src/status-metadata.mjs`). Do not consume the prompt merely to replace it.

No plan involved? Same verb, slug mode — saves `resume-<slug>` and touches nothing else:

```bash
runlist baton <slug> @<draft-file>
```

Either way the prompt lands under `docs/prompts/<name>.md` with `status: pending`. Baton saves nothing when a handoff for the same work is already pending (`resume-<name>.md`, or any pending prompt about the same plan): it names the waiting prompt and offers `--replace`, or `--separate` for other work on that plan. A slug-mode prompt carries no `plan:` field, since consuming one claims that plan; it says its plan in a `Plan:` or "Owning plan:" line instead, which `handoffPlan` reads. A plan path mentioned in passing is never taken as the plan. A baton with no resume text is refused the same way — the session writes the resume. The next session runs `runlist hud` (the SessionStart hook), sees the pending prompt, and consumes it with `runlist use <file>` (or `runlist use` with no arg for the oldest). Consumption commits the archive/claim before writing the body to stdout, so output is at-most-once and the prompt cannot be double-consumed. If stdout fails, recover with `runlist prompts show <archived-path>`. Only an agent session consumes (`agentSessionSource` in `src/util.mjs`: any `SESSION_ID_SOURCES` entry except the terminal one). In a plain terminal every consume verb (`use`, `next`, `prompts use|resume|next`) prints the body and a closing line naming `runlist prompts use <path>`, and archives and claims nothing, so `claude "$(runlist use)"` starts a session that consumes the prompt itself, and a session that never starts takes nothing. `test/setup-env.mjs` runs the suite as a session wherever it starts; the terminal tests clear every session variable themselves.

**Consume = claim (the handoff loop closes itself).** When `runlist baton` releases a plan, it stamps the resume prompt with a `plan:` link back to that plan. Consuming such a prompt with `runlist use` doesn't just print the body — it also **claims the linked plan for this session** (flips it to `in-session` and records the ownership), printing `→ Claimed docs/plans/<x>.md`. So the picked-up work is already `in-session` and, crucially, *this* session's later `runlist baton` (no arg) hands off that plan automatically — you don't re-run `runlist use <plan>` first. Only a startable plan is claimed: an already-in-session plan (someone's on it) or an archived/renamed target (stale link) is left untouched. Reading prompts without starting their plans (a cleanup or triage pass)? `runlist use --no-claim` (also `prompts use`/`prompts next`) consumes the prompt and leaves the plan alone.

Use this whenever you'd otherwise print a multi-line "here's how to resume" block.

### Hubs and ordered plans

A **hub** organizes related plans and supporting docs. Older docs and filenames call these organizing documents **runlists**; this is the same document concept, not another level beneath a hub. **Runlist** is also the product name. A hub can be a prose-first coordination map, an ordered collection of plans, or a roadmap collecting other hubs. These are optional shapes, not a required chain of containers. The commands are `runlist hub` and `runlist hubs`; the older `runlist lists` and `runlist list` still do the same, and the `runlist:` field and output labels remain.

When several plans need to ship in a known order (e.g. an "auth revamp" sprint with extract → rewrite → cleanup phases), declare a `runlist:` array on the hub itself (`hub:` is the newer name, written by `--hub a,b,c`; `runlist doctor --migrate-hubs` converts). The array holds its ordered child plans; no separate runlist document is needed inside the hub:

```yaml
---
type: plan
status: active
title: Auth Revamp
runlist:
  - auth-revamp-01-extract.md
  - auth-revamp-02-rewrite.md
  - auth-revamp-03-cleanup.md
---
```

Scaffold the whole sprint in one command instead of hand-writing the hub + children:

```bash
runlist new plan auth-revamp --runlist extract,rewrite,cleanup
# → hub with the runlist: array above + an `## Order of operations` list,
#   plus auth-revamp-0{1,2,3}-*.md child stubs (status planned, parent_plan back-ref)
runlist new plan platform --coordination   # coordination hub: execution_mode + `## Ranked queue` skeleton
```

Then:

- `runlist hub show <hub>` — show the children + their statuses in order. The first **pickup-able** child (`active` / `planned` / `in-session`) is marked `→` (the next pickup target). Archived children are done; **parked** children (`blocked` / `partial` / `paused` / `awaiting` / `queued-after`) are skipped — the `→` advances past them, since each needs its own unstuck action before work resumes. Skipping ≠ done: a parked child never counts toward the `done/total` progress (that tracks archived only).
- `runlist hub next <hub>` — pick up the first pickup-able child, advancing past archived and parked children alike. If *every* remaining child is parked, the command stops with a runlist-aware error that lists them with their statuses + the unstick verbs (`runlist set active <child>`), so you resolve a blocker before continuing.
- In `runlist plans`, a hub is tagged `[RUNLIST]` rather than `[ACTIVE]` and its children fold underneath it (with `done/total` progress and the next-pickup `→` on the hub row), so a sprint reads as one runlist instead of N loose plans. A child whose hub is filtered out of the current view still renders standalone.

**Mutate the runlist through the CLI — never hand-edit the `runlist:` YAML.** Three verbs keep the frontmatter array, each child's `parent_plan:` back-ref, and any body `## Order of operations` link list (incl. per-item ⬜/✅ markers) in sync:

- `runlist hub add <hub> <child...>` — append children. A bare slug (`cleanup`) scaffolds a `planned` stub `<hub>-NN-<slug>.md` next to the hub (mirrors `new plan --runlist`); a path/slug of an existing plan wires it in by a hub-relative ref and sets its `parent_plan:`. A plain plan with no `runlist:` becomes a hub. (Coordination/body-order hubs aren't handled by `add` — keep their `## Ranked queue` order by hand.)
- `runlist hub remove <hub> <child...>` — drop children (match by full path or short slug). `--clear-parent` also blanks each removed child's back-ref.
- `runlist hub reorder <hub> <child> --before|--after <other>` — move one child; or `runlist hub reorder <hub> <c1> <c2> <c3...>` to set a full new order (a permutation of the children).

All three take `--dry-run` / `--json`.

A plan has at most one `parent_plan:`. Use `related_plans:` for other links. `runlist children` follows only the parent field. A hub can rank a plan owned elsewhere with a `>`-prefixed entry. Each child owned by the hub should set `parent_plan:` pointing back at it — `runlist doctor` warns when it doesn't (the mutation verbs set it for you). Order is authoritative from `runlist:`; `parent_plan` keeps the existing reverse-link semantics (pickup-card Related:, graph).

#### Coordination hubs (prose-first area maps)

Use `execution_mode: coordination` for a prose-first area hub that links plans and explains their scope, dependencies and priorities. Existing `*-runlist` filenames remain a fallback signal. A coordination hub can also order its plans through linked body rows; ordering is not exclusive to the `runlist:` array shape.

Coordination hubs are held out of actionable-plan counts and aging statistics in `runlist plans`, `briefing` and `health`. Their existing `Runlists` section / `runlists` JSON bucket means hubs. `runlist hubs` shows that hub dashboard on its own (`--json`, `--limit N`, `--sort age|recent|related|title|status`; default `age` = most stale first).

The per-hub **`done/total` rollup** counts archived vs. resolved `related_plans:` entries. This is a progress hint: a related cluster can include peer or parent hubs, so a related link alone is not proof of ownership. `--json` also carries `doneCount`/`total`/`parkedCount`.

When a hub encodes its order as **Markdown links** in a `## Ranked queue` table or `## Order of operations` list, `runlist hubs` / `runlist health` show `next → <child>` for the first pickup-able ranked plan. Archived and parked plans are skipped according to their live status. `runlist hub show <hub>` / `runlist hub next <hub>` walk that same order. Order encoded only in prose (backtick slugs or narrative priorities) is not inferred. `runlist check` nudges a `*-runlist` hub missing explicit hub metadata to set `execution_mode: coordination`.

#### Keeping a hub's printed statuses honest

A hub that rows its children in a table almost always prints each child's status by hand (`| [auth-extract](auth-extract.md) | active — next up |`). Nothing keeps that word honest: the child goes `archived`, the hub still says `active`, and every later reader plans against a status that stopped being true. `runlist check` reads the status beside each row's link and compares it to the child's real status — the vocabulary comes from `types.<type>.statuses` resolved against the **child's own type**, the link through `resolveRefPath`, the status from the index, and a child living under the archive dir counts as archived whatever its frontmatter says.

Detection is **positional**: strip HTML comments, take the cell's leading token, match the vocabulary. No marker needed, so it works on tables that already exist. A `<!--s-->active<!--/s-->` marker pins the span for the rows position can't read (a status sitting behind a bolded headline). That difference sets the severity, instead of a config knob: a positional match is runlist *inferring* from prose → **warning**; a marked span is the author saying runlist owns that word → **error**.

A row with no readable status is three different things, and they are deliberately not collapsed: a table with **no status column** is a pointer row (silent — plenty of hubs row a child just to say "related"); a row under a `Status`/`State` column whose cell holds no readable status **warns** (that row opts out of the invariant invisibly, and that is exactly where real drift hides); a readable token is compared.

```bash
runlist sync-status                     # rewrite every drifted row in the repo
runlist sync-status <hub>... [--dry-run] [--json]
runlist sync-status --adopt             # also wrap managed status words in <!--s-->…<!--/s-->
```

Case is preserved (`Active` stays capitalized) and nothing else in the cell is touched — the prose beside the status is why the row exists. `check --fix` and `doctor` rewrite status **tokens** too; only `--adopt` **adds** markers, since wrapping a word is a content edit to prose the user wrote. **Never hand-edit a status word in a hub table** — run `sync-status`, or change the child's status with `runlist set`.

**Membership drift, both directions.** A hub's children and the plans that claim it via `parent_plan:` are two halves of one relationship, and either half can go stale alone. `runlist check` warns on the **hub** when a plan claims `parent_plan: <hub>` and the hub references it nowhere (a membership only one side records is invisible to every hub view — fold, rollup, next-pickup all read the hub's half), and on the **child** when a hub's body order (`## Ranked queue` / `## Order of operations`, the list `runlist hub next` walks) ranks a plan carrying no `parent_plan:` at all. The membership row is never generated — same constraint as the status guard.

Two silences are deliberate: an ordinary body table is not a membership claim (rowing a plan says "related", not "this hub owns you"), and a ranked plan whose `parent_plan:` names a *different* hub is fine — aggregator hubs legitimately rank plans owned by other programs.

```bash
runlist fix-membership                    # repair every unambiguous missing child back-ref
runlist fix-membership <hub>...           # narrow to named hubs
runlist fix-membership --dry-run --json   # preview the exact child writes
```

The fixer handles only the safe arrow: one live hub already states the relationship and the live child has no parent. It never generates or edits a hub row, overwrites another parent, or chooses between multiple hubs. `check --fix` and `doctor --apply` include it; bare `doctor` previews it.

#### Plan homes (optional filing policy)

Current source supports `export const filing = true` (or `{ categoryDepth: 3 }`) in config. A filing home is a status-bearing hub table row whose first cell links the plan; prose, commentary, metadata and order-list links are references. Categories come from the selected heading depth or the category where the containing hub is itself filed. A child with no own row inherits a home through its explicit `parent_plan:` chain, with the filed ancestor and row locations reported. Its own row takes precedence. Hubs and closed plans are excluded from executable-plan totals.

`runlist check` reports unfiled, multiply-filed and uncategorized homes as warnings; `--verbose` shows locations, and `--json` exposes `filingCoverage`. `runlist coverage` lists direct/inherited homes (`filing` in JSON). Full hub/ancestor evidence survives path/type scoping. Incomplete scans suppress absence findings. Neither command chooses homes or repairs rows. The policy is off when unset/false; do not enable it or retire a repository's older custom coverage script without that repository's authorization. Available in CLI 0.93.0; use `node bin/runlist.mjs …` when working from this checkout.

#### Roadmap hubs (optional, collecting other hubs)

A roadmap is a hub with `execution_mode: roadmap` whose `related_plans:` collect other hubs, with direct plan children also supported. It rolls progress up across those children recursively: a child hub contributes its own rollup, while a direct plan child counts as one unit. Scaffold with `runlist new hub <hub> --roadmap`; the existing `runlist new plan <hub> --roadmap` form is equivalent. An ordinary area hub does not need a roadmap parent.

- `runlist roadmap [<hub>]` — one roadmap: each child hub's `done/total` + that hub's next-pickup `→`, with the recursive grand total in the header. No arg shows the sole roadmap (or the dashboard when there are several).
- `runlist roadmaps` — the dashboard over all roadmap hubs (mirrors `runlist hubs`).
- `runlist roadmap [<hub>] next` — walks the child hubs and direct plans in `related_plans` (priority) order and opens the FIRST startable plan found — "what do I do next across the whole roadmap?". Skips a child hub whose only candidates are parked/done, using the same pickup gate as `runlist next`.

Roadmaps are held out of the active-plan count like other hubs, and displayed ahead of the CLI's existing `Runlists` section in `runlist plans` / `briefing` / `health`. That output label means hubs; it does not introduce another document level. `runlist check` nudges a coordination hub whose `related_plans:` children are themselves hubs to set `execution_mode: roadmap`. One possible arrangement:

```
roadmap hub (optional) → other hubs, progress rolled up
  area or ordered hub → plans and supporting docs
    plan              → tasks / unit of work
```

Stages (`ships:`) describe when a plan should ship, while status describes progress. Neither is a document level or requires a separate hub per value. Time horizons (now/next/later/icebox) can also be optional body sections; a horizon-grouped roadmap view remains deferred.

### Creating documents

Signature: `runlist new <type> <name> [body]`. `<type>` is required (defaults to `doc` if omitted).

```bash
runlist new plan auth-revamp                       # type: plan → docs/plans/auth-revamp.md (status: planned; `runlist use` starts it)
runlist new doc token-refresh-design               # type: doc → docs/token-refresh-design.md
runlist new prompt cleanup-tomorrow "..."          # type: prompt → docs/prompts/cleanup-tomorrow.md
runlist new my-doc                                 # implicit type: doc
runlist new plan quick-fix --lite                  # trimmed plan: Problem → Phases → Version History
runlist new plan perf-audit --audit                # findings plan: Problem → Findings (ranked) → Suggested order → Open Questions
```

Built-in types: `plan`, `doc`, `prompt`. Add more via `templates` in config.

**Plan body variants (plans only).** The default `plan` template is the full build-up shape (Problem → Goals → … → Phases → Closeout). Pass one body-variant flag for a different shape: `--lite`/`--minimal` (quick plan) or `--audit`/`--findings` (audit shape). They're mutually exclusive with each other and with the `--runlist`/`--coordination` hub flags — a plan has exactly one body shape.

### Queuing prompts for future sessions

When you want to leave a self-addressed reminder ("look at X tomorrow," "resume payments refactor"), write a saved prompt instead of dropping a note in chat. `runlist hud` surfaces pending prompts at session start, so the next session sees it without copy-paste:

```bash
runlist new prompt resume-foo @<draft-file>                   # @path reads from file (preferred for multi-line)
runlist new prompt resume-foo - <<'EOF'                        # `-` reads stdin
multi-line body
EOF
runlist new prompt cleanup --message "look at remaining lint warnings"  # --message flag
runlist new prompt cleanup "look at remaining lint warnings"   # inline body (one-liners only)
```

All four body-input modes (`@path`, stdin, `--message`, inline) work for every body-accepting type (`plan`, `doc`, `prompt`). **Default to `@path` or `-` for multi-line bodies.** Inline puts the entire body on the bash command line — heredoc is brittle for content with backticks, and PreToolUse hooks that scan commands for forbidden literals (e.g. destructive-git patterns) will fire on prose that just *describes* the rule. `@/tmp/foo.md` sidesteps both.

Saved prompts have their own status vocab (`pending`, `held`, `shelved`, `claimed`, `archived`). Consume one with `runlist use [<file-or-slug>]` (no arg = oldest pending). Admin verbs live under `runlist prompts list|archive|hold|unhold`. `held` is the "saved but not next" bucket: visible in `runlist prompts list`, but hidden from `hud`/`briefing` and skipped by no-arg `runlist use`. Use `runlist prompts hold <file>` / `unhold <file>` to flip; `shelve` / `unshelve` remain legacy aliases.

### Querying by type

```bash
runlist plans                                # all plans
runlist plans --status active                # plans ready to pick up
runlist stale                                # stale docs across all types
runlist actionable                           # docs with next steps
runlist health                               # plan pipeline and aging
runlist unblocks docs/plan-a.md              # impact analysis
runlist glossary "term"                      # domain term lookup
runlist bulk archive <files>                 # archive multiple at once
runlist query --type doc --status active     # active docs
runlist query --type prompt                  # all saved prompts
runlist grep "term"                          # "which doc discussed X?" — searches frontmatter
                                           #   AND bodies, doc cards + line-numbered excerpts
runlist query --keyword x --body             # same body scan composed with other query filters
runlist context --type plan                  # briefing filtered to plans
```

The `--type` flag works as a global filter on most commands: `list`, `json`, `check`, `context`, `focus`, `query`, `coverage`, `stats`, `graph`, `index`, `export`.

When `runlist query` / `runlist plans` truncates to the default `--limit`, the output now shows `results: N of M (use --all to see all)` (since 0.36.2). The "N more plans" footer also renders for grouped views (`--sort status`, `--group module/surface/owner`), not just the flat triage view.

### Triaging plans at scale (>50 plans)

When a flat `runlist plans` list stops being useful, use the module dashboard to triage systematically (shipped 0.36.0):

```bash
runlist modules                              # one row per module, dynamic status columns
runlist modules --sort cleanup               # rank by (stale × avgAge) / total — "rotting hardest"
runlist module <name>                        # deep view of one module, plans grouped by status
runlist stale --group module                 # same staleness, bucketed by module
```

Workflow: `runlist modules --sort cleanup` → pick the top row → `runlist module <name>` → archive or update the rotting plans → move on. The dashboard composes existing primitives — no new config knobs to set up.

## Commands

```bash
npm test                           # run all tests (node:test)
npm run check:linux                 # Linux desktop build and package checks in Docker
node --test test/frontmatter.test.mjs  # run a single test file
node bin/runlist.mjs <command>       # run CLI locally without installing
npm run release                    # release: test → bump → tag → push → publish
```

Run `runlist --help` or `runlist <command> --help` for the full command list and options.

Agents follow [development check selection](VERIFYING.md#development-check-selection)
when choosing, running and reporting checks for a change.

## Releasing

**One command. That's it.**

```bash
npm run release             # patch: bug fixes, small tweaks
npm run release -- minor    # new features
npm run release -- major    # breaking changes
```

On the qualified Apple Silicon Mac, and on any other host that names a remote desktop release command, `npm run release` runs `npm version <bump>` in place; from a host with neither it drives that Mac (below). `npm version` run directly on a host with neither fails in preflight and names both routes. Prefer `npm run release`: only it can choose the Git (below). Everything is automated — do NOT manually `git push`, `git tag`, `npm publish`, or anything else. The single `npm version` command does all of this:

1. Runs tests (blocks release if they fail)
2. Bumps `package.json` + `package-lock.json`, promotes the changelog's `## Unreleased` heading to `## <version> — <date>`, copies the npm package into the Claude Code plugin (`plugins/runlist/cli/`), commits, creates git tag
3. Pushes to `origin main --tags`
4. Creates GitHub Release with auto-generated notes
5. Waits for GitHub Actions `publish.yml` to `npm publish`
6. Installs the new version locally via `npm install -g`, then synchronizes and verifies every PATH-visible `runlist`/`rl`/`dotmd` copy (for example Homebrew + NVM prefixes); then, over SSH, on each machine listed as `cliHosts` in the private `.runlist/release-config.json` (`scripts/install-cli-hosts.mjs`, see `desktop/README.md`). An unreachable host is printed as owed and the release stays resumable. Then, on this host and on each `cliHosts` entry after its install and refresh, `scripts/check-cli-copies.mjs` finds every `runlist` and `rl` the interactive login shell (`zsh -ilc` on macOS, the user's login shell `-ilc` elsewhere), the non-interactive SSH shell or this process can run, plus those in each npm global prefix their PATHs name, under every `~/.nvm/versions/node/*/bin` and in `~/.local/bin`, and reads each one's version. A copy at another version, or a shell that runs no `runlist` or `rl`, keeps that host owed and the release resumable; the report names each stale path and the command that removes it (`<npm> uninstall -g --prefix <prefix> runlist` for an npm global, `rm <path>` otherwise). It removes nothing. `node scripts/check-cli-copies.mjs <version> [--host <ssh>]` runs the same check outside a release; a remote host runs this tree's copy of the check, with the `node` its `cliHosts` entry names
7. Refreshes every saved user/project/local Claude Code plugin scope from its recorded directory, then verifies each entry against the release version — restart the session (or `/reload-plugins`) to apply
8. Publishes the matching Mac app (`scripts/release-desktop.mjs`): the Mac builds, signs, notarizes and publishes it itself; any other host hands that to its remote desktop release command and then verifies the public release (below)

Write changelog entries under `## Unreleased` as you go — the version commit promotes that heading to the released version, and `test/changelog.test.mjs` requires a heading matching `package.json`. If there is neither an `## Unreleased` section nor a heading for the target version, the version commit fails and rolls back *before* cutting the tag; the same mismatch discovered later fails `publish.yml` against a tag that is already pushed.

**Validation notes.** A finished release ends with `node scripts/stamp-release-docs.mjs <version> --push`: it checks the published manifest, the public release and the Publish run against the tag, writes the entry between the `runlist:release` markers in `desktop/VALIDATION.md` and moves the previous one to the dated history below. It then commits that file alone as `Record the <version> release` and pushes it to main. It refuses, before writing, off main, over an edited `VALIDATION.md` or with local commits that are not on origin/main. A failure there does not fail the release: it prints what is left to do, and the same command without `--push` only writes the notes, for review.

**Git and GitHub sign-in.** `scripts/release-toolchain.mjs` chooses the Git: the first one on `PATH`, in Homebrew's installed versions or at `/usr/bin/git` that `src/git-commit-support.mjs` qualifies and whose helpers belong to the same install and report the same version. `npm version` commits and tags with the `PATH` it was started with, and its lifecycle scripts are separate processes, so `npm run release` and `release:resume` choose before starting anything and every later step inherits the `PATH`. A direct `npm version` started with another Git stops in preflight. Where no version is qualified for the platform, such as Linux x64, the Git on `PATH` is used. Preflight also requires, before the bump, that `gh` on the host running `npm version` has write access to the repository.

Release preflight requires a clean `main` that descends from `origin/main`; `--force` cannot bypass it. On failure, run `npm run release:resume`: before publication it either recovers a missing tag for a completed version commit or restores an incomplete bump and prints the exact `npm version <version>` retry. Once the tag exists, never bump again; resume atomically retries only the intended branch+tag push, reuses/reruns the GitHub workflow, and finishes registry/global CLI/plugin verification.

**Releasing from a session on another machine.** Only the Mac app's build, signing and notarization need the Apple Silicon Mac that holds the signing identity and the notary key (`.runlist/release-config.json`, see `desktop/README.md`). Any other host can run the whole release itself and hand just that part to a remote desktop release host: its own private `.runlist/release-config.json` names the command as `"desktopReleaseCommand": ["<command>", "<arg>", ...]` (an argv array; `RUNLIST_DESKTOP_RELEASE_COMMAND`, split on whitespace with no quoting, overrides it). That host then runs `npm run release [-- minor|major]` or `npm version <bump>` in place: preflight skips the local signing and notary checks, and with the private public-content key in `.runlist/` it runs `check:public` on the tree before the tag is cut. After the CLI half, `scripts/release-desktop.mjs` checks the exact commit's CI or Publish run and any existing `desktop-v<version>` release, runs the command from the release checkout with `<version> <sha>` appended and stdio inherited, then verifies the published release: the installer is public, the release targets that commit, and its downloaded `release-manifest.json` matches the version, commit and accepted notarizations and the installer's published SHA-256. Exit 0 means the app is built, signed, notarized and published on GitHub. Any other exit fails the phase and keeps the release intent, so `npm run release:resume` retries it; exit 112 means the remote host has no desktop session that can sign, which is printed as such. Only the version and commit cross; no credential does. On the Mac the setting is ignored.

**Driving the whole release on the Mac (fallback).** A host with no `desktopReleaseCommand` names that Mac as `releaseHost` in its own private `.runlist/release-config.json`, for example `"releaseHost": { "ssh": "<mac>", "checkout": "~/<checkout>", "node": "<the Mac's Node 22 executable>", "env": { "TMPDIR": "/private/tmp" } }`, and runs the same `npm run release [-- minor|major]` (`scripts/release-remote.mjs`). It refuses before any bump unless this checkout is clean, on `main` and contained in `origin/main`, and the Mac's checkout is clean on `main`, holds no incomplete release intent and fast-forwards to `origin/main`. It also refuses while a `runlist-release` tmux session runs there, or when no tmux server runs: a plain SSH command cannot read the Mac's login Keychain, so `codesign` fails, while a new session of a tmux server started from the Mac's own login can. It then fast-forwards the Mac's checkout, starts `npm run release -- <bump>` in tmux session `runlist-release` with `node`'s folder and `~/.local/bin` (for `claude`) first on `PATH` and `env` exported, streams `~/runlist-release-<version>.log` until `release-exit=`, exits with that code and, on 0, fast-forwards this checkout to the version commit. `npm run release -- --attach` re-follows the newest release log after a dropped connection; `npm run release:resume` runs locally when this checkout holds the intent and otherwise forwards to the Mac the same way (log `~/runlist-release-<version>-resume.log`). `--dry-run` runs every check it can make over SSH, prints the command it would start and changes neither checkout; the Mac's Git and GitHub sign-in are checked there when the release starts, because a plain SSH command cannot read the login Keychain.

Notarization uses the API key, so a locked screen does not stop it. Release acceptance ends after automated build, test, signing, notarization and verified publication. Never add local app installation, manual opening, first-launch approval or installed-app diagnostics as release acceptance steps. Local installation and diagnostics run only when separately requested.

## Architecture

**Entry point:** `bin/runlist.mjs` — CLI arg parser and command dispatcher. Each command delegates to a module in `src/`. `bin/dotmd.mjs` delegates to this canonical entry point for compatibility.

**Core modules:** `config.mjs` (config discovery + defaults), `frontmatter.mjs` (YAML parser), `index.mjs` (doc scanner + validator), `render.mjs` (display output).

**Feature modules** in `src/` each export a `runX()` function called from the CLI dispatcher. See `bin/runlist.mjs` imports for the full list.

**Supporting modules:** `extractors.mjs`, `validate.mjs`, `prompt.mjs`, `git.mjs`, `color.mjs`, `util.mjs`, `ai.mjs` (prompts), `model.mjs` (the local model server, memory checks, `runlist model`), `model-request.mjs` (HTTP in a child process so synchronous callers can wait).

**Reference rewriting:** `reference-planner.mjs` decides what a link means and what a move does to it. Note that it is not the only resolver — `resolveRefPath` in `util.mjs` is what validation uses to decide whether a link is broken, and the two disagreeing is a bug (it was: `check` called a differently-cased link valid while a move silently stranded it).

**Links a move does not repoint:** the move transaction writes only documents runlist manages. `src/leftover-links.mjs` runs after it commits and lists the links still naming the old path: Markdown outside the doc roots, files with no frontmatter, and a record below its header. They are written only on request (`--fix-refs`, `runlist refs <old> <new> --fix`), and never in a file whose SHA-256 is written down. It reuses the listing of the move's last look (`sources`).

**Code references:** `scanCodeRefs` lets one `git grep --no-index` name the files that hold the path, then applies the walk's own rules to them. The result has to equal the walk's (`test/code-refs.test.mjs` compares them), which reads ignored and untracked files too; without Git it walks.

**Finished handoffs:** `src/handoff-progress.mjs` reads the plan, never the handoff's own words, and only says so: nothing is archived or refused because of it. A section it cannot find, one with no boxes, or a Git that does not answer means not marked. A plan commit within 5 minutes of the save counts as the saving session's own, because sessions save and then commit.

**Shared logs:** `maybeRotate` in `src/journal.mjs` goes by size and age, never by version: two versions writing in turn would push the whole history out.

**Git calls:** synchronous ones in `src/` go through `git-process.mjs` (`spawnGit`, `execGit`). In Codex's sandbox Node reports an `EPERM` beside Git's answer; an exit status outranks it there, and nowhere else. `test/git-process.test.mjs` fails on a direct call.

**Guard scope:** `src/guard.mjs` has a say only over this project's documents: under its doc roots, with a type or status in the header, and only for the status in that header. `docs/` and `prompts/` are common names, so never decide by a folder's name alone.

**Session logs:** `src/session-log.mjs` records from the guard hook, `src/sessions.mjs` reads. One append-only file per session, since one session's hooks run at once. Edit tools are recorded before they run; for Bash the hook notes the files the command names and the session's next call looks at which changed, because agents often edit through the shell. Parts of a command that only read, test or commit are skipped, or a file another session changes meanwhile would be credited to the reader. Stored: names, words that look like one, and times, never the command. The hook reads only the end of a log, since it runs on every edit and command.

**Other sessions' files:** `src/shared-checkout.mjs`, called from `runGuard`. A line added by a hook comes with the tool's result, so opening a file can be a line but a commit or a discard has to be a stop. Sweeping commands stop for anything not recorded as this session's, unclaimed files included, because a script's output is never credited. The same command again is the answer and counts once; being stopped is no answer, or a later plain commit would take what another session staged. A stop that cannot be written down is not made, since it would repeat for ever. Any failure is silence. OpenCode's plugin sends the guard only prompt reads, so its sessions are neither recorded nor stopped. Git decides what is uncommitted, always with `GIT_OPTIONAL_LOCKS=0`: other sessions share the index. A file no log explains is "unclaimed", never free. `sessions changing <folder>` (`src/changing.mjs`) is intent, not a record: it warns others and makes an unclaimed file `likely` that session's, in a field apart from `files`, never one it can commit unchecked. It has its own files because the hook reads only the end of a log. Only Claude Code sessions are grouped by process (`/clear` changes the id); an OpenCode process hosts many.

**Mutation plumbing:** `atomic-mutation.mjs` (path locks, prepare-then-publish, transactional moves) and `durable-rename.mjs` (`commitRename`, the retrying rename every publish goes through). `durable-rename.mjs` is a deliberate leaf: `atomic-mutation.mjs` imports `git.mjs`, and `git.mjs` needs `commitRename` for its `.git/index` publish, so exporting it from `atomic-mutation.mjs` would close an import cycle. Don't move it there.

## Key Conventions

- **Pure ESM.** All files use `.mjs` extension and `import`/`export`.
- **Minimal dependencies.** Runtime code uses Node.js builtins only.
- **Document types.** Every doc should have `type: plan|doc|prompt` (or a custom type from config). Each type has its own valid statuses. Status validation is type-aware (type > root > global).
- **Rich status definitions.** `types.<type>.statuses` accepts an object form where each status co-locates all behavior (`context`, `staleDays`, `requiresModule`, `terminal`, `archive`, `skipStale`, `skipWarnings`). This eliminates the need for separate `lifecycle`, `statuses.staleDays`, `taxonomy.moduleRequiredFor`, and `context` sections. Array form remains backwards compatible.
- **A per-type status property must not be read through a flat set of status names.** `skipWarnings` is declared per type, but the derived `lifecycle.skipWarningsFor` was a union of names, so `journey.active: { skipWarnings: true }` silenced every `active` *plan* in the repo — invisibly, since nothing in either type's config mentions the other. Read it through `config.lifecycle.skipsWarnings(status, type)`, which lets a type that declared rich statuses answer for its own (including "not quiet" for a name another type marked quiet) and falls back to the flat set for array-form types, untyped docs, and an explicit repo-wide `lifecycle.skipWarningsFor`. The sibling buckets — `skipStaleFor`, `terminalStatuses`, `archiveStatuses`, `startableStatuses`, `moduleRequiredFor`, `filedStatuses` — are still flat unions with the same latent leak; type-scope them the same way before trusting one per-type.
- **`applyDerivedConfig` writes into an object it may not own.** `deepMerge` shallow-copies each level, so a user config with no `lifecycle` key leaves `config.lifecycle` pointing at the module-level `DEFAULTS.lifecycle` — and every `config.lifecycle.x = …` there mutates the defaults for the rest of the process. One `resolveConfig` call per process hides it; tests and any long-lived process see one repo's config leak into the next. Assign such fields on every branch rather than conditionally, so a stale value from a previous call can't survive.
- **Hook pattern.** Config functions are automatically detected as hooks. See `runlist.config.example.mjs` for the full hook API.
- **`--dry-run` / `-n`** is supported by all mutation commands. Pass `{ dryRun }` options object to `runX()` functions.
- **`--json`** is supported by most read commands.
- **Multi-root.** `config.root` accepts string or array. Each doc is tagged with its `root`.
- **Interactive prompts.** `status`, `new`, `rename` prompt for missing args when stdin is a TTY.
- **Tests** use `node:test` + `node:assert`. Test files mirror source: `src/foo.mjs` → `test/foo.test.mjs`.
- **Publish renames go through `commitRename`.** Never call `renameSync` directly to publish a prepared temp over a live path — Windows refuses a rename onto or away from a path another process holds open (`EPERM`/`EBUSY`/`EACCES`), and the path lock is advisory so it only excludes other runlist processes. The retry is win32-gated (POSIX never fails this way, so retrying there would mask a real fault) and bounded to 10 attempts / ~450ms of backoff, sized to stay under `withPathLocks`' 2s `timeoutMs`. Raising it past ~1s requires raising `timeoutMs` too. A rename onto a provably fresh name doesn't need it.
- **Every retry budget spent under a path lock shares one ceiling.** `commitRename`'s ~450ms and `GIT_INDEX_STAGE_ATTEMPTS`' re-stage backoff both run while participant paths are locked, and peers only wait `MUTATION_LOCK_TIMEOUT_MS` (2s) for any one holder. A change of holder starts that wait again, up to 15s for the whole set, so a queue of short holders is not a timeout and a stuck holder still is. Adding a third retry loop in that region means budgeting all of them together, not just the new one. Two waits are outside this because no document is locked during them: planning a move again (`REFERENCE_PLAN_ATTEMPTS`, one move at a time from the second plan on, so that documents that all link each other can be archived at once), and a move's place in the queue for the Git index (below).
- **A mutation decided from a file it does not write must guard that file.** `mutateFileSet`/`moveFileAtomic` take `guards` — read-only participants that join the locking and the compare-and-swap but are never written. Without one, the read that justifies a mutation and the write itself are two steps with nothing holding the gap: a claim that adopts an already-`in-session` plan writes only the ownership record, so a concurrent `set` releasing that plan won the status write while the claim still took ownership, leaving a record owning a plan the file called `active`. Don't fake this with a no-op update — it rewrites bytes and makes every "which files changed" reader lie. The one exception is the corpus a move searches for links, which is too large to lock: `moveRepointingReferences` (`src/lifecycle.mjs`), the one path for archive, status moves and rename, plans the rewrites before any lock, locks only the files it writes, and replaces the guard with three looks at file stamps. It stamps each file before reading it, looks again under the locks (anything new or changed that needs a rewrite releases everything and plans again, never adding a lock to a held set), and again after the commit, until a look finds nothing, repairing each late link under its own lock or naming the file. Each file is judged alone there, a file moved meanwhile is found at its new place, and nothing is repointed once another document is at the old path. Don't add a document the move only reads to its locks, and don't drop one of the looks. Every file the move writes is authorized before it is locked; the ones it only reads are not. A move of a plan also guards its ownership record, by its absence where there is none (`claimGuards`), or a claim made while the move is planned is left on a path that is gone.
- **Path locks are deliberately not flushed per lock.** `withPathLocks` flushes the lock root once for the whole set and never flushes an individual lock directory. Exclusion comes from one atomic rename, which is in-memory and needs no flush; a lock that doesn't survive a crash is the *correct* post-crash state, since no process holds it. Restoring per-lock durability costs a real disk flush each (~6ms on APFS) — a reference sweep that locked every doc in a large repo spent minutes there, long enough that concurrent Git activity routinely failed the move's index CAS. A directory fsync also orders the entry, not the file's bytes, so per-lock flushing could only ever make a lock entry outlive the `owner.json` it names, and an ownerless lock is never auto-reclaimed. That is also why a lock folder is renamed into place with its owner already in it and renamed away before it is emptied: a kill at any point leaves a lock whose owner can be proved dead, or none. A reclaimed lock keeps its folder, named for the owner that was judged, for an hour, so a second process that judged the same one cannot move a live lock.
- **The Git index has its own lock, taken first.** Moves of unrelated documents share no document lock, so `moveFileAtomic`, recovery and `resolveTransactions` take a path lock on the index before the document locks, and keep it until the record is complete or the move is taken back. First, so that a move waiting for its turn keeps nobody from a document; it can therefore wait 15s for one holder and 60s in all. Never take it while holding a document's lock: that is the order that deadlocks. It excludes only runlist. Against other Git commands the first staging attempt is optimistic and the later ones hold `.git/index.lock` itself (`holdGitIndex`), with the file that proves the lock is ours named in the record first. Anyone's `git add` fails while that is held, so what runs under it is one Git command and the publication; the copy of the index for rollback is written before, and tidying comes after. An inode number never proves the lock is ours: once our file is gone, the next `index.lock` can get the same one.
- **A stopped move still owns its files.** Its record names them, and a change to one of them leaves recovery nothing it recognizes, which stops every later move. Its owner held their locks until it died, so `withPathLocks` looks for such a record once it has the locks and recovers it before the callback runs. Where that recovery is refused only for now (another program has the Git index), the change is refused too; only a record already past recovery is passed by. That covers every writer that locks what it writes; `settle: false` only locks, for the callers that recover or that lock no document. Pass `config` with the locks where there is one, so that recovery checks the files against the doc roots.
- **Taking someone's claim needs proof they're gone, never an inference that they probably are.** A plan claim records the process that owns the *session* (`sessionOwner`, from `CLAUDE_PID`/`RUNLIST_SESSION_PID`, legacy `DOTMD_SESSION_PID`) — not the `runlist` process, which exits within the second and is always dead a moment later, so it can say nothing about whether the session outlived it. `processOwnerLiveness` then answers `dead` only for an `ESRCH` probe on this host or a mismatched process start-identity; a reused pid reads `live`, another machine's claim and any record written before the field existed read `unverifiable`. Only `dead` auto-reclaims. Everything else keeps refusing and leaves the takeover to an explicit `--force`, or to `runlist doctor --claims --apply --older-than <duration>` where the *user* supplies the judgement as a stated policy. An age threshold is not evidence: it cannot tell a three-day-dead session from a three-day-long one. Note `sessionOwner` was added without bumping `OWNERSHIP_SCHEMA` on purpose — `parseOwnership` accepts exactly that constant, so a bump would turn every record already on disk corrupt, which is a worse wedge than the one it fixes.
- **A rollback must prove what it did or didn't publish.** `moveFileAtomic` retains a transaction as `failed-manual` when it cannot complete a rollback, and a retained transaction refuses **every** later mutation in the repo until `runlist doctor --transactions --apply` clears it. That is the right response to real damage and a repo-wide brick otherwise, so failures that provably never reached `.git/index` are tagged (`gitIndexProvablyUnpublished`) and roll back clean. When adding a failure path near publication, decide which side it's on — "the index differs from our snapshot" is not evidence that *we* changed it. Recovery follows the same rule: it locks the transaction's folder with its files, never touches a live owner's record whatever its status, and leaves the record active when it refuses before restoring anything. Every file a transaction writes in its folder, in `.git` or at a document's path is named in the record before it exists, or is a temporary file recovery knows by name. `test/move-crash.test.mjs` kills a move and its recovery after every call that changes a file; a new write has to survive it.
- **The reference prefilter must track the resolver.** `rewriteDocumentReferences` skips its CommonMark walk for documents that can't name the moved file (`mayReferenceIdentity`), so anything that widens what a reference may look like — a new escape, percent-decoding, bare slugs without `.md` — has to widen that check in the same commit or moves start silently missing rewrites. A move now locks only the documents the planner says it will rewrite, so a link the prefilter misses is not seen under the locks or after the commit either. Reference identity is compared by inode, not by string, so a case-folding filesystem matches `CASING.MD` to `casing.md` while a case-sensitive one keeps them apart.
- **`docs/` is gitignored and that is deliberate — do not "fix" it.** The planning tree stays on disk and out of the index, because runlist is developed against a large private corpus and this repo is public. It can be a Git repository of its own inside the checkout, with a private remote. So plan edits will never appear in this repository's `git status`, its `git log` on a plan returns nothing, and `runlist baton` prints `<plan> is gitignored — no commit needed` rather than a commit command. None of that is broken. Every runlist verb still works, since the files never left disk. Content is not unbacked: each plan carries its own `## Version History` and the estate-wide backup script snapshots the tree. Anything that genuinely should be public goes outside `docs/` rather than being carved out as an ignore-rule exception. Rationale and the rejected alternatives are in `.gitignore` itself.
- **This is a public repo. Fixtures and source comments are synthetic; measurement output is evidence, never fixture material.** runlist is developed by running it against a large private corpus, so measuring it produces real headings, real plan filenames, real module names, real per-plan statistics. Using that output *as* a test fixture or a worked example in a comment publishes it. The step from "measure the corpus" to "write the test from what you just measured" is invisible — it feels like using real data, which is exactly what made the measurement good — so the rule has to be mechanical rather than a judgement call: **preserve the shape, replace the words.** A fixture exists to exercise a shape (marker-before-the-word, qualifier-inverting-a-done-word, commentary-vs-phase), and a neutral vocabulary exercises it identically. What survives contact with the corpus is *aggregates* — "93 of 482 plans", "13 contradictions of 198" — which are ordinary engineering evidence. What does not is anything identifying a single plan, module, product, vendor, or repository. This applies to commit messages and plan documents as much as to code; in one 2026-08-17 pass the same mistake was made in a source comment, a test fixture, and a plan document *about the leak* that reproduced the whole name mapping it was written to remove.
- **Test fixture filenames must be legal on NTFS.** No `*`, `?`, `:`, `"`, `<`, `>`, `|` — a fixture that can't exist on Windows fails the whole Windows leg. `[a-z]` is still real wildmatch pathspec magic and *is* legal on NTFS, so prefer it when a test needs a magic pathspec.
- **Help text** in `bin/runlist.mjs` HELP object must stay in sync with command capabilities.
- **Hook paths must fit a 5s timeout in a repo of ~5k docs.** A full `buildIndex` reads every body and took ~10s there, so Claude Code killed `hud` before it printed anything. Text-mode `hud` and `hud --prompt-submit` read only the prompt directory's frontmatter and the ownership records; `hud --json` keeps the full index. Anything added to a hook path must not reach for the index.
- **Output says `runlist`; legacy identities stay readable.** Every message, hint, help line and newly written artifact names the product `runlist`. The npm package is `runlist`, the repo is `reowens/runlist`, and the Claude plugin is `runlist@runlist`. The `dotmd` executable remains an alias. Existing `dotmd.js` OpenCode files with generated banners migrate to `runlist.js`; unmarked files remain user-owned. Legacy readers remain for `dotmd-cli`, `dotmd@dotmd`, `dotmd.config.*`, `DOTMD_*`, `.dotmd/`, `.dotmd-` artifacts, `dotmd-generated:` banners, `dotmd-misuse.log`, `__dotmd`, and the `dotmd:canonical-workflow` marker. Documentation calls the organizing document a **hub**; existing `runlist` subcommands, metadata and output labels still refer to that same concept. Renaming those interfaces is separate work. `test/product-name.test.mjs` checks string literals under `src/` and `bin/`; extend its allowlist only for a current identity or legacy reader.
- **Global arg stripping** happens in the CLI dispatcher — `--config <path>`, `--type <t>`, `--root <name>`, `--dry-run`, `-n`, `--verbose` are removed from `restArgs` before passing to commands.
- Preset aliases in config expand to query filter args and are dispatched as if they were built-in commands.
