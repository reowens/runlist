# Runlist

Save where you are, and pick it up in your next Claude session.

A long piece of work rarely fits in one session. When you stop, Runlist writes a
short note about where things stand and what comes next, as a Markdown file in
your project. The next session sees that a note is waiting and carries on from it.

## Try it

- "Save where we are." Claude writes the note and saves it. It may ask before it uses
  Runlist or writes the note; allow it, or nothing is saved.
- "Pick up where we left off." In a new session, Claude loads the note and continues.
- "What handoffs are waiting?" Claude lists them without opening one.

The same things have commands: `/runlist:baton` saves, `/runlist:pickup` resumes and
`/runlist:prompts` lists.

Runlist can also manage plans and reference docs kept as Markdown, with statuses,
links that stay correct when files move, and an index. That part is off until you
ask for it: "Set up Runlist planning in this project."

## Install

In Claude Code in a terminal: `/plugin install runlist --marketplace reowens/runlist`

In Claude Desktop's **Code** tab: click **+** next to the prompt box, then **Add
plugins** (or **Plugins**, then **Browse plugins**). Choose **Add marketplace**, enter
`reowens/runlist`, and install **runlist** from the list.

## What you need

Node.js 22 or newer on your computer ([nodejs.org](https://nodejs.org)). Everything
else is in the plugin. If Node.js is missing, Claude tells you and offers to help.

On Windows, also [Git for Windows](https://git-scm.com/downloads/win), because the
plugin's scripts run in its Git Bash. Without it Claude works as usual, but Runlist
does not start by itself.

Runlist works in Claude Code: the terminal, the editor extensions and the desktop
app's Code tab. Start a new session after installing it. It needs a project folder and
a way to run commands, so it does nothing useful in claude.ai chat.

## What it runs

The plugin contains the `runlist` command as readable source, in `cli/`, and starts
it with Node.js at these moments. If you installed `runlist` separately, that copy
(or its older name, `dotmd`) runs instead.

- **When a session, or a subagent, starts, or the folder changes:** it gives
  Claude a few lines about waiting notes, plans in use and how to handle them, and
  makes the `runlist` command available to Claude for that session.
- **When you send a message:** only a message that asks to save or resume gets a hint.
  Other messages are dropped by a small shell check before Runlist starts.
- **Before Claude runs a command, or reads or edits a file:** it checks actions on
  Runlist's own files. It stops Claude from changing a document's status by hand
  (`runlist set` does that and keeps links and history right), and from committing
  notes in a project set to keep them local. It warns when Claude opens a saved note
  directly, or stops that too if your project turns on `guard.promptReads`. It never
  stops anything else. In `runlist.config.mjs`,
  `export const guard = { deny: false }` turns the first stop into a warning, and
  `export const promptTracking = 'tracked'` lifts the second.

## What it stores, and where

Everything stays where Claude is working, which is your own computer unless you start
a cloud session:

- Notes in `docs/prompts/` and a small `runlist.config.mjs`, in your project. Saving
  a note never commits it. In a Git worktree, notes go to the project's main folder,
  so they outlast the worktree. In a project that uses plans or commits its notes,
  they stay in the worktree and are deleted with it unless you commit them. A cloud session's copy of the project is temporary, so
  commit and push the note there if you want to keep it.
- Local working state in `.runlist/`, in your project, which Git ignores.
- Two logs in `~/.claude/logs/`, for finding problems: commands that failed, and
  actions the check above stopped or warned about. They hold the command, the project
  folder, the session id and the error. Note text, and anything that looks like a
  password or key, is removed first. They are never sent anywhere. A log is set
  aside after 30 days or 5 MB, and deleted 30 days after that.

## When it goes online

Runlist has no server, account or analytics. Saving, resuming and planning use no
network. These go online, and only when you ask for them:

- `runlist update` and `runlist install` get Runlist from npm, GitHub or the plugin
  sources of the assistant you name.
- `runlist desktop install` downloads the optional Mac app from GitHub.
- Summaries, and repairs that work out a document's missing status, send that document
  to a model server: Ollama on your own computer, unless you name another.

## Help

Questions, bugs and security reports: [github.com/reowens/runlist/issues](https://github.com/reowens/runlist/issues).
Full documentation: [the Runlist README](https://github.com/reowens/runlist#readme).
MIT license.
