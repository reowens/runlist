---
description: "See saved handoffs and prompts waiting for a later session, load one, or queue a new one"
when_to_use: "Use when the user asks what handoffs or saved prompts are waiting, wants to look at one without loading it, or wants to queue a reminder for a later session."
allowed-tools: "Bash(runlist prompts:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" prompts:*), Bash(runlist use:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" use:*), Bash(runlist new prompt:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" new prompt:*), Bash(runlist config get:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" config get:*), Bash(runlist config set maxPrompts none), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" config set maxPrompts none)"
---

If `runlist` cannot run by name, use `sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"` in its place (PowerShell: `& "${CLAUDE_PLUGIN_ROOT}/scripts/runlist.cmd"`). With no tool that runs commands, as in claude.ai chat, say that Runlist works in Claude Code and stop.

Run `Bash(runlist prompts list)` to show the saved-prompt queue (pending / archived), then help the user.

Saved prompts (`docs/prompts/*.md` unless the project configured another folder; `runlist config get promptDirectory` says which) are handoff artifacts with a project-selected Git policy. Handle them only through runlist:

- **Consume** (read + archive atomically): `runlist use <file>` — or `runlist use` with no arg for the oldest pending. This is how you "load", "resume", or "open" a prompt. It consumes only inside an agent session; a plain terminal gets the body and the command to run, and the prompt stays pending. **Never `cat` it, Read it with the file tool, or copy its body into chat**. Inspect `runlist config get promptTracking` for Git policy: `untracked` warns, `tracked` allows, `local` denies pending-prompt Git operations. Untracked is not ignored; broad staging can include prompts.
- **Peek / triage** (no archive): `runlist prompts` lists each name, the day it was saved and its plan, which is enough to answer "what is waiting?"; `runlist prompts show a b c` peeks selected bodies in one call. Use `runlist prompts show --all --limit N` for a capped batch. Use these when the user wants to know what's queued without acting on it — never Read the pending files.
- **Queue a new one** (e.g. a resume prompt for the next session): `runlist new prompt <slug> @<draft-file>` (or `-` for stdin, `--message "…"` for one-liners). The next session sees it at SessionStart. `runlist config get maxPrompts` says how many can wait. Past a number above 1, a save archives nothing: it says how many wait and names the oldest, and you archive that one only if the user agrees. With 1, a save archives the last one and names it; with planning off, this refuses while one is waiting, and the next baton archives this one. Tell the user, and change the number with `runlist config set maxPrompts <number|none>` if they want.
- **Too many waiting**: `runlist config set maxPrompts <number>` sets the limit. If more are waiting it lists which would stay and which would be archived; show the user, and add `--archive` only when they agree.
- **Admin**: `runlist prompts archive <file>` sets a prompt aside without consuming it.

To load one later, the user can say "pick up <name>". Tell the user what to say, never a `runlist` command to run: with only the plugin they have no such command, and in a terminal `runlist use` only prints the handoff.

If the user references a specific `docs/prompts/*.md` file — "resume via …", "use this prompt", "load that one" — consume it with `runlist use <file>`. See the **runlist** skill for the full workflow.
