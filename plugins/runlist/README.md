# Runlist

Save where you are, and pick it up in your next Claude session.

A long piece of work rarely fits in one session. When you stop, Runlist writes a
short note about where things stand and what comes next, as a Markdown file in
your project. The next session sees that a note is waiting and carries on from it.

## Try it

- "Save where we are." Claude writes the note and saves it. It may ask before it uses
  Runlist, or before it writes a draft in a temporary folder; allow it, or nothing is
  saved.
- "Pick up where we left off." In a new session, Claude loads the note and continues.
- "What handoffs are waiting?" Claude lists them, and they stay waiting.

The same things have commands: `/runlist:baton` saves, `/runlist:pickup` resumes and
`/runlist:prompts` lists.

Runlist can also manage plans and reference docs kept as Markdown, with statuses,
links that stay correct when files move, and an index. That part is off until you
ask for it: "Set up Runlist planning in this project."

## Install

You need [Node.js](https://nodejs.org) 22 or newer. Your project does not have to use
Git: without it, Claude asks once whether to save in that folder.

In Claude Code in a terminal: `/plugin install runlist --marketplace reowens/runlist`

In Claude Desktop's **Code** tab: click **+** next to the prompt box, then **Add
plugins** (or **Plugins**, then **Browse plugins**). Choose **Add marketplace**, enter
`reowens/runlist`, and install **runlist** from the list.

Start a new session, then type `/runlist:`. If the menu shows Runlist's commands,
such as `/runlist:baton`, it is installed. After a save, the output says
"Saved your place" and the note is in `docs/prompts/`. Runlist shows you nothing when
a session starts: it tells Claude about a waiting note, not you.

## Do you need it?

To go back to the same conversation on the same computer, `claude --continue` and
`claude --resume` are enough. Claude Code's memory keeps what Claude finds useful, or
what you ask it to remember, in your home folder. Runlist is for starting a new
conversation from one note about this piece of work, with the next step in it: a file
in your project that you can read, correct and share.

## What you need

Node.js 22 or newer on your computer ([nodejs.org](https://nodejs.org)). Everything
else is in the plugin. If Node.js is missing, Claude tells you and offers to help.

On Windows, also [Git for Windows](https://git-scm.com/downloads/win), because the
plugin's scripts run in its Git Bash. Without it Claude works as usual, but Runlist
does not start by itself.

Runlist works in Claude Code: the terminal, the editor extensions and the desktop
app's Code tab. It needs a project folder and a way to run commands, so it does not
work in claude.ai chat. It has not been tested in Cowork. For cloud sessions and your
phone, see [Where Runlist works](https://github.com/reowens/runlist#where-runlist-works).

## What it runs

The plugin contains the `runlist` command as readable source, in `cli/`, and starts
it with Node.js at these moments. If you installed `runlist` separately, that copy
(or its older name, `dotmd`) runs instead.

- **When a session, or a subagent, starts, or the folder changes:** it gives
  Claude a few lines about waiting notes, plans in use and how to handle them, and
  makes the `runlist` command available to Claude for that session.
- **When you send a message:** only a message that asks to save or resume gets a hint.
  A small shell check drops most other messages before Runlist starts.
- **Before Claude runs a command, or reads or edits a file:** it checks whether the
  action touches this project's Runlist files, and in a project that uses Runlist it
  notes the names of files Claude changes, so sessions sharing a folder can tell their
  changes apart. To say whose a file is, it asks Git what is uncommitted and Claude Code,
  with `claude agents`, which sessions are open. In other projects, most actions stop at the shell check.

That last check can stop four things, and nothing else:

- **Changing the status at the top of a Runlist document by hand.** `runlist set` does
  that and keeps links and history right. A command that edits such a file in place
  and mentions "status" is also stopped when Runlist cannot tell what it would change.
  To get a warning instead: `export const guard = { deny: false }`.
- **Adding a waiting note to Git, or committing it,** in a project set to keep notes
  local, or with an older settings file that does not say. New projects get a warning
  instead. To allow it: `export const promptTracking = 'tracked'`.
- **Opening a waiting note directly,** only if the project sets
  `guard = { promptReads: 'deny' }`. Otherwise it warns.
- **Committing or discarding changes that may be another session's,** when several
  sessions share the folder, as with `git add -A` or `git stash`. It lists the files, and
  the same command run again within 10 minutes goes through. Opening a file that another
  session has changed and not committed, or in a folder it said it is changing, adds a
  line that says so, and never stops. To turn both off: `export const guard = { sessions: false }`.

Those settings go in `runlist.config.mjs`. Setting `RUNLIST_GUARD=0` in your
environment turns the whole check off, and the noting of file names with it. If it warns
about or stops the same thing 3 times in a week in one project, Claude is reminded of the
right command when a session starts. Messages about other sessions' files do not count.

While Claude follows one of the plugin's commands, it may run the `runlist` commands
it needs without asking you. Saving also lets it write its draft, edit files in
`docs/plans/` and run `git commit`.

### Projects you do not trust

`runlist.config.mjs` is a program, not only a list of settings. Runlist looks for it in
the current folder and every folder above, and runs it with your own access to your
computer. That happens whenever Runlist starts at the moments above, without asking,
and with almost every `runlist` command. The same goes for the other names Runlist accepts: `.runlist.config.mjs`,
`runlist.config.js`, `dotmd.config.mjs`, `.dotmd.config.mjs`, `dotmd.config.js` and
`.runlist/workspace.mjs`.

So in a project from someone you do not trust, read those files before you start
Claude there, or turn the plugin off first: `claude plugin disable runlist@runlist`.

## What it stores, and where

Everything stays where Claude is working, which is your own computer unless you start
a cloud session:

- Notes in `docs/prompts/` and a small `runlist.config.mjs`, in your project. Saving
  a note never commits it. In a Git worktree, notes go to the project's main folder,
  so they outlast the worktree. In a project that uses plans or commits its notes,
  they stay in the worktree and are deleted with it unless you commit them.
- In a cloud session, that project is a temporary copy. Commit
  `runlist.config.mjs` and `docs/prompts/` **and push the branch** before you leave,
  or the note is lost with the copy. Start the next session from that branch.
- Local working state in `.runlist/`, in your project, which Git ignores. It includes
  the names of the files each Claude session edits, words in its commands that look
  like a file name, times and the session id, so `runlist sessions` can say whose
  uncommitted changes are whose. It also includes folders a session said it is changing,
  which are removed about a day later, which files that session was told about,
  and for a stopped command a fingerprint to recognize it if it is run again. The command
  itself is never kept. A session's list is removed 14 days after it was last used, the next time that
  command runs, unless a file on it is still uncommitted.
- The draft Claude fills in before a save, in `.runlist/drafts/`, or in your computer's
  temporary folder before the first save and in some worktrees. Saving removes it. One
  that is never saved is removed from `.runlist/drafts/` after 14 days, the next time a
  draft is started. In the temporary folder it stays until your computer clears it.
- Two logs in `~/.claude/logs/`, for finding problems: commands that failed, and
  actions the check above stopped or warned about. They hold the command, the project
  folder, the session id and the error, so file names and search words can be in them.
  Note text, and anything that looks like a password or key, is removed first. A log is
  set aside after 30 days or at 5 MB, and deleted 30 days later, the next time that log is used. `RUNLIST_ERROR_LOG_DIR` moves both.
- Only when you use these, in your home folder. `runlist install codex` writes
  `plugins/runlist-codex/`, `.agents/plugins/marketplace.json` and hooks in
  `.codex/hooks.json`. `runlist install opencode` writes one file, `runlist.js`, in
  OpenCode's settings folder. Settings for summaries are in `.runlist/`, and for search
  in `runlist app`, in `.config/runlist/`. The Mac app installs like any other app.
- In a project that uses plans, your plans and docs, in `docs/` unless you chose
  another folder.

## When it goes online

Runlist has no server, account or analytics. Saving, resuming and planning use no
network. These go online, and only when you ask for them:

- `runlist update` and `runlist install` get Runlist from npm, GitHub or the plugin
  sources of the assistant you name.
- `runlist desktop install` downloads the optional Mac app from GitHub.
- Summaries, and repairs that work out a document's missing status, send that document
  to a model server: Ollama on your own computer, unless you name another.
- `runlist ship`, for people who publish npm packages, commits and runs `npm version`.
  That goes online if your project's own scripts push or publish.

`runlist app` opens a page for browsing your documents. It runs on your own computer
and other computers cannot reach it.

## Privacy

The people who make Runlist receive nothing from it. It reads its own files and
settings in your project, its logs, each message you send, to see if you asked to save
or resume, and the details of each action it checks. It does not keep your messages,
and it does not read Claude's memory or saved conversations. If you also use Codex, it
can look at the names and times of Codex's session files, without opening them.

What it keeps, where and for how long is under
[What it stores, and where](#what-it-stores-and-where). When it sends anything is under
[When it goes online](#when-it-goes-online). To delete what it keeps, delete those files.

## Uninstall

In a terminal:

```bash
claude plugin uninstall runlist@runlist
claude plugin marketplace remove runlist
```

In the Code tab: click **+**, then **Plugins**, then **Manage plugins**. If you also
installed the npm copy, run `npm uninstall -g runlist`. If you added Runlist to your
claude.ai account, turn it off at
[claude.ai/customize/plugins](https://claude.ai/customize/plugins) too.

Your notes in `docs/prompts/`, `runlist.config.mjs` and `.runlist/` stay in each
project, and the two logs stay in `~/.claude/logs/`, until you delete them. The
[full list](https://github.com/reowens/runlist#uninstall) also covers Codex and
OpenCode.

## Help

- **Nothing seems to happen.** That is normal until you save. Type `/runlist:` in a new
  session to see that the commands are there.
- **Claude says Node.js is missing or too old.** Install version 22 or newer, then quit
  Claude completely and open it again.
- **Claude asks for permission.** It asks before using Runlist. If you say no, nothing
  is saved.
- **Several notes are waiting.** Ask "What handoffs are waiting?" and say which you want.

Questions and bugs: [github.com/reowens/runlist/issues](https://github.com/reowens/runlist/issues).
Security problems: [report them privately](https://github.com/reowens/runlist/security/advisories/new), not in an issue.
Full documentation: [the Runlist README](https://github.com/reowens/runlist#readme).
MIT license.
