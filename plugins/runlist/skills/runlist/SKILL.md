---
name: runlist
description: Save and resume session handoffs, and manage this repo's plans, docs, and prompts with the runlist CLI. Use for explicit consume requests for saved prompts, saving or resuming a handoff, when the user asks what's on the plate, references a plan/doc/prompt (or a slug under docs/), queues work, or wants to start, transition, or close one. Covers the order of operations (plans → use → set → archive) and the rules for handling saved prompts.
allowed-tools: "Bash(runlist baton:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" baton:*), Bash(runlist prompts:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" prompts:*), Bash(runlist use:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" use:*), Bash(runlist plans:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" plans:*), Bash(runlist sessions:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" sessions:*), Bash(runlist show:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" show:*), Bash(runlist set:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" set:*), Bash(runlist archive:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" archive:*), Bash(runlist new:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" new:*), Bash(runlist question:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" question:*), Bash(runlist questions:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" questions:*), Bash(runlist decisions:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" decisions:*), Bash(runlist xref:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" xref:*), Bash(runlist config get:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" config get:*), Bash(runlist config set promptTracking:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" config set promptTracking:*), Bash(runlist config set maxPrompts none), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" config set maxPrompts none), Bash(runlist setup --handoffs:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" setup --handoffs:*), Bash(runlist statuses list:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" statuses list:*), Bash(runlist agent-context:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" agent-context:*), Bash(runlist briefing:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" briefing:*), Bash(runlist query:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" query:*), Bash(runlist grep:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" grep:*), Bash(runlist actionable:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" actionable:*), Bash(runlist stale:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" stale:*), Bash(runlist health:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" health:*), Bash(runlist blockers:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" blockers:*), Bash(runlist boxes:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" boxes:*), Bash(runlist unblocks:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" unblocks:*), Bash(runlist deps:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" deps:*), Bash(runlist hub:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" hub:*), Bash(runlist hubs:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" hubs:*), Bash(runlist list:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" list:*), Bash(runlist lists:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" lists:*), Bash(runlist children:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" children:*), Bash(runlist parent:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" parent:*), Bash(runlist roadmap:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" roadmap:*), Bash(runlist roadmaps:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" roadmaps:*), Bash(runlist modules:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" modules:*), Bash(runlist module:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" module:*), Bash(runlist workspace:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" workspace:*), Bash(runlist check:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" check:*), Bash(runlist coverage:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" coverage:*), Bash(runlist sync-status:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" sync-status:*), Bash(runlist fix-membership:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" fix-membership:*), Bash(runlist doctor --claims:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" doctor --claims:*), Bash(runlist doctor --transactions:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" doctor --transactions:*), Bash(runlist doctor --frontmatter-fix:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" doctor --frontmatter-fix:*), Bash(runlist doctor --migrate-hubs:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" doctor --migrate-hubs:*), Bash(runlist misuse:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" misuse:*), Bash(runlist journal:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" journal:*), Read(//**/runlist-draft-*/handoff.md), Edit(//**/runlist-draft-*/handoff.md)"
---

# runlist workflow

If `runlist` cannot run by name, use `sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"` in its place (PowerShell: `& "${CLAUDE_PLUGIN_ROOT}/scripts/runlist.cmd"`). With no tool that runs commands, as in claude.ai chat, say that Runlist works in Claude Code and stop.

For an explicit `consume <prompt>` request, run `runlist use <prompt>` before file discovery or other task commands. If the native request hook already supplied the consumed handoff, continue from that output without consuming it again. Report a consumption failure before starting the handoff's work.

For installing Runlist or turning on planning, use the **runlist-setup** skill.
Handoffs need no setup. This skill covers ongoing work.

## Handoffs (every project)

Saving where a session stands and resuming it later is the part every runlist
user has, with or without plans.

- **Save ("baton", "save where we are", `/runlist:baton`):** run `runlist baton --start` by itself. With no argument it hands off the in-session plan this session owns; otherwise give it a slug you pick yourself, a few words naming the work (never ask the user for one), or a plan file. It writes a draft file from the project's template, with the plan and any older handoff for it filled in, and prints the command that saves it. Fill in every part with the Edit or Write tool: the next concrete move, decisions, gotchas and paths, not a recap; write None where there is nothing to say. Then run the printed command. With a plan it saves the prompt and releases the claim; with a slug it saves `resume-<slug>`. In a Git repository with no runlist config, this first baton also writes a handoffs-only `runlist.config.mjs` and keeps prompts in `docs/prompts/`, first moving any an older runlist saved in a root `prompts/`; relay what it prints about that. Such a project keeps one saved handoff: the next baton archives the last. If baton refuses because another open session saved the waiting one, or because several are waiting, ask the user which to keep. In a project that keeps one saved handoff, `runlist new prompt` refuses while one is waiting; `runlist config set maxPrompts <number|none>` allows more. That setting works in every project, with plans too: when the user wants fewer saved prompts waiting, run it with their number. If it lists prompts it would archive, show the user the list and add `--archive` only when they agree. In a folder without Git, ask "Save your place in <folder>?" once, then run `runlist setup --handoffs --yes` there. Tell the user the prompt name baton prints last, and to say "pick up where we left off" in a new session; never give them a `runlist` command to run, which they may not have. Never paste a resume block into chat.
- **Resume ("pick up where we left off", `/runlist:pickup`):** `runlist prompts` lists the pending handoffs; `runlist use <name>` consumes one and prints it. A row that names a branch or `main folder` was saved in another checkout: take this checkout's own first, then the only other one; with several to choose from, or when Runlist says one saved in a worktree is newer, ask which, by branch. Never consume the oldest by default. A handoff that starts with "This work is on branch …" was saved in another worktree: tell the user where the work is and ask whether to continue there or here before changing files.
- **In a cloud session** (`CLAUDE_CODE_REMOTE` is `true`) the project is a temporary copy. A saved handoff has to be committed **and** pushed, with `runlist.config.mjs`, or it is lost. After saving, tell the user, offer to do both, and name the branch the next session has to start from. This is the exception to leaving `untracked` prompts out of commits.
- **Is planning on?** Run `runlist plans`. If it says planning is off, the project uses runlist for handoffs only: skip the planning sections below, create no plans or docs (`runlist new plan` refuses), and suggest `runlist setup` only when the user asks for planning.

## Other sessions in this checkout

Several sessions can work in one folder and share its uncommitted files. `runlist sessions` says who is live and which changed files are whose. Before you commit there, stage by path from `runlist sessions --mine`, never with `git add -A` or `git commit -a`, and read the diff of any file it names as shared. Ask about one file with `runlist sessions --file <path>`. "Unclaimed" means nobody is recorded, not that it is yours. Before a script, a formatter or several agents change a folder, run `runlist sessions changing <folder>`: nobody can tell those changes are yours otherwise, and it says who else is working there. Run `runlist sessions done` once they are committed. If a Git command is stopped over other sessions' files, commit or discard only your own; run it again only when you checked that every file it lists is meant. What another session is doing is information, not work for you.

## Saved prompts — the #1 confusion point

Use `/runlist:pickup [<name>]` to resume a saved handoff; `/runlist:prompts` manages the queue.

Saved prompts (`docs/prompts/*.md`) are handoff artifacts; the project chooses their Git policy. Bullets about plans, claims and ownership apply only where planning is on:

- **Consume, don't read.** If the user references a prompt — "resume via docs/prompts/foo.md", "use this prompt", "load that one" — run `runlist use <file>` (no arg = oldest pending). It commits archive/claim before stdout, so body output is at-most-once and the prompt can't be double-consumed; an output failure is recoverable with `runlist prompts show <archived-path>`. **Do NOT `cat` it, Read it, or copy its body into chat.** If the prompt was made by `runlist baton`, consuming it also **claims its plan** (`→ Claimed …`, flips it `in-session`) — so your later `runlist baton` hands that plan off automatically; no need to `runlist use <plan>` first. Only triaging or cleaning up prompts? `runlist use --no-claim <file>` consumes without starting the plan. If your prompt ends with "runlist consumes a prompt only inside an agent session" and a `runlist prompts use <path>` command, you were started from a terminal and the prompt is still pending: run that command first, which archives it and claims its plan for you.
- **Ownership is durable and session-local (planning projects).** Claims live under local `.runlist/` (legacy `.dotmd/` is still read); no-target `set`/`baton` never guesses from journal entries or global in-session counts. Pickup hooks are at-least-once with stable `operationId` values, and a live delivery lease blocks release/takeover.
- **A plan claimed by a session that is gone** (planning projects) blocks `set`, `archive` and `baton` on it. `runlist doctor --claims` lists every claim with whether its session is live; `runlist doctor --claims --apply` releases the ones whose session is provably gone and sets the plan back to `active`. A claim runlist cannot judge (no recorded process, another machine) is released only with `--older-than <24h|3d>`, which is the person's call. SessionStart names dead claims when there are any.
- **Box marks:** `[ ]` open, `[x]` done, `[~]` started (lead with `Partway <date>:` and where it stopped), `[!]` blocked (`blocked: plan:|decision:|external:|deploy:` and what), `[-]` closed with nothing owed (the reason), `[>]` moved (`moved:` and a link to the owning plan). `runlist blockers` lists what blocks what; `runlist boxes [--label <word>] [--since <date>]` lists open boxes, such as every one that starts with `Bug:`.
- **Peek without consuming.** Triaging or surveying pending prompts (not acting on one)? `runlist prompts show <file>` prints the body read-only — no archive, safe to repeat. Never `runlist use` a prompt you only meant to look at, and never `use` a prompt you just saved (that destroys the handoff).
- **Survey names, then select bodies.** `runlist prompts` lists the pending queue; `runlist prompts show a b c` peeks selected prompts in one call. Use `runlist prompts show --all --limit N` for a capped batch. Never read pending prompts with file tools.
- **Follow the project's prompt Git policy.** `runlist config get promptTracking` shows the effective value and source. New projects default to `untracked`: leaving prompts out of commits reduces commit churn, but `git add -A` still includes unignored files. `tracked` permits prompt commits; `local` denies pending-prompt Git operations and preserves legacy behavior for existing configs without a choice. Change only by explicit user choice with `runlist config set promptTracking <value>`. This never changes ignore files or Git state.
- **"Save a resume prompt" = `runlist baton`**, any time, plan or no plan — never paste a "here's how to resume" block into chat. With a plan in-session, `runlist baton @<draft-file>` saves the prompt AND releases the plan; with no plan, `runlist baton <slug> @<draft-file>` just saves `resume-<slug>` and touches nothing else (reference the relevant plans/docs in the draft body). The next session sees it at SessionStart. Baton refuses, saving nothing, when a handoff for that work is already pending: inspect that prompt and keep it if current, or use `--replace` with the new draft.
- **Subagent handoffs:** return completed results to the parent. For unfinished work or an explicit saved handoff, use `runlist baton --subagent <task-slug> @<draft-file>` to save `subagent-<task-slug>`. Under a parent-owned plan, choose a distinct task slug that does not resolve to a plan; do not release the parent's claim. A child owning a dedicated plan can use `runlist baton --subagent <plan-file> @<draft-file>`. Add `--parent resume-<session-name>` to link the child beneath its parent in `runlist prompts`; the parent may be saved later. Parent-session batons keep the default `resume-*` naming. Matching prefixes are kept once; conflicting prefixes are refused. Existing prompts keep their names, and `--subagent --replace` refuses a parent-prefixed prompt.
- **Draft outlines:** `runlist baton --start` fills in the project's resume template, and a part left blank stops the save; `runlist baton --template` only prints it. The Runlist desktop app's Templates editor (not Claude Desktop) saves resume/subagent/agent brief outlines in `runlist.templates.json`; repository baton instructions still apply to handoffs.
- **Brief a sub-agent:** `runlist show <plan> --section "<heading>" --agent-brief` prints a brief outline (Goal, Code map, Already decided, Scope, Checks, Plan section) with that section quoted, stamped with its lines and last commit, and the files it cites listed under Code map; `runlist show --agent-brief` prints it bare. Fill Code map with `path:line` edit sites and pasted excerpts, and Checks with the commands that prove the work.
- **Child draft:** `runlist baton --subagent --template --parent resume-<name>` prints the saved child outline (built-in: Task, State, Next, Evidence, Code map and Boundaries; Code map lists the files and line ranges that mattered, so a replacement starts from them). Fill the draft; its `parent_prompt` travels on save. A launcher can pass `RUNLIST_PARENT_PROMPT` into the child environment instead. Keep full records at durable repo-relative paths with commits and checked results; temporary scratch paths are supplementary. Completed work is a result for the parent to record, not another restart. Repair old links without replacing text: `runlist prompts link <child...> --parent resume-<name>`. Showing or consuming a parent surfaces its pending children without consuming them.
- **1 handoff for 1 piece of work.** `runlist baton --start` finds a handoff already waiting for that name or plan and puts its text at the end of the draft: carry over everything still open, then delete the marked line and all of the old text. Its save command has `--replace`, which archives the old text, keeps the date the work was started and refreshes exactly one pending prompt. If the waiting one (`runlist prompts show <name>`) already carries the current next step, keep it and save nothing. A save also refuses when another name is waiting for the same plan, read from its `plan:` field or its `Plan:` line; use `--separate` only for other work on that plan. Do not consume a prompt merely to replace it.

## Planning projects

Everything below applies when the project uses plans (`runlist plans` shows a dashboard rather than "planning is off").

This repo's plans, reference docs, and saved prompts are managed by the **runlist** CLI (markdown + YAML frontmatter; installed from the `runlist` package). Always drive them through `runlist` — never hand-edit frontmatter, never read prompts with the file tools, follow the project's `promptTracking` policy for prompt commits. The session-start hook reports relevant live state; the recipes below supply command syntax. Read repository-specific plan statuses with `runlist statuses list --type plan`. Use `runlist plans` for a compact plan dashboard, `runlist agent-context` for structured agent orientation, and `runlist briefing` only when the comprehensive view is needed; its output grows with the corpus.

**Workflow contract** — the irreducible verbs at a glance; the sections below expand each one.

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

## Order of operations

1. **Orient** — `runlist plans` for the compact dashboard, or `runlist agent-context` for structured state. Use `runlist briefing` only for the comprehensive view.
2. **Start work on a plan** — `runlist use <plan-file>` marks it `in-session` and prints the plan card. (`runlist set in-session <file>` sets the status without printing.)
3. **Do the work.**
4. **Close it** — pick the status that matches reality (see the decision tree below). Handing off mid-work instead? `runlist baton @<draft-file>` saves the resume prompt first, flips the plan back to `active` (`--status` to override), and prints the exact `git commit` to run. Then bring the plans up to date. Only when baton's output says `Handoff not done yet` (it released an in-session plan that has a `next_step`): update that plan's body, then `runlist baton --done --next-step "<next move>"` (add `--current-state "…"` if that changed) writes the frontmatter and confirms it; it refuses a `next_step` that has not changed, and with nothing pending (slug mode) it exits 1, so skip it. Other plans you touched are ordinary edits: update the body and change status with `runlist set`. A repo's own `templates.prompt.baton` definition wins where it differs.

## The single status verb: `runlist set <status> [<file>]`

One verb handles starting, transitioning, and closing — it writes the new status to frontmatter, validates it against the doc's type, runs lifecycle hooks, fixes refs, and keeps the index in sync. **Never edit a `status:` line by hand** — direct edits skip all of that.

Closure decision tree for a plan:
- Fully shipped → complete `## Closeout` and confirm no deploy is owed, then `runlist set archived <file>` (or `runlist archive <file>` — also moves it + fixes refs).
- Shipped, tail deferred → `runlist set partial <file>` (reference the successor plan in the body).

Add `--note "why"` to any `set`/`archive` to append the reason to `## Version History` in the same call — one tool call instead of status-change + body edit. Example: `runlist set partial x --note "tail tracked in y.md"`.
- Needs more work later → `runlist set active <file>`.
- Stuck on a human decision/input → `runlist set awaiting <file>`.
- Blocked on an external arrival you can't speed up → `runlist set blocked <file>`.

Valid statuses are type-aware and project-specific: `runlist statuses list --type plan`.

## Creating documents

`runlist new <type> <name> [body]` — types: `plan`, `doc`, `prompt` (default `doc`).
- `runlist new plan auth-revamp` → `docs/plans/auth-revamp.md`, created `planned` (`--status <s>` to override; `runlist use` starts it)
- `runlist new doc token-refresh-design` → `docs/token-refresh-design.md`
- Body input modes (all types): `@path` (preferred for multi-line), `-` (stdin), `--message "…"`, or inline (one-liners only).
- Draft a full document with `## ` sections before calling `new`, then pass it as `@path`: those sections become the body instead of being appended to the template outline. A draft opening with `---` frontmatter can supply `current_state`, `next_step`, `surfaces`, and other scaffold fields in the same call; `type` stays fixed by the command.
- Plan body variants (plans only, mutually exclusive with each other and hub scaffolding flags): `--lite`/`--minimal` (Problem → Phases → Version History) and `--audit`/`--findings` (Problem → Findings (ranked) → Suggested order → Open Questions).

**Plan frontmatter field lengths — write them right the first time.** `current_state` is a 2-4 sentence summary (cap 1500 chars); `next_step` is a 1-2 sentence pointer (cap 800). Everything longer goes in the body. Write them with `runlist set <file> --next-step "…" [--current-state "…"]` (no status needed; with one, `runlist set <status> <file> --next-step "…"` writes both in one step), which checks the caps before writing. If a cap warning fires anyway, run `runlist doctor --frontmatter-fix` ONCE (it mechanically moves the overflow into the body) — do not hand-trim, re-run `runlist check` in a loop, or audit other docs' warnings you didn't touch.

## Decisions

`runlist new decision <plan> --question "What must be decided?" @<record-file>` adds one question to the owning plan: a numbered item `<CODE>-Q<n> **<question>?**` at the end of its `## Questions`, with the plan's `question_code:` (given first when it has none). Write the record file first: situation, what exists today with its file and line, and what each answer leaves in place; `--answers "…"` is added to its end. No `D` record or register row is written. Read open questions with `runlist questions [<plan>]`, raise one with `runlist question raise <plan> <n>`, and read existing decision records with `runlist decisions [<plan>]`.

## Guardrails (the guard hook enforces these)

- Git operations including pending prompts follow `promptTracking`: `untracked` warns, `tracked` allows, `local` denies. The guard inspects paths Git would actually include, including broad staging and pathless commits. Merely mentioning a prompt in a commit message is fine.
- ❌ `cat`/Read a `docs/prompts/*.md` → ✅ `runlist use <file>` to consume, `runlist prompts` to survey names, `runlist prompts show a b c` to peek selected bodies. Use `show --all` only with `--limit N`.
- Direct reads warn by default. Repositories can set `guard: { promptReads: 'deny' }` to block reads of existing pending prompts; archived prompts and `runlist prompts show` remain readable.
- ❌ change a `status:` line by hand (Edit, Write, `sed -i`, `perl -pi`) → ✅ `runlist set <status> <file>`. This one is **blocked**, not just warned (config `guard: { deny: false }` for warn-only).

## A folder of repositories

When the session starts in a folder whose `.runlist/workspace.mjs` lists the repositories under it, the hud says so. Each command runs in the member that owns it: pass a path inside a member or `--repo <name>`. Reads with no owner show every member under its name. A write with no owner is refused with the member list. A handoff saved in the folder stays in its `.runlist/prompts/`. `runlist workspace` lists the members. In a reference field, `<member>:<path>` names a document in another member.

## Querying

- `runlist plans` / `runlist plans --status active` / `--status in-session`
- `runlist query --type doc --status active`, `runlist query --keyword <term>` (add `--body` to scan bodies)
- `runlist grep <term>` — "which doc discussed X?" Searches frontmatter + bodies, returns doc cards with line-numbered excerpts. Prefer it over raw grep across docs/.
- `runlist actionable`, `runlist stale`, `runlist health`, `runlist unblocks <file>`
- **Document model.** A hub organizes plans and supporting docs. Older docs and filenames call hubs *runlists*. Coordination, ordered and roadmap hubs are optional shapes. A stage describes when a plan should ship, while status describes progress.
- `runlist hubs` lists live coordination hubs and their next available plans. `runlist hub <hub>` or `runlist hub show <hub>` shows a hub's ranked plans first, then its children, then other live related plans. `runlist hub next <hub>` starts the next available plan. The legacy `runlist lists` and `runlist list` commands support the same subcommands and JSON output.
- A plan can have one `parent_plan` or stand alone. Put other links in `related_plans`. `runlist children <plan>` (alias `child`) lists only live plans that name this parent, with ranked children first. `runlist hub <hub>` also shows plans ranked or linked from elsewhere. `runlist show <plan>` includes children on the card. `runlist plans --tree` shows their ancestry. Set the relationship with `runlist new plan <slug> --parent <plan>` or `runlist parent <plan> <parent>`. Use `runlist parent <plan> --clear` to remove it.
- `runlist new hub <hub>` creates a coordination hub. Add `--hub a,b,c` to create an ordered hub with a `hub:` array and child stubs. The legacy `--runlist a,b,c` flag writes a `runlist:` array, which still works. Preview converting live ordered hubs with `runlist doctor --migrate-hubs` and apply the migration with `runlist doctor --migrate-hubs --apply`.
  ```bash
  runlist new hub auth-revamp --hub extract,rewrite,cleanup
  runlist hub auth-revamp       # → marks the next available child
  runlist hub next auth-revamp  # starts that child and prints its card
  ```
  Use the CLI to keep the ordered array, child `parent_plan:` refs and body order synchronized. Add, remove and reorder accept `--dry-run` and `--json`.
  ```bash
  runlist hub add auth-revamp deploy         # scaffold a bare slug or add an existing plan
  runlist hub reorder auth-revamp deploy --before rewrite
  runlist hub remove auth-revamp cleanup --clear-parent
  ```
- `runlist sync-status` — a hub that rows its children in a table prints each child's status by hand, and `runlist check` now catches it when that word disagrees with the plan's real status (warning when runlist inferred the word from the cell, error when it sits in a `<!--s-->…<!--/s-->` marker). `runlist sync-status` rewrites the drifted rows (`[<hub>...]`, `--dry-run`, `--json`); `--adopt` also wraps managed words in markers. **Never hand-edit a status word in a hub table** — fix the row with this, or change the plan's status with `runlist set`.
- `runlist check` also catches **membership drift** between a hub and its children: a plan claiming `parent_plan: <hub>` that the hub references nowhere warns on the hub, and a plan ranked in a hub's body order (`## Ranked queue` / `## Order of operations`) with no `parent_plan:` warns on the child. `runlist fix-membership [<hub>...] [--dry-run] [--json]` repairs only the mechanical child-side case when exactly one hub already states the relationship; it never writes hub prose, overwrites another parent, or guesses between hubs. `check --fix` and `doctor --apply` include it; bare `doctor` previews it. Orphan hub-side claims and wrong-parent conflicts remain manual.
- Optional **filing** policy (`export const filing = true`, with `{ categoryDepth: 3 }` also supported): `check` warns on missing/multiple/uncategorized homes; `coverage` lists homes and hub:line evidence. A home is a status-bearing table row whose first cell links the plan. Mentions/order lists remain references; a child without its own row can inherit an explicit `parent_plan:` ancestor's home. Categories come from headings or the containing hub's filing category. Scoping retains full evidence; incomplete scans suppress absence findings. Do not assign homes, rewrite rows, enable the policy or retire a custom coverage check without repository authorization. Available in CLI 0.93.0.
- `runlist roadmap` / `runlist roadmaps` — optional hubs that collect other hubs via `related_plans:` and roll progress up recursively; direct plan children are also supported. Set `execution_mode: roadmap` (scaffold `runlist new hub <hub> --roadmap`, or the equivalent `new plan` form). `runlist roadmap <hub>` shows child progress + next-pickup; `runlist roadmap next` opens the first startable plan across them. `runlist check` nudges a coordination hub whose children are themselves hubs toward `execution_mode: roadmap`. A hub does not require a roadmap parent.
- At scale (>50 plans): `runlist modules --sort cleanup` → `runlist module <name>`

## When mutations refuse repo-wide

If `set` / `archive` / `use` / `baton` / `rename` all start failing — especially with a message naming a **transaction manifest** or a file the command never touched — an abandoned mutation transaction is wedging the repo. Recovery sweeps every manifest on each mutation, so one stuck transaction blocks all of them.

```bash
runlist doctor --transactions           # report: status, owner liveness, each file's generation
runlist doctor --transactions --apply   # clear the ones whose files already agree on one generation
```

`--apply` touches no document content; anything ambiguous is reported for manual review rather than guessed at. Don't hand-delete manifests under `.runlist/transactions/` or hand-restore files — that's what this verb is for.

## Audit (operator)

- `runlist misuse` / `runlist misuse --by-rule` — what wrong-moves the guard intercepted across repos.
- `runlist journal` — per-repo CLI invocation log (opt-in).

## Dependency inspection

Use `runlist deps <file> --json` for explicit gate declarations and target diagnostics,
and `runlist unblocks <file> --json` for exact inverse gates. The configured
`dependencyField` (default `depends_on`) is distinct from context references.
Plan fragments stay scoped; decision file/ID references retain linked register
peers. External/deployment prose remains unevaluated. A sole `none: <reason>`
declares no known prerequisites; blank/empty metadata is unreviewed.
Inspect `truncated` and omission counts before drawing absence conclusions.
Neither target resolution, archived status nor a closed decision proves accepted
completion or grants execution permission. Ranked pickup reports gates after
selection and does not change priority or ownership based on them.
