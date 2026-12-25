---
description: "Pick up where you left off — load a saved handoff from an earlier session"
when_to_use: "Use when the user says pick up where we left off, where were we, resume my handoff, load my last handoff, or continue from the last session."
allowed-tools: "Bash(runlist prompts:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" prompts:*), Bash(runlist use:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" use:*), Bash(runlist plans:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" plans:*)"
---

If `runlist` cannot run by name, use `sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"` in its place (PowerShell: `& "${CLAUDE_PLUGIN_ROOT}/scripts/runlist.cmd"`). With no tool that runs commands, as in claude.ai chat, say that Runlist works in Claude Code and stop.

Resume saved work. The user's `/runlist:pickup` is the request to consume a handoff.

- With a name supplied in the command arguments, run `runlist use <name>`
  directly: naming it is the user's explicit request. Let the CLI resolve the
  name and report any eligibility error.
- Without arguments: run `runlist prompts` for a compact survey of the queue.
  Only `[PENDING]` prompts are candidates. A row that names a branch, `a worktree
  without a branch` or `main folder` was saved in another checkout of the project;
  the others are this checkout's own.
  - One of its own pending: consume it with `runlist use <name>`. In the
    project's main folder, `runlist prompts` says so when one saved in a worktree
    is newer: name both, with the branch, and ask which one.
  - None of its own, and one saved elsewhere: consume that one the same way.
- Where the startup hint says "1 saved handoff" and nothing of a newer one, `runlist use <that name>` is all it takes; leave `subagent-*`
  handoffs to the session that reads them.
- With several of its own, or none of its own and several elsewhere: list their
  names from the survey, with the branch each names. Ask which one to resume; never consume the oldest by default.
- A handoff that starts with "This work is on branch …" was saved in another
  worktree. Tell the user where the work is and ask whether to continue there or
  here before changing files.
- With none pending: say there are no pending handoffs. In a project that
  uses plans, point to `runlist plans` for in-flight plans; if it says planning
  is off, there is nothing more to resume.

Never Read prompt files with file tools. Peek only with
`runlist prompts show <name>`; consume only with `runlist use <name>`.

In a cloud session (`CLAUDE_CODE_REMOTE` is `true`), a handoff is there only if it
was committed and pushed, on the branch this session started from. If none is
pending, say so. Picking one up moves it to the archive folder; commit and push
that move with the work, or the handoff shows as waiting again.
