---
description: "Pick up where you left off — load a saved handoff from an earlier session"
when_to_use: "Use when the user says pick up where we left off, where were we, resume my handoff, load my last handoff, or continue from the last session."
allowed-tools: "Bash(runlist:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\":*), Bash(rl:*), Bash(dotmd:*)"
---

If `runlist` cannot run by name, use `sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"` in its place (PowerShell: `& "${CLAUDE_PLUGIN_ROOT}/scripts/runlist.cmd"`).

Resume saved work. The user's `/runlist:pickup` is the request to consume a handoff.

- With a name supplied in the command arguments, run `runlist use <name>`
  directly: naming it is the user's explicit request. Let the CLI resolve the
  name and report any eligibility error.
- Without arguments: run `runlist prompts list --status pending --all` for a
  compact survey of the full pending queue. Only pending prompts are candidates.
  With exactly one pending prompt, consume it with `runlist use <name>` using
  its explicit name.
- Where the project keeps one saved handoff (the startup hint says "1 saved
  handoff"), `runlist use <that name>` is all it takes; leave `subagent-*`
  handoffs to the session that reads them.
- With several pending prompts: list their names from the
  compact survey. Ask which one to resume; never consume the oldest by default.
- When the startup hint or a refusal names handoffs saved in other checkouts of
  the project, ask which one, by branch. A name is enough: `runlist use <name>`.
- A handoff that starts with "This work is on branch …" was saved in another
  worktree. Tell the user where the work is and ask whether to continue there or
  here before changing files.
- With none pending: say there are no pending handoffs. In a project that
  uses plans, point to `runlist plans` for in-flight plans; if it says planning
  is off, there is nothing more to resume.

Never Read prompt files with file tools. Peek only with
`runlist prompts show <name>`; consume only with `runlist use <name>`.
