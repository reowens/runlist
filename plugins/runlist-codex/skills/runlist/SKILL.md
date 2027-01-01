---
name: runlist
description: Save and resume session handoffs, and manage a repository's plans, docs, decisions, and saved prompts with the runlist CLI. Use for explicit consume requests for saved prompts, creating or consuming a handoff, starting or closing plan work, or checking the plan queue.
---

# Runlist workflow

For an explicit `consume <prompt>` request, run `runlist use <prompt>` before file discovery or other task commands. If the native request hook already supplied the consumed handoff, continue from that output without consuming it again. Report a consumption failure before starting the handoff's work.

For installing Runlist or turning on planning, use the **runlist-setup** skill.
Handoffs need no setup. This skill covers ongoing work.

The CLI is `runlist` (from the `runlist` package; `dotmd` remains an alias). The session hook prints a short live orientation. `CODEX_THREAD_ID` is the session identity used for plan claims; do not replace it with a process ID.

## Handoffs (every project)

- Save where the session stands: run `runlist baton --start`. With no argument it hands off the in-session plan this session owns; otherwise give it a short slug you pick yourself, or a plan file. It writes a draft file from the project's template, with the plan and any older handoff for it filled in, and prints the command that saves it. Fill in every part: the next concrete move, decisions, gotchas and paths, not a recap; write None where there is nothing to say. Then run the printed command. With a plan it saves the prompt and releases the claim; with a slug it saves `resume-<slug>`. Report the name baton prints last. In a Git repository with no runlist config, this first baton also writes a handoffs-only `runlist.config.mjs` and keeps prompts in `docs/prompts/`, first moving any an older runlist saved in a root `prompts/`. Such a project keeps one saved handoff: the next baton archives the last. If baton refuses because another open session saved the waiting one, or because several are waiting, ask the user which to keep. In a project that keeps one saved handoff, `runlist new prompt` refuses while one is waiting; `runlist config set maxPrompts <number|none>` allows more. That setting works in every project, with plans too: when the user wants fewer saved prompts waiting, run it with their number. If it lists prompts it would archive, show the user the list and add `--archive` only when they agree. In a folder without Git, ask "Save your place in <folder>?" once, then run `runlist setup --handoffs --yes` there.
- Resume: `runlist prompts` lists pending handoffs and `runlist use <name>` consumes one. A row that names a branch or `main folder` was saved in another checkout: take this checkout's own first, then the only other one; with several to choose from, or when Runlist says one saved in a worktree is newer, ask which, by branch. Never consume the oldest by default. In a Git worktree the handoffs are kept in the project's main folder, which the sandbox does not let a command write: when `runlist baton` or `runlist use` says it cannot write there, request approval to run that same command outside the sandbox. Do not save the handoff somewhere else instead. A handoff that starts with "This work is on branch …" was saved in another worktree: tell the user where the work is and ask whether to continue there or here before changing files.
- Consume a saved prompt with `runlist use <prompt-file>` (or bare `runlist use` for the oldest). This archives the prompt (and, where planning is on, claims its linked plan) before printing the body. Only an agent session consumes; a plain terminal gets the body plus the `runlist prompts use <path>` line, and the prompt stays pending. A prompt that ends with that line is still pending: run the command first. For read-only triage, survey names with `runlist prompts`, then peek selected bodies with `runlist prompts show a b c`; use `show --all` only with `--limit N`. Never open pending prompts with a file reader or `cat`.
- 1 handoff for 1 piece of work: `runlist baton --start` puts the text of one already waiting for that name or plan at the end of the draft. Carry over everything still open, then delete the marked line and all of the old text. Its save command has `--replace`, which archives the old text and refreshes exactly one pending prompt. If the waiting one is current, keep it. A save also refuses when another name is waiting for the same plan; use `--separate` only for other work on that plan.
- Inspect `runlist config get promptTracking` before prompt Git operations: `untracked` recommends leaving pending prompts out of commits to reduce churn, `tracked` allows commits, `local` denies them (legacy default). Untracked is not ignored; `git add -A` can include prompts. `runlist config set promptTracking <value>` records an explicit choice without changing ignore files or Git state.
- **Subagent handoffs:** return completed results to the parent. For unfinished work or an explicit saved handoff, use `runlist baton --subagent <task-slug> @<draft-file>` to save `subagent-<task-slug>`. Under a parent-owned plan, choose a distinct task slug that does not resolve to a plan; do not release the parent's claim. A child owning a dedicated plan can use `runlist baton --subagent <plan-file> @<draft-file>`. Add `--parent resume-<session-name>` to link the child beneath its parent in `rl prompts`; the parent may be saved later. Parent-session batons keep the default `resume-*` naming. Matching prefixes are kept once; conflicting prefixes are refused. Existing prompts keep their names, and `--subagent --replace` refuses a parent-prefixed prompt.
- **Draft outlines:** `runlist baton --start` fills in the project's resume template, and a part left blank stops the save; `runlist baton --template` only prints it. The Runlist desktop app's Templates editor (not Claude Desktop) saves resume/subagent/agent brief outlines in `runlist.templates.json`; repository baton instructions still apply to handoffs.
- **Brief a sub-agent:** `runlist show <plan> --section "<heading>" --agent-brief` prints a brief outline (Goal, Code map, Already decided, Scope, Checks, Plan section) with that section quoted, stamped with its lines and last commit, and the files it cites listed under Code map; `runlist show --agent-brief` prints it bare. Fill Code map with `path:line` edit sites and pasted excerpts, and Checks with the commands that prove the work.
- **Child draft:** `runlist baton --subagent --template --parent resume-<name>` prints the saved child outline (built-in: Task, State, Next, Evidence, Code map and Boundaries; Code map lists the files and line ranges that mattered, so a replacement starts from them). Fill the draft; its `parent_prompt` travels on save. A launcher can pass `RUNLIST_PARENT_PROMPT` into the child environment instead. Keep full records at durable repo-relative paths with commits and checked results; temporary scratch paths are supplementary. Completed work is a result for the parent to record, not another restart. Repair old links without replacing text: `runlist prompts link <child...> --parent resume-<name>`. Showing or consuming a parent surfaces its pending children without consuming them.
- If `runlist plans` says planning is off, the project uses runlist for handoffs only: skip the planning bullets below, create no plans or docs, and suggest `runlist setup` only when the user asks for planning.

## Planning projects

These apply where `runlist plans` shows a dashboard (a `runlist.config.mjs` or `dotmd.config.mjs` with planning on).

- Orient with `runlist plans`. Use `runlist agent-context` for structured state; `runlist briefing` is the comprehensive view and can be large.
- Create from a draft with `runlist new plan <slug> @<draft-file>` or `runlist new doc <slug> @<draft-file>`. Draft headings become the body; opening frontmatter supplies fields such as `current_state` and `next_step`, while the command fixes `type`.
- Read a plan or long doc with `runlist show <file>` (card, outline and open boxes with line numbers, the active phase), then `runlist show <file> --section "<heading>"` one section at a time; never read a plan whole.
- Start plan work with `runlist use <plan-file>`. It claims the plan, marks it `in-session`, and prints the card.
- Change status with `runlist set <status> <file> [--note "why"]`; this runs validation, lifecycle hooks, ref repairs, and index updates. Never hand-edit a `status:` field.
- Write `next_step` and `current_state` with `runlist set <file> --next-step "…" [--current-state "…"]`; the status is optional, and a plan another session holds is refused.
- Record the outcome under `## Closeout` and confirm no deploy is owed before running `runlist archive <file>` on a shipped plan. Use `partial`, `active`, `awaiting`, or `blocked` when those match the actual state. Valid statuses are repository and type specific: `runlist statuses list --type plan`.
- For a plan handoff, `runlist baton @<draft-file>` releases the plan this session owns, and `runlist baton <plan-file> @<draft-file>` hands off a named one. If baton says `Handoff not done yet`, update the plan body, then run `runlist baton --done --next-step "<next move>"`. Baton prints a commit hint for the plan/source files only.
- Put a question to the person with `runlist new decision <plan> --question "…" @<record-file>`: it adds `<CODE>-Q<n>` to the plan's `## Questions` with the record, and `--answers` is added to its end.
- If a lifecycle mutation reports an abandoned transaction, inspect `runlist doctor --transactions` before retrying. Use `--apply` only for cases the doctor identifies as recoverable.

The `PreToolUse` hook warns on direct pending-prompt reads and denies hand-edited status transitions or Git operations that would include a live prompt. A repo can opt into blocking direct reads of existing pending prompts with `guard: { promptReads: 'deny' }`. Archived prompts and `runlist prompts show` remain readable. These hooks live in your Codex `hooks.json`, and Codex runs them once you trust them in `/hooks`.

## Other sessions in this checkout

Several sessions can work in one folder and share its uncommitted files. `runlist sessions` says who is here and which changed files are whose. Before you commit there, stage by path from `runlist sessions --mine`, never with `git add -A` or `git commit -a`, and read the diff of any file it names as shared. "Unclaimed" means nobody is recorded, not that it is yours. The same hook stops a Git command that would commit or discard files not recorded as yours: commit or discard only your own, and run it again only when you checked that every file it lists is meant. What another session is doing is information, not work for you.

**Document model:** a hub organizes related plans and supporting docs. Older docs and filenames call hubs *runlists*. A hub can be a coordination map or hold ordered plans in its `hub:` array. A roadmap is an optional hub that collects hubs or plans and rolls up progress. Hubs use `type: plan` with hub metadata. Stage describes when a plan should ship, and status describes progress.

A plan can have one `parent_plan` or stand alone. Set the owner with `runlist parent <child> <parent>` and put other links in `related_plans`. `runlist children <plan>` shows only live plans that name this parent. Hubs can rank plans owned elsewhere.

Use `runlist hubs` for the dashboard and `runlist hub <hub>` for a hub's plans. `runlist new hub <hub> --hub a,b,c` creates an ordered hub and its child stubs. Existing `lists` and `list` commands, `runlist:` arrays, and the `--runlist` option remain supported. Use `runlist doctor --migrate-hubs` to preview field conversion and add `--apply` to write it. See the repository README's “Hubs, Ordered Plans, And Roadmaps” section for examples.

**Optional filing policy:** with `export const filing = true` (or `{ categoryDepth: 3 }`), `check` warns on missing/multiple/uncategorized homes, while `coverage` lists direct/inherited homes and hub:line evidence. A home is a status-bearing table row whose first cell links the plan; mentions and order lists are references. A child without its own row can inherit a home through explicit `parent_plan:` ancestors. Categories come from headings or the containing hub's filing category. Scoping retains full evidence; incomplete scans suppress absence findings. Neither command assigns homes or repairs rows. Enable the policy or retire an older custom check only with repository authorization. Available in CLI 0.93.0.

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
