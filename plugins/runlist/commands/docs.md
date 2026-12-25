---
description: "Browse and manage your reference docs: list, create, search, check, archive"
when_to_use: "Use when the user asks about reference docs, ADRs, RFCs or design docs: finding, creating, checking or archiving one."
allowed-tools: "Bash(runlist context:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" context:*), Bash(runlist query:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" query:*), Bash(runlist list:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" list:*), Bash(runlist new doc:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" new doc:*), Bash(runlist set:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" set:*), Bash(runlist archive:*), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" archive:*), Bash(runlist doctor --apply), Bash(sh \"${CLAUDE_PLUGIN_ROOT}/scripts/runlist\" doctor --apply)"
---

If `runlist` cannot run by name, use `sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"` in its place (PowerShell: `& "${CLAUDE_PLUGIN_ROOT}/scripts/runlist.cmd"`). With no tool that runs commands, as in claude.ai chat, say that Runlist works in Claude Code and stop.

Run `Bash(runlist context)` for an LLM-oriented briefing across all document types, then help the user. If it says planning is off, relay that line and stop: the project uses runlist for handoffs only (`/runlist:baton`, `/runlist:pickup`), and `runlist setup` turns planning on when the user wants it — run it only if they ask.

Common doc commands: `runlist query [filters]`, `runlist list`, `runlist new doc <name>`, `runlist set <status> <file>`, `runlist archive <file>`, `runlist doctor --apply` (auto-fix refs/lint/dates/index). See the **runlist** skill for the full workflow and guardrails (don't hand-edit `status:`, inspect prompts through runlist, follow the project's `promptTracking` policy).
