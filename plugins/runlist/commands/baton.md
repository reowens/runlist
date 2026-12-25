---
description: "Save where you are so the next session can pick it up (a “baton”). /runlist:pickup is the other half."
when_to_use: "Use when the user says baton (“baton this”, “baton now”, “baton those items”), save where we are, save a resume, hand off, wrap up, or pick it up next time, or when context is getting tight."
allowed-tools: "Bash(runlist baton:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" baton:*), Bash(runlist prompts:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" prompts:*), Bash(runlist plans:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" plans:*), Bash(runlist set:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" set:*), Bash(runlist config get:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" config get:*), Bash(runlist setup --handoffs:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" setup --handoffs:*), Bash(git commit:*), Read(//**/runlist-draft-*/handoff.md), Edit(//**/runlist-draft-*/handoff.md), Edit(docs/plans/**)"
---

If `runlist` cannot run by name, use `sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"` in its place (PowerShell: `& "${CLAUDE_PLUGIN_ROOT}/scripts/runlist.cmd"`). With no tool that runs commands, as in claude.ai chat, say that Runlist works in Claude Code and stop.

Save a resume prompt for the work in flight (and, in a project that uses plans, bring the plans up to date). The user's `/runlist:baton` (or "baton", "save where we are", "hand off", "pick it up next time") is the request. The next session loads it with `/runlist:pickup`. If the repo defines baton (`templates.prompt.baton` in its runlist config, printed by the hook when the user asks for a baton), that definition wins wherever it differs from the steps below.

1. **Start the draft.** Run this by itself:

   ```bash
   runlist baton --start <slug>         # saves as resume-<slug>, touches NOTHING else
   ```

   This is the usual case, and the only one when the project has no runlist config yet or `runlist plans` says planning is off. Nothing is saved yet: it writes a draft file from the project's template, with any handoff already waiting for that work at the end, and prints the command that saves it.

   Pick the slug yourself: a few words naming the work (`checkout-totals`); never ask the user to name it. In a Git repository with no runlist config, this first baton also writes a handoffs-only `runlist.config.mjs` and keeps prompts in `docs/prompts/`, first moving any an older runlist saved in a root `prompts/`; relay what baton prints about that. Such a project keeps one saved handoff: the next baton archives the last one and names it. If baton refuses because another open session saved the waiting one, or because several are waiting, ask the user which to keep before `--replace` or archiving any. In a folder without Git baton refuses until the user confirms the folder: ask "Save your place in <folder>?" once, and on a yes run `runlist setup --handoffs --yes` there. The user saying "save a resume prompt for this" does NOT require a plan — slug mode exists precisely for that.

   **Only in a project that uses plans**, the draft can be for a plan, with its path and next step filled in:

   ```bash
   runlist baton --start                # this session owns an in-session plan
   runlist baton --start <plan-file>    # when baton can't tell which plan is yours
   ```

2. **Fill it in** with the Read and Edit (or Write) tools. Every part needs something; write None where there is nothing to say. Keep it to what the next session needs: the exact next move first, decisions, gotchas and relevant file paths, NOT a recap. If the text of an older handoff is at the end, carry over everything still open, then delete the marked line and all of the old text.

3. **Run the save command it printed.** Baton refuses, and says which part, while something is blank or the older text is still there. In a project that uses plans, saving a plan's handoff flips the plan in-session → active and prints the exact commit. Add to that command when the plan's reality changed (plan mode only):
   - `--status paused|awaiting|partial|blocked` — when the plan's reality changed; default `active` is right for plain "work continues".
   - `--note "why"` — records the reason in `## Version History` in the same call.

   A save also refuses when a handoff for the same plan is waiting under another name. For the same work, carry over what is still open and save with `--replace`, as the refusal shows; for other work on that plan, add `--separate` (a project that keeps one saved handoff refuses it). If the waiting one (`runlist prompts show <name>`) is already current, keep it and save nothing. Never consume a prompt merely to replace it.

4. **Finish the handoff only if baton asks** (plan handoffs only). Read baton's output. If it says `Handoff not done yet` (it released an in-session plan that has a `next_step`), update that plan's body, then run:

   ```bash
   runlist baton --done --next-step "<next move>" [--current-state "<where it stands>"]
   ```

   Add `<plan-file>` after `--done` when running from another session. The command writes the fields (creating a missing key) and refuses a `next_step` that still reads as it did when the prompt was saved. Each value is one line; `--dry-run` previews the write. If baton did not say that (slug mode, or no `next_step`), skip `--done`: it has nothing to confirm and exits with an error. The prompt is saved first, so a stop between the steps loses nothing.

   Any other plan this session touched is a separate, ordinary update: edit its body and change its status with `runlist set <status> <plan-file>` (`--note "why"` records the reason). `--done` applies only to the plan baton just released.

5. **Commit and report.** If baton printed a commit command, run it once the plans are updated, with the other plans you updated named too. Tell the user the prompt name baton printed; it is the last line of the output. To come back, they say "pick up where we left off" in a new session. Tell the user what to say, never a `runlist` command to run: with only the plugin they have no such command, and in a terminal `runlist use` only prints the handoff. Do not pipe baton through `tail`, `head` or `grep`.

   **In a cloud session** (`CLAUDE_CODE_REMOTE` is `true`) the project is a temporary copy, so a handoff that is not both committed and pushed is lost with it. Tell the user that and offer to do both: commit `runlist.config.mjs` and the saved prompt by name, on a branch, and push that branch. Do it once they agree, or if they already asked you to push. Then tell them which branch the next session has to start from. This is the exception to leaving `untracked` prompts out of commits. If `promptTracking` is `local`, the commit is refused: say so, and let the user choose whether to change it.

**Do NOT:**
- run `runlist use` (that *consumes* prompts / *starts* plans — the wrong direction during a handoff; running it on your own freshly saved prompt destroys the handoff),
- add the generated index to the baton commit; follow `runlist config get promptTracking` for prompt Git operations (the printed hint covers the plan only),
- paste the resume text into chat for copy-paste; the next session's `runlist hud` tells it about the saved prompt.

## Subagents (only when you are a delegated agent)

Delegated agents use `runlist baton --subagent <task-slug> @<draft-file>`,
which saves `subagent-<task-slug>`. Under a parent-owned plan, choose a distinct
task slug that does not resolve to a plan; do not release the parent's claim.
A child owning a dedicated plan can pass `<plan-file>` with `--subagent`.
Add `--parent resume-<session-name>` to link the child beneath its parent's
prompt in `runlist prompts`; the parent may be saved later.
Start its draft with `runlist baton --subagent --template --parent resume-<session-name>`.
Write it as `handoff.md` in a new temporary folder named `runlist-draft-<task-slug>`:
this command may write drafts there without asking.
Fill Task, State, Next, Evidence and Boundaries. The draft carries its parent;
a launcher may instead pass `RUNLIST_PARENT_PROMPT` into the child environment.
State completed work as a result for the parent to record, with commits and
verified checks. Keep full records at durable repo-relative paths; scratch
files are supplementary. Link an old child without replacing its text with
`runlist prompts link <child> --parent resume-<session-name>`.
Parent-session batons default to `resume-*`. Existing prompts keep their names.
Matching prefixes are kept once and conflicting prefixes are refused;
`--subagent --replace` refuses a parent-prefixed pending prompt.
