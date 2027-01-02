# runlist

Save where you are, and pick it up in your next Claude session.

When you stop, Claude writes a short note about where things stand and what comes
next. In a new session, say "pick up where we left off" and Claude carries on from
it instead of starting from a blank page. The note is a Markdown file in your
project, and Runlist does not send it anywhere.

Runlist can also manage the plans, decisions and docs you keep as Markdown:
statuses, links that stay correct when files move, checks and an index. That part
is off until you ask for it.

It needs Node.js 22 or newer and runs on Mac, Windows and Linux. (It was called
dotmd before.)
On Windows, the Claude Code plugin also needs [Git for Windows](https://git-scm.com/downloads/win).

## Do you need it?

Claude Code can already carry on by itself, and often that is enough:

- **To go back to the same conversation on the same computer,** run
  `claude --continue` for the last one in that folder, or `claude --resume` to
  choose. The conversation comes back (a very long one comes back partly as a
  summary). Claude Code keeps conversations for
  [30 days](https://code.claude.com/docs/en/sessions) unless you change that.
- **To have Claude remember preferences, decisions and ongoing work,** use its
  [memory](https://code.claude.com/docs/en/memory). It is on by default. Claude
  saves what it thinks will be useful, and anything you ask it to remember, in your
  home folder on that computer.

Runlist is for starting a new conversation that knows where the work stands. You
ask for one note about this piece of work, with the next step in it. It is a file
in the project: you can read it and correct it, it does not expire, and Git can take
it to another computer or another person. It holds only what was written down, not
the conversation.

## Handoffs in 3 steps

A saved note is called a *handoff*; the command that saves one is `baton`.
There is no setup step.

1. **Install the plugin** (once).

   In a terminal:

   ```bash
   claude plugin marketplace add reowens/runlist
   claude plugin install runlist@runlist
   ```

   Or in Claude Desktop's **Code** tab: click **+** next to the prompt box, then **Add
   plugins** (or **Plugins**, then **Browse plugins**). Choose **Add marketplace**,
   enter `reowens/runlist`, and install **runlist** from the list.

   Then start a new session, or run `/reload-plugins` in one that is already open.
   The plugin brings its own copy of `runlist`; it needs [Node.js](https://nodejs.org)
   22 or newer, and says so when a session starts without it. To run
   `runlist` in your own terminal as well, use `npm install -g runlist@latest`. A copy
   installed that way is the one Claude uses too.

   One install covers every project on this computer, in terminal sessions, Claude
   Desktop's **Code** tab (local sessions) and VS Code. Installing with
   `--scope project` or `--scope local` covers only that project.

   The `claude` command comes with the Claude Code CLI
   ([install it](https://code.claude.com/docs/en/setup)). If it is missing,
   `npx runlist@latest install claude` prints these same commands and where to get it.
   The plugin browser is not available in cloud or WSL sessions; for those, see
   [Where Runlist works](#where-runlist-works).
2. **Stop with a handoff.** In a Claude Code session in your project's folder
   (terminal or Desktop's Code tab), say "baton" or "save where we
   are", or type `/runlist:baton`. Claude may ask before it uses Runlist, or before
   it writes a draft in a temporary folder; allow it. The folder does not have to use
   Git: without it, Claude asks once whether to save there. The first handoff in a project also writes a small
   `runlist.config.mjs`. Runlist keeps one saved place in `docs/prompts/`: saving
   again replaces it and archives the old one.
3. **Pick it up next time.** In a new session, type `/runlist:pickup` or say "pick up
   where we left off".

### Check that it works

- **After installing,** type `/runlist:` in a new session. The menu shows Runlist's
  commands, such as `/runlist:baton`. In a terminal,
  `claude plugin list` shows `runlist@runlist` with `Status: ✔ enabled`.
- **When a session starts,** you see nothing new. Runlist tells Claude about a
  waiting note, not you.
- **After you save,** the command Claude ran prints this, and the note is in
  `docs/prompts/`:

  ```text
  Saved your place: checkout-totals
  Next time, say "pick up where we left off" in this folder.
  ```

- **To see what is waiting,** ask "What handoffs are waiting?" Claude runs
  `runlist prompts`, which prints:

  ```text
  1 handoff waiting

  TODAY
    resume-checkout-totals
  ```

### What to commit

After the first handoff, `git status` shows `runlist.config.mjs` and
`docs/prompts/` as untracked (just `docs/` when that folder is new). Commit the
config so everyone gets handoffs. Leave the prompts out of commits: the config
sets `promptTracking: 'untracked'`, which recommends that but does not ignore
them, so stage files by name rather than with `git add -A`. The local `.runlist/`
folder hides itself with its own `.gitignore`.

**In a cloud session, commit the handoff and push it.** The session works on a
temporary copy of your project, and a handoff that is not pushed is lost with it.
The same goes for a handoff you want on another computer. See
[Where Runlist works](#where-runlist-works).

Planning is optional: when you want plans, docs and an index, run `runlist
setup` in the project (see the [beginner setup guide](GETTING_STARTED.md)). It
previews first, and your saved handoffs stay where they are.

Outside a Git repository nothing marks where the project starts, so Claude asks
once whether to save in that folder; `runlist setup --handoffs --yes` there does
the same by hand. A home folder, a whole disk or a folder that holds other
projects is always refused, and so is a home directory that is itself a
repository.
A project that already has a runlist config works outside Git as before. In a
handoffs-only project runlist manages only the prompts in `docs/prompts/`: any
other Markdown there is left alone. Handoffs an older runlist saved in a root
`prompts/` folder move to `docs/prompts/` with the first handoff (it prints one
line saying so; `--dry-run` lists the moves), and anything else in `prompts/`
stays where it is.

### What baton-only mode does and doesn't do

Until you run `runlist setup`, a project whose config the first handoff wrote
uses runlist for handoffs only (its config says `mode: 'handoffs'`), and its
handoffs live in `docs/prompts/`.

What works:

- Saving and picking up, as above. Picking up archives the handoff. In a terminal,
  `runlist use [<name>]` only prints it.
- `runlist prompts` lists the saved handoffs; `runlist prompts show <name>`
  reads one without consuming it.
- `runlist check` checks the saved handoffs, and `runlist doctor` says which are
  waiting.
- Git worktrees share the project's handoffs: they are kept in the main folder's
  `docs/prompts/`, so deleting a worktree does not delete them. Each worktree
  keeps one of its own, and a handoff picked up somewhere else says which branch
  and folder its work is in. Projects that use plans, or commit their handoffs
  (`promptTracking: 'tracked'`), keep them in each checkout. A sandboxed session,
  which is Codex's default, asks before it saves or loads one from a worktree.
- One saved handoff is kept. A second one waiting, from a pull say, stops the
  next save until you say which to keep. `runlist config set maxPrompts 3` lets
  three wait, and `none` sets no limit. The setting is the same
  with planning on or off ([how many prompts can wait](#how-many-prompts-can-wait)).

What says planning is off (`Planning is off in this project; runlist setup
turns it on`):

- Plan views such as `runlist plans`, `health`, `lists`, `roadmap`,
  `modules` and `stale` print that line and exit successfully, as an empty
  dashboard would. With `--json` they print `{ "planning": false, … }`.
- Plan actions such as `runlist new plan`, `new doc`, `runlist hub next`,
  `roadmap next`, `sync-status` and `bulk-tag` refuse with it.
- So does a command filtered to a type other than prompts (`--type plan`), and
  a file argument outside the prompt folder (`runlist show docs/plans/x.md`).

Other Markdown in the prompt folder is never listed, checked, searched or
changed.

Plans an older runlist saved before there was a config don't stop the first
handoff from setting this up: they stay where they are, and the planning-off
line says how many `runlist setup` will bring in ("2 runlist documents saved
before setup are waiting for it.").

To turn planning on, run `runlist setup --planning` in the project (`runlist
setup --handoffs` goes back, leaving your plans on disk). It widens the
config's root from `docs/prompts` to `docs` and previews first: the config
before and after, and how many existing Markdown files under `docs/` planning
will start checking. Your saved handoffs stay where they are, and plans saved
before setup in `plans/` move to `docs/plans/`.

If a session hook says it found neither `runlist` nor `dotmd` on its PATH, either
runlist is not installed yet or the app is searching a different PATH than your
terminal. In a terminal, compare `command -v runlist` and `echo $PATH` with the
PATH the hook printed (on Windows, `where runlist`). If runlist is installed but
its folder is missing from the hook's PATH, add that folder, then
fully quit and reopen Claude Desktop. On macOS and Linux the folder is `npm prefix -g` plus
`/bin`, and it goes in your shell profile. On Windows it is the `npm prefix -g`
folder itself, and it goes in your user environment variables, because Claude
Desktop does not read PowerShell profiles (see Anthropic's
[Desktop troubleshooting](https://code.claude.com/docs/en/desktop#session-not-finding-installed-tools)).

This quick path uses Claude Code (the Code tab in Claude Desktop, or a terminal)
running on your own machine, because that is where the plugin's hooks and the
local `runlist` command live. For cloud sessions, your phone, chat, Cowork and
Codex, see [Where Runlist works](#where-runlist-works).
The separate Runlist desktop app is optional and comes after this path:
`runlist desktop install` on a supported Mac.

## Install

```bash
npm install -g runlist@latest      # `runlist` in your terminal, and for Codex and OpenCode
npm install -D runlist@latest      # project scripts via node_modules/.bin
npx runlist@latest setup           # guided project setup without a permanent CLI install
```

`runlist` is the canonical executable, `rl` is its short convenience alias, and
`dotmd` remains supported during the compatibility window. All three invoke the
same CLI. The npm package is `runlist`; existing `dotmd-cli` installs should be
replaced with `runlist`. The Claude Code plugin is `runlist@runlist`. Legacy
`dotmd.config.*` files, `DOTMD_*` variables and `.dotmd/` state keep working.

Running from a source checkout, or replacing an old `dotmd-cli` install? See
[Checkout review and migration](#checkout-review-and-migration).

The optional desktop app is a separate download with the same Markdown engine; see
[desktop setup and validation](desktop/README.md). The delivered app includes
reviewed plan/doc/hub creation, ⌘/Ctrl+K navigation, on-demand local content
search, saved library views, checkout-wide recovery and reviewed local Git commits
for qualified macOS checkouts. Saving writes local Markdown; committing remains
a separate reviewed action. **Product goal** shows your written yardstick beside
a plan's delivery statement, with explicit Review/Apply for your assessment.
**Filing** shows where plans are homed and opens the supporting hub rows.
Stage filters, grouping and editing are included. Optional grepmax semantic
controls are experimental; live retrieval depends on a compatible external
provider. Local chat and push are deferred.

<!-- runlist:release:start -->
CLI and desktop release version: **0.130.0**.
[Mac installer and release notes](https://github.com/reowens/runlist/releases/tag/desktop-v0.130.0).
Normal product releases publish both components. Local app installation is separate from release acceptance.
<!-- runlist:release:end -->

The desktop app bundles the matching engine and runtime. Publishing a product
release now includes building, qualifying, signing/notarizing and publishing the
Mac installer. `runlist update` also updates an existing Mac app; installing the
npm package alone does not download an app onto a machine without one.
Earlier development packages and their qualification results are historical;
see the [desktop validation record](desktop/VALIDATION.md).

**Current desktop improvements:** the workspace uses quieter navigation, a clear
back-to-list action, readable text and fewer routine banners. Document pins and
record drafts persist locally; failed searches clear stale results and offer
Retry. File options, raw Markdown editing and advanced settings stay available
through their disclosures.

Read-only installation checks now explain the active source:

```bash
rl doctor --project --json  # CLI launcher/Node scope, source identity, project and desktop copies
rl install --json           # host copies plus the same installation report
rl update --check           # versions, source comparison and what an update replaces
rl doctor --prompts --json  # parent-link findings; no consumption or repair
```

Engine fingerprints cover shared source inputs, excluding private documents,
state, runtime binaries and the release version label. A matching fingerprint
compares engine code, not signatures, native rendering or runtime qualification.
Host source, cache and registry copies are labelled separately; a cache entry
alone does not prove which copy a running host has loaded. No package manager or
host command runs to produce the `doctor --project` installation report.

Optional installed-app diagnostics, separate from release acceptance:

```bash
node desktop/scripts/check-installed.mjs
```

The checker prints the installed version and selected test source. It uses this
checkout when its version and engine fingerprint match; otherwise it searches
local frozen sources under `desktop/releases/*/source`. For a snapshot stored
elsewhere, pass `--source /path/to/matching/source`. A missing match stops the
check before running tests. Tests use the installed helper/runtime with networking
denied and create no app window.

Parent-link diagnostics support a
bounded handoff reconciliation:
record completed results in durable plans before explicitly archiving the
selected prompts. Historical nested-archive origin recovery stays deferred until
a concrete case needs it.

Maintainer release automation is POSIX-only because it uses Bash and POSIX
command-line tools. The published Node.js CLI remains cross-platform.

### Optional desktop GUI

The CLI works on its own. On an Apple Silicon Mac (macOS 13.5 or newer),
install the optional GUI and open it with:

```bash
runlist desktop install
runlist desktop
```

The installer downloads the GUI from Runlist's public GitHub Releases, checks
its SHA-256 digest, developer signature and Apple approval, then installs it
without opening it. The app bundles its runtime and reads local files through
private pipes, with no listening server. Choose your checkout folder in the app.
No checkout configuration is loaded by these CLI commands.

`runlist desktop install` selects the newest published Mac installer and
updates an older installed app after you quit it.
Windows, Linux and Intel Mac GUI downloads are not yet available through this
command. Current or newer installed apps are preserved. To use a downloaded signed
DMG, quit Runlist and run:

```bash
runlist desktop install --from /path/to/Runlist.dmg
```

Replacement keeps the previous app as a rollback copy. Add `--dry-run` to preview
an install or launch without network access, file changes or opening the app.
Use `runlist desktop --app /path/to/application` for a custom installation path.

### Checkout review and migration

For local CLI review, run this from the source checkout:

```bash
npm link --ignore-scripts
npm ls -g --depth=0 runlist   # shows the checkout path when linked
```

Now `rl`, `runlist`, and `dotmd` run directly from that checkout wherever this
Node installation is selected; source edits take effect immediately. npm globals
and links belong to each Node installation. If entering a repo switches Node
through NVM, link the checkout using that Node's npm too. Check
`command -v rl` and `npm ls -g --depth=0 runlist` inside the target repo.
A normal `npm install -g runlist@latest` instead
installs a separate copy of the published package. Merely editing or pulling the
checkout does not update that copy. The version number alone cannot distinguish
an unreleased checkout from an installed release.

To leave local review and restore a released CLI, run
`npm install -g runlist@<version>` (replace `<version>` with the release wanted).
`rl update` recognizes a checkout link and asks you to pull the checkout. Project
dependencies installed with `npm install -D` are separate again: project scripts
and `npx` can resolve those before the global CLI. Linking the CLI does not
rebuild the desktop app or refresh an agent plugin's installed files.

If you installed the old package globally, remove it before installing the new
one because both packages provide the same executable names:

```bash
npm uninstall -g dotmd-cli
npm install -g runlist@latest
```

### Agent host setup

For project onboarding, start with [`runlist setup`](#quick-start). It preserves
existing configuration and installs a host integration only when selected.
The CLI alone does not load the workflow skill or hooks into your assistant.
You can also inspect or install an integration separately:

```bash
runlist install             # what's installed for each host
runlist install claude      # Claude Code plugin (marketplace + plugin)
runlist install codex       # Codex skill and hooks (personal marketplace)
runlist install opencode    # OpenCode plugin (one auto-discovered file)
runlist doctor --session    # what identity runlist sees here, and from where
```

The integrations are one-time and global. Codex exports `CODEX_THREAD_ID` to
every tool shell, so its identity works without the plugin; the plugin adds a
workflow skill, session orientation, and the tool guard.

The Claude Code and Codex plugins include a discoverable **runlist-setup** skill
for requests such as “Claude, help me set up Runlist in this project,” including
projects with no Runlist config yet. The ordinary **runlist** skill handles the
ongoing plan/doc/prompt workflow. The setup skill is available only after its
plugin is installed and loaded; typing its name in an assistant without that
plugin does not install it. Use the terminal bootstrap below first.
The Claude Code plugin carries its own copy of `runlist` and needs only Node.js 22
or newer. Codex and OpenCode need a persistent `runlist` executable on their
`PATH`; an ephemeral `npx` run alone does not provide it.

### Where Runlist works

Runlist needs a project folder and a way to run commands in it.

- **Claude Code on your computer: yes.** That is a terminal, VS Code, or a local
  session in Claude Desktop's **Code** tab. Install the plugin with the
  [three-step quick path](#handoffs-in-3-steps). An SSH session runs on the other
  computer, so install it there. Claude Desktop's
  [WSL sessions](https://code.claude.com/docs/en/desktop#install-plugins) have no
  plugins.
- **Claude Code cloud sessions: only if you commit and push.** Runlist has not been
  tested in one.
  - Plugins from your computer are not there. Anthropic says to
    [add the plugin to your claude.ai account](https://code.claude.com/docs/en/plugins/install)
    at [claude.ai/customize/plugins](https://claude.ai/customize/plugins), then start
    a new session. If your computer already has the plugin, its own copy is still the
    one that runs there.
  - The session works on a temporary copy of your repository. Before you leave,
    ask Claude to commit `runlist.config.mjs` and `docs/prompts/` **and push the
    branch**. A handoff that is only saved, or only committed, is lost when that copy
    is removed.
  - Start the next session from that branch. Other branches do not have the
    handoff until you merge. Picking it up moves the note to
    `docs/prompts/archived/`, so commit and push that too, or it shows as waiting
    again.
  - A handoff saved on your computer reaches a cloud session the same way: commit
    it and push.
- **Your phone:** the Claude app shows sessions that run somewhere else. With
  [Remote Control](https://code.claude.com/docs/en/remote-control) that is Claude
  Code on your computer, so handoffs stay there. Runlist has not been tested this
  way. Say "save where we are" rather than typing `/runlist:baton`: Anthropic's list
  of commands that work from a phone does not name plugin commands. A session you
  start on the phone is usually a cloud session, so the rules above apply.
- **claude.ai chat: no.** A chat has no project folder to save a handoff in.
- **Cowork: not tested.** It [loads a plugin's skills, commands and
  hooks](https://claude.com/docs/plugins/platform-support). But new tasks usually
  [run in the cloud](https://claude.com/docs/cowork/surfaces), and reach a folder on
  your computer only if you connect it and Claude Desktop is open. Use the **Code**
  tab instead.
- **Codex:** Local and Worktree sessions use your computer; Cloud uses a remote
  workspace, so commit and push a handoff saved there too. See the official
  [Codex environments documentation](https://learn.chatgpt.com/docs/environments/modes).

A successful `npm install` in a cloud, SSH, container, or Cowork shell installs
into that environment's npm scope. It does not prove that your local computer's
CLI, host plugin, or GUI was installed. An assistant with no shell can give you
the commands to run in your own terminal, but cannot run them.
The optional [Runlist desktop GUI](#optional-desktop-gui) is installed separately
with `runlist desktop install` on supported Macs; `setup` never downloads it.

### Codex Plugin

`runlist install codex` copies the plugin included in the npm package into the
personal Codex marketplace and runs `codex plugin add runlist-codex@personal`.
The hooks go in your `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`) rather
than the plugin, leaving your other hooks where they are. Codex resets trust for
a plugin's hooks whenever the plugin changes, so hooks kept in the plugin would
turn off at every update. Start a new thread after installation and trust them
once in `/hooks`; updating runlist does not change them, so they stay trusted.
Codex therefore does not ask you to review the hook scripts again when an update
changes them. To remove them, see [Uninstall](#uninstall). The hooks use
the globally installed `runlist` CLI; a missing CLI produces one install hint
and otherwise leaves tool calls alone. `CODEX_THREAD_ID` stays the ownership
source. The CLI refuses to overwrite a plugin directory it did not generate.

Direct prompt reads warn by default in Codex and Claude. A repository can set
`export const guard = { promptReads: 'deny' };` to block reads of existing
pending prompts; `runlist prompts show` remains the read-only inspection verb.

### Claude Code Plugin

`runlist install claude` runs the two steps below for you. From inside a session:

```text
/plugin marketplace add reowens/runlist
/plugin install runlist@runlist
```

Existing `dotmd@dotmd` installs can be migrated with `runlist install claude`
or `runlist update --plugin-only`. The command installs `runlist@runlist` and
then uninstalls the old plugin, so its hooks do not run twice.

The plugin adds the workflow skill, a setup skill, five commands
(`/runlist:baton`, `/runlist:pickup`, `/runlist:prompts`, `/runlist:plans` and
`/runlist:docs`) and hooks, which are small checks Claude Code runs by itself:

- **When a session or subagent starts, or the folder changes,** Claude gets a few
  lines about waiting notes and plans in use.
- **When you send a message,** one that asks to save or resume gets a hint with the
  command to use.
- **Before Claude runs a command or opens or changes a file,** Runlist stops it
  from changing a document's status by hand, or from committing notes in a project
  set to keep them local. It warns about reading a saved note directly.

[What it runs](plugins/runlist/README.md#what-it-runs) has the details, the logs
and how to turn the stops off. To remove it all, see [Uninstall](#uninstall).

#### Optional raised questions in Claude Code

From a project with Runlist planning enabled, start a session with
`claude --plugin-dir /path/to/runlist/plugins/runlist-questions` using a
Runlist source checkout. The separate mod shows up to three open questions
raised for that session above the prompt. The regular workflow plugin works
independently. Omit the flag on the next launch to remove the display.
See [local usage and embedding](https://github.com/reowens/runlist/blob/main/plugins/runlist-questions/README.md)
for the CLI requirements, supported surfaces and shared hook example.

### OpenCode Plugin

`runlist install opencode` writes one plugin file into OpenCode's global config
directory, where OpenCode auto-discovers it — no `opencode.json` edit. It
supplies what the CLI cannot get on its own:

- **Per-session plan ownership.** OpenCode exports no session id to a tool
  shell. Without the plugin, runlist falls back to `OPENCODE_PID`, which names the
  OpenCode *process* — so every session in one OpenCode instance shares an
  identity and can release the others' in-session plans.
- **A session-start briefing**, the equivalent of Claude Code's SessionStart
  hook. OpenCode's Claude Code compatibility covers skills and the system
  prompt, not hooks, so nothing else runs `runlist hud`.
- **Prompt-read guardrails.** Recognized reads are checked before execution so
  the opt-in strict policy can stop them. Default warnings are attached to the
  result because OpenCode's before hook cannot return model context.
- **A save and pickup hint**, the equivalent of Claude Code's UserPromptSubmit
  hook. Asking to baton or to pick up saved work adds the exact steps to that
  message for the model; any other prompt adds nothing.

Restart OpenCode after installing. The generated file is `runlist.js` and is
version-stamped (`runlist-generated:`). `runlist install opencode` migrates a
generated `dotmd.js` from older releases; an unmarked file is treated as
hand-authored and is never overwritten.

The plugin requires a global CLI install because its hooks resolve `runlist` (or `dotmd`) from
`PATH`. A project devDependency is useful for npm scripts but does not put the
CLI on the hook's `PATH`.

Keep the CLI and plugin aligned with:

```bash
runlist update
runlist update --check
runlist update --dry-run
runlist update --cli-only
runlist update --plugin-only
```

It prints one line per update, with the old and new version. Add `--verbose` to
see every command as it runs.

Since 0.108.4, the updater follows the persistent Runlist launcher on PATH. For an npm global
installation it checks the prefix and its permissions before installing. For a
pinned installation it verifies the published tarball, prepares a new artifact,
and switches the launcher while retaining the previous package. After either
update it runs the PATH launcher to verify the installed version. Use
`runlist update --dry-run` to preview the target and see any conflicting aliases.
If the launcher points into a source checkout, update reports the checkout and
leaves its source under Git control.

From CLI 0.93.2, Claude plugin updates cover each saved user, project and local
installation.
Project/local updates run from the recorded project folder. `update --check`
shows each scope separately, and an update verifies the fresh installation
records before reporting success. Missing project paths, unavailable folders
and managed scopes are reported rather than silently updating another scope.
The release workflow uses the same scope selection and verifies every entry
against the released version.

Updates also refresh already installed OpenCode and Codex integrations. After
upgrading the CLI, host installers run from the updated package so their version
and assets match. Codex verification checks the host's installed copy separately
from its marketplace source. Releases use these same checks and remain resumable
if an installed host fails to update. Uninstalled hosts are not added.

Restart the affected host sessions to load updated integrations; Claude Code also
supports `/reload-plugins`.

### Uninstall

Remove the plugin and its marketplace, in a terminal:

```bash
claude plugin uninstall runlist@runlist
claude plugin marketplace remove runlist
```

If you installed it for one project, add `--scope project` or `--scope local` to
the first command and run it in that project. Without a terminal, in the **Code**
tab: click **+**, then **Plugins**, then **Manage plugins**. If you added Runlist to
your claude.ai account, turn it off at
[claude.ai/customize/plugins](https://claude.ai/customize/plugins) too, or it keeps
loading. Start a new session afterwards.

If you also installed Runlist with npm, or for Codex or OpenCode, remove those
integrations first, because they need the `runlist` command:

```bash
runlist install codex --remove                # Codex: its hooks
codex plugin remove runlist-codex@personal    # Codex: its plugin
runlist install opencode --remove             # OpenCode
npm uninstall -g runlist                      # last
```

Codex keeps `~/plugins/runlist-codex/` and its entry in
`~/.agents/plugins/marketplace.json`. The optional Mac app is separate: move it from
Applications to the Trash.

This stays until you delete it:

- **In each project:** `runlist.config.mjs`, your notes in `docs/prompts/`, and
  `.runlist/`, which holds local working state. If you turned planning on, your
  plans and docs stay too. The notes and documents are ordinary Markdown, readable
  without Runlist, so check them before you delete them.
- **In `~/.claude/logs/`:** `runlist-errors.log` and `runlist-misuse.log`, and
  numbered copies of both.
- **In `~/.claude/plugins/cache/runlist/`:** a copy of the plugin that no longer
  runs. Claude Code [cleans it up](https://code.claude.com/docs/en/plugins/loading)
  after 14 days or more, but not while you have no other plugin installed.

## Host health and selected repairs

Use `runlist doctor --hosts --live` to ask Codex which Runlist hooks it trusts
in the current directory. Add `--json` for per-hook trust and enablement. The
report also identifies leftover Runlist plugin hooks. If Codex is unavailable,
times out, or cannot answer, trust is reported as unknown. Review the hooks in
Codex with `/hooks`. Plain `runlist doctor --hosts` stays offline.

Inspect Claude, Codex and OpenCode together before choosing a repair:

```bash
runlist doctor --hosts
runlist doctor --hosts --json
runlist update --check --json
```

These reports are offline: they read executable paths, registries and managed
assets without running host programs or importing the project's JavaScript
config. They work before project initialization and with a broken project config.
The report includes the CLI launcher, Node/npm scope, Claude profiles and shared
plugin stores, installed/catalog versions, source comparisons and reload steps.
Newer published versions are not queried by an offline check; it compares the
local files and saved catalogs. An online `runlist update` refreshes catalogs.

`missing`, `stale`, `foreign`, `current` and `unknown` are distinct. `current`
describes the reported files or catalog comparison; installed and loaded states
remain separate. Cached files never establish that a running session loaded the
skill or trusted its hooks. A local checkout can contain unreleased assets while
the published Claude catalog and installed plugin still match.

Host repairs are selected explicitly and previewed by default:

```bash
runlist doctor --hosts --repair codex
runlist doctor --hosts --repair codex --apply --dry-run
runlist doctor --hosts --repair codex --apply
```

Repeat `--repair` to select several hosts. In host mode, `--apply` requires named
repair targets; `--dry-run` always prevents execution. A selected repair can
install a missing integration or refresh managed content. Foreign/unreadable
content is preserved, independent host failures are reported separately, and
remaining source/activation checks stay visible. Host application upgrades
remain with each host's installer.
Already-current Claude/OpenCode files need no repair. Codex may still require
an installed-copy check even when its marketplace source is current. Blocked
repairs offer a safe preview or manual next step instead of an apply command
that would repeat the refusal. Saved enablement and live activation stay separate.

When Claude has multiple binaries or profiles, use the native binary shown in
the inventory and explicit absolute profile paths. Replace these placeholders
with the paths from your report:

```bash
runlist doctor --hosts --repair claude \
  --claude-config /absolute/profile --claude-bin /absolute/native/claude
runlist doctor --hosts --repair claude \
  --claude-config /absolute/profile --claude-bin /absolute/native/claude --apply
runlist update --host claude \
  --claude-config /absolute/profile --claude-bin /absolute/native/claude --dry-run
```

Repeat `--claude-config` for separate profiles. Shared physical plugin stores are
updated once, while each profile's enabled settings and each saved scope remain
visible. When `claude` on PATH is a wrapper, the updater uses the sole native
Claude executable it discovers and sets `CLAUDE_CONFIG_DIR` for each profile.
If it discovers zero or multiple native executables, specify the native binary
with `--claude-bin` and its profile with `--claude-config`.

`runlist update --host claude|codex|opencode` restricts the update to that installed
host integration and conflicts with `--cli-only`. Missing integrations remain
missing during update. Without a host selector, update retains its CLI and
installed-host workflow, refreshing official Claude catalogs before scoped
updates and checking managed asset contents even when versions match. The npm
scope and effects on local CLI links are reported; checkout sources and project
dependencies are preserved. Reload/restart the affected hosts and review their
hook trust settings after repairs or updates.

## Quick Start

From a terminal in your project, install the CLI using one of the scopes above,
then start guided setup:

```bash
cd /path/to/your/project
runlist setup                   # terminal: collect choices, preview, confirm
runlist setup --handoffs --yes  # only save your place between sessions: no plans
# Or bootstrap without a permanent CLI install:
npx runlist@latest setup
```

An interactive terminal without `--yes`, `--json`, or `--dry-run` collects missing choices and asks you to
confirm the concrete preview. In a noninteractive shell, omitting `--yes` prints
a preview, writes nothing, and does not wait for input. `--dry-run` always
previews, even with `--yes`; `--json` requests a machine-readable report.

For deterministic setup, preview explicit options and then apply those same
options with `--yes`. This example chooses a relative docs root in a new project,
leaves prompts untracked, and installs no host integration:

```bash
runlist setup --docs-root docs --prompt-tracking untracked --host none --dry-run --json
runlist setup --docs-root docs --prompt-tracking untracked --host none --yes --json
```

`--yes` applies explicit options and defaults without asking more questions.
Fresh projects default to `docs/`, prompt tracking `untracked`, no ignore-file
edits, no host install, no first plan, and no document adoption. Existing config,
roots, JavaScript functions, and hooks are preserved; an existing prompt policy
is retained unless you explicitly select another. Changing an existing root
with `--docs-root` is refused with manual configuration guidance. Review and edit
that project's root export and dependent paths yourself; setup is not a generic
JavaScript config editor and does not move documents.

To include existing Markdown, select each file explicitly. For example, if
these two files exist inside your configured docs root:

```bash
runlist setup --adopt docs/notes/design.md --adopt docs/notes/constraints.md --dry-run
runlist setup --adopt docs/notes/design.md --adopt docs/notes/constraints.md --yes
```

Only the selected paths are considered for adoption. Review the proposed
frontmatter changes; setup never blanket-tags your existing docs. Other
untagged docs remain outstanding and may still appear in validation findings.
An `attention` result means setup applied the selected changes and project
validation still needs attention; it exits with status 1. Inspect the report's
completed actions and validation findings before retrying.

Optional choices can be combined in the same preview/apply pair:

- `--gitignore` explicitly requests missing ignore rules. Without it, ignore
  files are untouched. Selecting `tracked` does not remove existing ignore rules.
- `--host claude`, `--host codex`, or `--host opencode` selects the existing
  `runlist install` integration. The default is `--host none`. Host installation
  requires apply; a preview does not install anything. Check which host executable
  your shell resolves before applying, particularly with multiple Claude installs:
  in Bash/Zsh use `type -a runlist rl node npm claude` (PowerShell:
  `Get-Command runlist,rl,node,npm,claude -All`). Setup does not install or update
  the agent host itself.
- `--first-plan <slug>` also requires `--current-state <text>` and
  `--next-step <text>`. Supply your actual state and immediate action; do not use
  invented progress or placeholders. `current_state` is capped at 1,500 characters
  and `next_step` at 800; longer details belong in the plan body. For example,
  after replacing these illustrative values with your own:

  ```bash
  runlist setup --first-plan auth-refresh \
    --current-state "The existing login flow has no retry path." \
    --next-step "Reproduce a failed login and record the expected retry behavior." \
    --dry-run
  ```

Read setup's **completed**, **outstanding**, and **failed** results separately;
**notes** (JSON `notes`) is information, not remaining work.
Configuration written successfully does not mean every document passed checks
or that a running host loaded its plugin. Unselected untagged documents,
unavailable host tools, and required host reloads must remain visible. Address
the named failure, inspect what already completed, then preview a retry; do not
silence validation to make onboarding look complete. Use the existing commands
for follow-up inspection:

```bash
runlist plans                  # compact live plan dashboard
runlist check                  # schema, references, and lifecycle findings
runlist doctor                 # preview repairs; add --apply only for chosen repairs
runlist doctor --session        # identity in this shell, not proof of host activation
```

After a host install, follow its activation/trust instructions and verify the
skill and hooks in that host. Restart the session or reload plugins where
required; setup cannot certify a future session. For lower-level initialization
without onboarding, `runlist init` remains available.

New projects recommend leaving pending prompts untracked to reduce commit churn.
`runlist init` leaves `.gitignore` and other ignore files untouched by default.
Untracked does not mean ignored: `git add -A` can include these files. Inspect or
explicitly choose the policy in the CLI:

```bash
runlist config show
runlist config get promptTracking --json
runlist config get promptDirectory --json
runlist config set promptTracking tracked --dry-run
runlist config set promptTracking tracked
```

`untracked` warns when agents include pending prompts in Git operations;
`tracked` allows them; `local` denies them. Existing configs without a choice
keep `local` behavior until an explicit selection. Policy changes preserve the
prompt location and existing files and never stage, untrack, move or delete them.
They never change ignore files. To explicitly add ignore rules during setup,
preview `runlist init --gitignore --dry-run`, then run `runlist init --gitignore`.
This adds missing runtime-state rules and, unless `tracked` is selected, prompt
rules; it preserves unrelated rules. Selecting `tracked` does not remove rules
that already ignore prompts.

#### Handoffs that are already done

Another session may finish the work a handoff names. `runlist prompts` then
marks it `[LOOKS FINISHED]`, and picking it up says why: its plan is archived,
or no open box is left where it points. The place comes from the handoff's
`Owning plan: <path> § <heading>` line, or is the whole plan when no section is
named. A section with no boxes, or one Runlist cannot find, is never marked.

Picking up a handoff also lists the plan's commits and the boxes ticked since it
was saved. The boxes need a plan that Git tracks, and one committed in the first
5 minutes after the save counts as the saving session's own work.

#### How many prompts can wait

`maxPrompts` limits how many saved prompts wait at once, with or without plans:

```bash
runlist config set maxPrompts 1      # or any number; none keeps them all
```

With 1, saving archives the last one and names it. Nothing is deleted: it moves
to the prompt folder's `archived/`. One saved by another session that is still
open is left alone. With a higher number, saving past the limit archives nothing:
it says how many are waiting, names the oldest, and gives the command that archives
it. Held prompts and subagents' handoffs do not count. If more are waiting than the new limit, the command lists which would stay
and which would be archived, and changes nothing until you add `--archive`. A
project that has only saved handoffs starts at 1, and turning planning on keeps
the number; a project set up for plans starts with no limit.

Runtime state in `.runlist/`, such as the parse cache, also remains unignored by
default and can be staged by `git add -A`. Review the selected files before
committing. The explicit ignore option covers `.runlist/` and `.dotmd/` (the
legacy state directory, still readable for compatibility).

`config show` also reports `root`, resolved `docsRoots`, `index.path`,
`archiveDir`, and the resolved `promptDirectory`. Sources distinguish configured
values, defaults, the legacy `readme` index alias, and derived paths. Only
`promptTracking` and `maxPrompts` support CLI writes; other keys return specific manual-edit
guidance. These commands import the trusted project's JavaScript config but do
not invoke document hooks. The GUI uses the same project configuration; it is
not required to inspect or choose prompt policy.

`runlist plans` is the compact orientation view. `runlist briefing` lists live
plans with next steps and grows with the corpus. `runlist context` is the fuller
human/LLM briefing, while `runlist agent-context` emits bounded structured JSON for
agent integrations. Its default response is capped at 16,384 UTF-8 bytes,
including JSON formatting and the final newline. Each collection reports
`total`, `shown`, and `truncated`; `budget` reports emitted bytes. Claims, the
next pending prompt, and the first plan action are retained. If protected
information cannot fit, the command reports the required budget rather than
silently dropping it.

```bash
runlist agent-context --sections plans,prompts,counts --max-bytes 8192
runlist context --json --compact --sections plans,issues
```

Available sections are `statusVocabulary`, `counts`, `prompts`, `plans`, and
`issues`. Section selection is explicit in the response's scope. Passive
context reads continue to skip custom side effects and expensive Git history.

The developing native record format is specified by
[runlist-record-v1.schema.json](assets/schemas/runlist-record-v1.schema.json).
It uses flat frontmatter for identity and lifecycle fields, a literal
`record_data` block containing nested JSON, and native Markdown for narrative
and anchored plan tasks. The read-only parser in `src/native-record.mjs`
preserves original source, validates metadata and relationships, and rejects
ambiguous keys, unsupported versions, incomplete resolution evidence, and
invalid ruling provenance. Existing CLI writers and migration do not yet use
this format; ordinary legacy documents remain unchanged.

The local source-editing core in `src/source-editor.mjs` provides authenticated
actor attribution, exact revision saves, durable retry/repair receipts, private
draft recovery, and compensating undo. It preserves frontmatter and lifecycle
history, respects CLI claims, and reports conflicts with the current source.
The [source editing contract](assets/contracts/source-editing-v1.md) describes
the API and trusted host responsibilities. The local browser adapter below
uses that core; managed record domain writers remain upcoming work.

Runlist also has a [macOS desktop application](desktop/README.md) built from this
source checkout. Install `Runlist.app`, open it normally, and choose a trusted
checkout. It bundles its runtime and uses private pipes; normal desktop work
needs no installed Node, browser access link or listening server. CLI 0.92.0 provides the desktop commands below.
The GUI remains optional:

```bash
runlist desktop install                 # install the public Mac GUI
runlist desktop                         # open the installed GUI
runlist desktop install --from /path/to/Runlist.dmg  # install a local signed DMG
```

The installer currently supports Apple Silicon Macs. It verifies the published
download checksum, Runlist developer signature and Apple approval, and installs
without opening the app. An older installed app is updated after it has quit;
replacement keeps a rollback copy. `--dry-run` uses no network and
changes no files. The current Mac download replaces the withdrawn
installers. These commands ship
in [CLI 0.92.0](https://github.com/reowens/runlist/releases/tag/v0.92.0) and can also
be used from this checkout as `node bin/runlist.mjs desktop …`. Normal product releases keep GUI and CLI versions together; an npm install
does not add a GUI to a machine without one.

Open the optional local browser app with:

```bash
runlist app docs/plans/my-plan.md --port 5173
```

Open the local access link printed in the terminal. The app homes existing
hubs, plans and documents in the selected checkout, edits the document inline, exposes source, reviews a
diff before saving, keeps private recovery drafts, reports intervening edits,
and undoes a save through a new revision-checked operation. Browser sessions identify as the local human
and respect agent claims. Save writes the Markdown file; Git commit and sharing
remain separate. Stop the server with Ctrl+C. From a source checkout, use
`node bin/runlist.mjs app`.

Click headings, paragraphs, list items, quotes, or code to edit them in place.
Enter creates the next block; an empty list item exits the list. Type `/` in an
empty paragraph or use the `+` beside a block to choose a heading, list, task,
quote, code block, or divider. Task checkboxes are interactive. Select text for
bold, italic, code, strikethrough, and links; Command/Ctrl+B and +I also work.
Command/Ctrl+Z undoes draft edits, while **Undo save** reverses a published save.
Private drafts save automatically; **Review changes → Save changes** publishes
them to Markdown. Managed lifecycle history stays read only. Tables and complex
blocks offer a local Markdown editor; **Edit Markdown** opens the full body as a
fallback. Untouched blocks, comments, and line endings retain their source.

The sidebar provides **All documents**, **Hubs**, **Plans**, **Docs**, **Decisions**, **Changes**, pins, recents,
and templates. Selecting a category opens its searchable results in the main
area, with type, status, location, sort and archive controls. Opened documents
have a **← Library** action; returning to the library retains unsaved drafts.
On narrow screens, **Navigation** opens the sidebar. Search spans the
whole configured library; only 50 result rows are returned/rendered per page.
Header metadata is cached and unchanged files are reused on refresh; Refresh
explicitly picks up external additions, removals, moves and metadata edits.
Discovery reads headers in 4 KiB chunks, up to 128 KiB when needed, and detaches
cached metadata from source buffers. Record refreshes process one document at a
time, retain decision fragments, and load linked record
bodies when opened. To measure a read-only workload on your checkout, run
`node scripts/measure-app-memory.mjs /path/to/checkout`; adding `--expose-gc`
before the script also measures retained heap after collection.
Pinned/recent documents remain browser-local and reachable outside the current
results. Hub members, parent hubs and related documents remain navigable through
Connections and preview links, including documents on another page. Membership
uses the CLI's hub/order definition and parent back-pointers, rather than treating
every citation as a child. Configured non-plan narratives use the same reviewed
source save; untyped or unsupported formats open read only. Private prompts,
excluded corpora and generated indexes stay outside the library.


**Changes** reviews saved Markdown against the local Git HEAD, with 100-row
pages, search, archive inclusion and whole-file selection. Open it from the
sidebar, quick navigation or **Saved Git changes** in a document review.
Plans, hubs and other documents use the same configured-root and private-path
policy. Additions, modifications, deletions and renames include both safe rename
paths; partially staged files and ignored local-only files explain why selection
is blocked. Unrelated staging is counted without exposing unrelated source.
Refresh retains selection and the diff; navigation preserves unsaved drafts, and
**Return to draft** resumes the current editor without saving it. Git inspection
runs on demand with bounded asynchronous output and no optional index locks.
**Review local commit** opens a separate message and exact Git-content review.
Open each selected file before **Commit locally** becomes available. The review
uses the actual Git tree, including ordinary EOL normalization, and authorizes
both paths of a rename. The commit guard checks the actual commit’s tree, parent,
message, destination branch, saved files, effective Git configuration/attributes
and owned final-index generation before ref publication. Unrelated staging stays
staged. Selected partial staging and ignored/private files are never replaced or
force-added. Runlist initiates no fetch, push or credential operation.

The writable gate supports Apple Silicon macOS with Git 2.54.0, 2.55.0 or any 2.56 release and
Linux ARM64 with Git 2.47.3. Linux was qualified through terminal fixtures on the dev Pi:
Debian 13.5, glibc 2.41 and the pinned Node 24.21.0 helper runtime; the initial
baseline passed 19 commit/recovery and 20 native-helper checks with external networking
disabled. Linux x64, other Linux Git versions and Windows remain unqualified.
See Linux commit evidence.
Both gates require an existing named branch, SHA-1 objects and a plain v2/v3
index (at most 2 MiB; only the ordinary TREE extension).
One-shot clean filters with a regular executable and literal arguments are supported,
including a standalone `%f` filename argument and quoted paths. Process filters,
shell expressions/builtins/globbing, working-tree encoding, sparse/split/fsmonitor/extended
indexes, unsupported signing profiles and other platforms/versions still require Git.
These settings are refused before execution, never bypassed. Opening Changes or
its saved-file diff disables executable filters: filtered candidates may be
unchanged in Git. **Review exact Git content** explicitly applies the configured
clean filter in two private indexes and displays the resulting canonical blobs.
Different outputs, partial staging, changed config/attributes/executable/literal
file arguments or a final tree/index mismatch block the commit. Saved Markdown
remains unchanged; unrelated staging is preserved. Git retains required/optional
filter-failure behavior. Executables and referenced file arguments have a 16 MiB
inspection bound; the existing 1 MiB combined review bound still applies.
Filters are trusted checkout code with their own side effects and indirect
dependencies; Runlist does not sandbox or undo those effects. A filtered private
Git step that exceeds its time/output limits stops its owned process group and
retains failure evidence. The read-only view remains independent of the write gate.

Configured commit hooks run at their original paths with Git's arguments, stdin,
working directory and index/editor context, including relative or absolute
`core.hooksPath`. Preview and private index preparation never execute them.
The review lists the enabled hooks, signing format and clean-filter names. Changed hook generations,
hook rejection or unreviewed tree/message/index changes block publication.
Post-commit failures retain the known commit; they never trigger another commit.
Hooks are trusted checkout code and can perform their own side effects; Runlist
preserves those effects and retained evidence rather than claiming to sandbox or
undo them. Each hook has a 10-second bound within the existing job limits.

Required signing supports local Ed25519 OpenSSH private-key files through
`ssh-keygen`, and OpenPGP through GnuPG with an explicit full signing fingerprint
and a ready agent. SSH agents/hardware, X.509, custom signer commands and
conflicting OpenPGP program aliases remain unqualified. SSH askpass is disabled;
GnuPG uses batch/no-tty, error-only pinentry and no agent autostart or automatic
key retrieval. Encrypted SSH keys and unavailable GPG agents fail without an
unsigned fallback. The guard verifies the actual signature against the selected
key before ref publication, alongside the reviewed content and staging checks.
Private keys/passphrases are never stored in receipts. See
hook and signing evidence.

Commit jobs return promptly and survive renderer/helper disconnect. **Recovery**
finds private human/checkout-bound disk receipts even without browser storage.
**Inspect outcome** checks retained evidence; **Recover owned staging** restores
only a proven owned generation after its process group has stopped. Foreign or
unverified locks/indexes are preserved. An uncertain publication is never retried;
an explicit note can acknowledge fresh inspected ref/index evidence without
replaying or undoing a commit. Closing a review preserves its receipt and message
draft. Bounds include a 1 MiB combined review, 8 KiB message, 30-minute review
expiry, bounded Git command/job deadlines and 500 retained operations. Private
receipt storage must be ignored, untracked and free of symlinks.

This source work has not replaced the installed desktop app. Native visual/focus
checks, broader Git compatibility and platform qualification remain separate;
Apple status checks remain stopped.

**Decisions** brings existing plan sections and registers into one queue. Linked
register/plan records collapse using the CLI parser's scope rules. Each record
shows its source, connected work, blocking items, question and recorded outcomes.
Review a hold, ruling, closure or reopening before saving. A ruling requires a
selected answer and a reason; the app records the authenticated human and date.
Earlier outcomes and original text remain in the source. Reviewed requests are
retained in browser storage so a reload or lost acknowledgement can retry the
same operation without duplicating it. External edits and claims are checked
again on save. Native v1 records also support reviewed actions. Native decision rulings select an existing option ID; changed rulings explicitly
supersede their predecessor, and reopening or holding a ruled decision records
a withdrawal. Human authority is required to record or withdraw rulings.
Duplicate native IDs and invalid records remain read only in the queue.

**New decision** is available in its queue, the New dialog
and quick actions in current source. A decision asks for a question and two to
twelve described alternatives, with optional benefits, costs, risks and follow-up.
It starts open, without a ruling. Review the canonical fields and exact Markdown,
then explicitly confirm creation. The authenticated local human owns the creation
event. Retained operation IDs, exclusive writes and Recovery protect against
duplicate retries, conflicting files and interrupted publication.

The first record also reviews `runlist.records.json`, containing schema 1, a
stable `repositoryId`, a root under the configured document roots and
`shared: false`. The default root is `<catch-all document root>/records`; each
record lives in its `decisions/` folder. A single existing native
repository identity is reused; multiple identities require explicit selection.
Alternatively, set `export const records = { schema: 1, repositoryId:
'repo:<UUID-v4>', root: 'docs/records', shared: false }` in `runlist.config.mjs`.
If both settings sources exist, they must agree. `shared: true` requires a working
Git checkout and a trackable destination; ignored files produce an error without
changing ignore rules or force-adding anything. To share the identity across
clones, include its configuration in your own Git commit; the GUI's managed-doc
selection does not include the root-level JSON file. Existing records and custom
configuration source are preserved. This feature is source-only and has not
replaced the installed desktop app. See the
creation work item.

The companion CLI uses the same native action preparation and editing core:

```bash
node bin/runlist.mjs record docs/decisions/choice.md ruled --option option:<uuid> --note "Fits the work"
```

Add `--dry-run` to inspect the prepared source, `--expected-revision sha256:<hash>`
to check an earlier read, or `--json` for a durable receipt. Legacy migration,
automated resolution proofs and agent recommendation editing
remain separate work.

**Change status** opens a lifecycle review for configured documents and plans.
The application uses the CLI engine for status validation, filing/archive moves,
reference repairs, history and index updates. The review checks source, claims,
configuration and destination again before publishing. Save or discard drafts
first. Claimed sources and native plan lifecycle operations are unavailable;
native decisions use their domain actions instead. Moves retain
browser pins. Lost acknowledgements can be inspected and
retried through the retained operation ID. An interrupted runner stays uncertain
until inspected; acknowledging its outcome records that uncertainty without
replaying the operation. Retained CLI transactions must be repaired first.

**Semantic · gmax** is an optional search mode in ⌘/Ctrl+K and the library.
Type a natural-language query, then press **Search**; semantic queries do not run
on each keystroke. Results use relevance order over plans, hubs and other configured
Markdown roots. Section links are offered only when the indexed byte hash matches
the current file; changed sources open at the document. Library results are bounded
**top matches**, with no claim of full-corpus totals or pagination.

Runlist does not depend on, bundle or install grepmax, copy its index, start its
services, refresh its index, download/load models, or fall back to cloud search.
It requires an external gmax provider supporting `mcp --existing-index-only` and
a compatible already-running daemon with a warm embedding worker. The last
authorized check on October 7 at 21:36 UTC saw installed gmax 0.26.65 and a ready daemon,
but the installed document bridge and required daemon capability were absent.
Runlist's guarded probe returned `tool_unavailable`; the source bridge had
previously returned `unsupported_daemon` against 0.26.59. A ready ping alone
does not establish working semantic retrieval or watcher health.
Authorized steps 1–4 of the
compatibility plan
restore and qualify the bridge in gmax 0.26.66 source and an extracted npm
candidate. The first slice uses warm-only dense retrieval, with no hybrid/FTS,
ColBERT inference or reranking. Package/private-helper fixtures pass on Node
22.23.1 and 26.8.1; checkout dependencies were reused, not freshly installed.
This candidate is not deployed. Installation, matching-daemon negotiation and
live relevance/runtime-memory checks remain separate.
The release audit's source items 1–6 are now fixed: oversized-worker retirement
without replacement, native-read lifetime, required generations, idle MLX
readiness, bounded coverage/freshness metadata and the ARM64 Git write gate.
Rebuilt provider/private-helper fixtures pass on Node 22 and bundled Node 24.
Fresh isolated consumers now pass on Node 22.12.0 and 24.21.0 against the distinct
local gmax `0.26.68-runlist.1` candidate, with lifecycle scripts disabled and no
checkout dependency links. An unsigned Runlist `0.91.0-rc.1` Mac ARM64 candidate
contains that historical source snapshot. Separate optional provider qualification
is documented in [provider qualification](desktop/PROVIDER-QUALIFICATION.md); it
requires an exact accessible artifact URL/hash when explicitly invoked. Normal
CLI publication and desktop builds do not require that provider job. These results
do not establish deployment, live retrieval, watcher recovery or native-window
acceptance.
Ordinary text/content search works without gmax. Primary local stores are supported
by this first contract; external/secondary stores remain unavailable in Semantic mode.

**Settings → Semantic search** detects an external installation or lets you save
absolute paths to its Node executable and `grepmax/dist/bin.js`. These tool settings
stay in the user's Runlist configuration directory, outside the checkout; a changed
saved installation must be selected again. No queries/snippets are saved by Runlist,
and this gmax mode suppresses query logging without changing global gmax settings.
See the integration plan for
qualification limits. Older frozen packages omitted these additions; the delivered
0.92.0-rc.1 GUI includes the experimental semantic controls. An external provider
and live-search qualification remain separate.

Terminal checks on the real platform checkout covered 2,757 library documents.
The source engine harness and transient bridge sampled at 97.5 MiB and 81.7 MiB
peak RSS respectively; requests safely reported the absent daemon in 0.7–0.9 seconds.
These measure the unavailable path, not successful semantic queries or whole-app
memory. See [qualification evidence](desktop/VALIDATION.md#optional-gmax-real-checkout-probes--2026-10-07).
The absent-daemon and memory-pressure findings above are historical. The owner
now reports a gmax watcher problem requiring a reboot; its cause and post-reboot
recovery are unverified. Live qualification remains parked for watcher recovery
and the external contract gap. Preserve the host-safety hold; neither service
startup nor model headroom has been qualified. See the
watcher/search status.
Ordinary text/content search remains available; gmax is optional. Installing
current Runlist alone does not provide the missing external gmax contract.

**Settings** in the sidebar saves browser defaults for appearance, document order,
archive visibility and the records view. It links to the editable templates and
shows loaded document roots, exclusions, status rules and where changes live.
Repository configuration remains editable in its source or through the CLI;
this panel displays its effective rules.

**Appearance** in the Workspace menu offers Light, Dark, and System. The browser remembers
your choice across reloads and shares it with other tabs at the same local app
address. System follows your OS appearance, including live changes. The theme
covers the library, inline editor, source, diffs, section tools, and templates.

**Details** provides a searchable heading outline, file information, and section
insertion. Command/Ctrl+Shift+J opens section search; Alt+Page Up/Down moves
between headings. Select a heading to jump to that section.

**Templates** in the sidebar opens doc and plan scaffolds and the prompt wrapper.
The editor also includes **Resume draft**, **Subagent draft** and **Agent brief**. All
support Markdown editing, an example preview, and a diff before saving. Template
drafts stay in browser storage. Saves use revision checks and write the repository's
`runlist.templates.json`. Document overrides are used by ordinary `runlist new`
commands; draft outlines are used by `runlist baton --start`, `runlist baton --template` and
`runlist baton --subagent --template`, and the agent brief by
`runlist show --agent-brief`. Saving a draft outline does not change the
prompt wrapper or replace the repository's `templates.prompt.baton` instructions,
which are shown beside the outline. Existing documents are unaffected.
For document scaffolds, keep `{{title}}`, `{{body}}`, and the managed
`{{status}}`/`{{date}}` metadata placeholders; `{{version}}` is also available.
Authored complete bodies and explicit plan variants retain their existing CLI
behavior. JavaScript templates from `runlist.config.mjs` can be inspected without
executing them. Built-in types can receive a Markdown override; custom JavaScript
types remain editable in that config file. The template file can be committed
with Git; document pins and draft recovery remain local. The subagent outline keeps
`parent_prompt: {{parent_prompt}}`; the CLI fills it from `--parent` or
`RUNLIST_PARENT_PROMPT`. Resume outlines have no required placeholders. The
agent brief may keep `{{paths}}` and `{{section}}`, which `show --agent-brief`
fills; an outline without them is printed as written. Drafts use the
`handoff:resume`, `handoff:subagent` and `handoff:brief` keys inside `templates`;
repository document types named `resume` or `subagent` remain separate.
The installed desktop bundles its own engine: an npm link updates CLI and
`rl app`, while desktop changes need a new desktop build/install.

The renderer covers headings, paragraphs, lists/tasks, tables, quotes, fenced
code, and safe links. Authored HTML is displayed as text; unsupported syntax
remains available in Source. The optional `test/browser-app-smoke.mjs` exercises
real browser save/CLI readback, undo, reload recovery, conflict review, lost
acknowledgements, and narrow-screen layouts with Playwright supplied externally.

### Plan stages

Stages describe when a plan should ship. Status describes its progress. Each
repository owns its ordered vocabulary in `taxonomy.milestones`; existing string
lists remain valid, and entries can include a plain-English meaning:

```js
export const taxonomy = {
  milestones: [
    { word: 'beta', meaning: 'First customers are using it while it settles.' },
    { word: 'ga', meaning: 'Available to every customer who buys it.' },
    { word: 'later', meaning: 'Parked with no stage committed.' },
  ],
};
```

A plan selects a stage with `ships: beta`. Missing or blank `ships:` is **Unset**,
separate from an explicit `later`. Runlist never assigns a stage from status.
`check` reports stage coverage and rejects malformed or unknown configured values.

```bash
runlist plans --stage beta
runlist plans --stage @unset
runlist plans --group-by stage
```

Use `word:<name>` for a literal stage named `@unset` or beginning with `word:`.
In the GUI, Library → Plans can filter/group by Stage and save that view.
A plan's Stage dropdown changes the draft; review and save publishes it through
the existing revision, ownership and recovery guards. Other document metadata
stays protected. Semantic results retain relevance order when filtered by stage.
Plan stages are available in CLI 0.92.0 and GUI 0.92.0-rc.1.

## Core Workflow

```bash
runlist plans
runlist use docs/plans/auth-refresh.md
runlist set awaiting docs/plans/auth-refresh.md --note "Need API owner decision"
runlist set active docs/plans/auth-refresh.md --note "Decision received"
# Write what shipped or why the plan closed under ## Closeout in the plan.
runlist archive docs/plans/auth-refresh.md --note "Shipped and verified"
```

Use `runlist set <status> [<file>]` for lifecycle changes rather than editing a
`status:` line. It validates the status for the document type, updates history,
runs lifecycle hooks, repairs references after moves, and synchronizes the
index.

Before archiving a plan, write a short outcome under `## Closeout`. If the
section is missing, `runlist archive <file> --closeout-template` adds it and
leaves the plan in place. Fill it in and run `runlist archive <file>` again.
If your plan template has its own `## Closeout`, that section is added, with any
placeholder text turned into comments; otherwise the standard one is.
Comments, empty template labels and a `--note` in Version History do not count.
This requirement also applies to `set archived` and bulk archives.

An open `[!]` box marked `blocked: deploy: ...` prevents archival. If your
repository tracks deploys separately, export a synchronous, read-only
`owedDeploys({ path, status })` function from `runlist.config.mjs`. It receives
the repository-relative plan path and current status. Return an array of open
receipt IDs or descriptions, or an empty array when clear. Throw if the records
cannot be read. Runlist checks this during archive previews and again before
writing. Open records, errors and invalid responses block archival even with
`--force`. Without a reader, `ready-to-deploy` blocks archival until the plan's
status changes. A mention of deployment in prose does not establish a debt.

Ordinary status changes, including `paused`, keep the document in its current
folder. Archiving still moves it into `archived/`. Repositories that want
status-based moves can opt in with `lifecycle.filedStatuses` (for example,
`{ paused: 'held' }`) or a rich status's `filed` setting. Existing files are
not relocated when this default changes.

For unfinished session work, save the handoff and release the owned plan in one
operation:

```bash
runlist baton --start          # writes a draft from your template and prints the save command
runlist baton @<draft-file>    # saves it
```

`--start` fills in the plan and its next step, and puts the text of a handoff
already waiting for that work at the end, to carry over. The save refuses while a
part of the template is blank. A file you wrote yourself is saved as it is.

Parent handoffs use `resume-<name>`. Delegated agents explicitly use
`runlist baton --subagent <task-slug> @<draft-file>` for `subagent-<task-slug>`.
Under a parent-owned plan, use a distinct task slug that does not resolve to a
plan. A child owning a dedicated plan can pass that plan with `--subagent`.
Existing prompts keep their names. See `runlist baton --help` for prefix and
replacement checks.

To brief a sub-agent before it starts, `runlist show <plan> --section "<heading>" --agent-brief`
prints an outline with that section quoted and the files it cites listed. The
child handoff outline has a Code map heading for the files and line ranges that
mattered, so a replacement agent starts from them.

To associate a child handoff with its parent, use
`runlist baton --subagent review --parent resume-session-name @<review-draft-file>`.
This saves `parent_prompt: resume-session-name`; the parent can be saved later.
`rl prompts` collapses children into a `[+N subagent]` count on
the matching `resume-*` prompt's line. Use `rl prompts --verbose` to expand their names
and target plans. Existing `subagent-*`, `agent-*`
and `session-*` names also group when they share the parent's name stem (the
longest match wins). Children without a visible parent share a separate count.
`rl prompts` lists handoffs newest first, grouped by age, each with its plan, what
is next and when it was started and updated. JSON stays flat.

Handoffs have editable draft outlines:

```bash
rl baton --start checkout-fixes
rl baton --subagent --template --parent resume-session-name > <review-draft-file>
# Fill Task, State, Next, Evidence, and Boundaries, then save:
rl baton --subagent review @<review-draft-file>
```

The parent travels in the draft's frontmatter, so it need not be repeated on
save. A launcher can also pass `RUNLIST_PARENT_PROMPT=resume-session-name` into
the child's environment. An explicit `--parent` wins; replacement keeps an
existing link when no new parent is supplied. Unlinked legacy saves warn with
the repair command. Template generation reads the checkout's saved Markdown
settings without executing JavaScript configuration or writing session state.
The built-in resume outline puts the next move first, then where the work stands,
what was approved, what waits on the user, what not to repeat, what is not
checked, and the files to open. Each heading in the template is a part the save
checks, so changing the template changes the check. It may use `{{plan}}` and
`{{next_step}}`. The child outline
adds its bounded task, completion state and explicit parent. **Templates** in the
current source edits both outlines; the prompt wrapper remains a separate setting.
With the default archive layout, reopening a consumed parent with
`rl prompts show docs/prompts/archived/resume-name.md`
also shows children still pending at its former live location. Older archives
that flattened nested folders may have lost that location; historical recovery
is not inferred from similar names.

Link existing children without rewriting their handoff, archiving it, or
changing its timestamps:

```bash
rl prompts link subagent-review subagent-checks --parent resume-session-name
```

The parent must already be a pending resume prompt. Use `--dry-run` to review
the links first. Showing or consuming a parent lists its pending child handoffs
and how to inspect them; each child stays pending until explicitly consumed or
archived. A completed child should name the result for the parent to record,
with commits, verification, and a durable repository record. A temporary
scratch path alone is not a durable handoff.

Baton refuses when a handoff for the same work is already pending, under the same
name or for the same plan, so one piece of work never has two resume prompts. Use
`--separate` for other work on that plan (a project that keeps one saved handoff
refuses it). Inspect the pending handoff with
`runlist prompts show <slug>`. Keep it if current; if stale, pass `--replace`
with a new draft. Baton archives the previous text and refreshes the pending
prompt in the same operation as any plan release. The date the work was started is
kept.

Repositories with a commit wrapper can export `batonCommitCommand(message, paths)`
from `runlist.config.mjs` and return an argv array such as
`['just', 'commit', message, ...paths]`. Baton quotes the printed command and
excludes session prompts from `paths`.

When the repository's policy defers a commit, return
`{ notice: 'Plan state remains on disk for the next work commit.' }` instead.
Baton prints that notice without a commit command. A hook that throws or returns
an invalid value also suppresses the command and explains that commit guidance
is unavailable; it never falls back to Git against the configured policy.

Saved prompts are handoff artifacts with a project-selected Git policy (see `runlist config get promptTracking`). Consume them with `runlist use`; inspect
without consuming via `runlist prompts show`. Consuming a baton prompt also claims
its plan; `runlist use --no-claim` reads and archives it without starting the plan.
Only an agent session consumes: Claude Code, Codex, OpenCode, or a shell with
`RUNLIST_SESSION_ID` set. In a plain terminal, `runlist use` prints the body and a
closing line naming the `runlist prompts use <path>` the session runs, and leaves
the prompt pending and its plan unclaimed. So `claude "$(runlist use)"` starts a
session that consumes the prompt itself, and a session that never starts takes
nothing.

New plans are created `planned`; `runlist use` starts one, and
`runlist new plan <name> --status <status>` sets a different starting status.

### Tag existing Markdown

In a planning project, preview missing frontmatter fields for specific files with
`runlist bulk-tag --dry-run --json docs/plans/example.md`. Remove `--dry-run`
to apply the changes. Omit the paths to scan the configured docs roots.

Existing types and statuses are preserved. For example, a file with
`type: plan` and no status receives `status: planned` by default. Use
`--type` and `--status` to supply values for missing fields.

An unresolved explicit path stops the command before it writes any files.
If an individual write fails during application, Runlist continues with the
remaining files and exits with status 1. Applied JSON includes `failedPaths`
with the repo-relative paths of failed writes.

### Watch a listing

Run `runlist watch list` to display the current list and refresh it as you edit
Markdown under the configured docs roots. The first listing appears immediately.
After a burst of edits, the listing refreshes once 300 ms have passed since the
last Markdown file event. Press Ctrl+C to stop watching.

## Document Format

```markdown
---
type: plan
status: active
updated: 2026-07-13
modules:
  - auth
surfaces:
  - backend
current_state: Token validation is complete.
next_step: Wire refresh rotation into middleware.
related_docs:
  - ./auth-design.md
---

# Auth Refresh

- [x] Validate tokens
- [ ] Rotate refresh tokens
```

`status` is the only universally required field. A `type` enables type-specific
statuses, validation, templates, and briefing behavior. Explicit frontmatter
wins, but runlist can also derive titles, summaries, state, next steps, checklist
progress, and Markdown links from the body.

Use plural `modules:` and `surfaces:` arrays. The old singular keys remain
readable for compatibility and can be migrated with `runlist lint --fix`.

### Built-In Types

| Type | Purpose | Default statuses |
|---|---|---|
| `plan` | Executable work | `in-session`, `active`, `planned`, `blocked`, `partial`, `paused`, `awaiting`, `queued-after`, `archived` |
| `doc` | Specs, ADRs, audits, and reference material | `draft`, `active`, `review`, `reference`, `deprecated`, `archived` |
| `prompt` | Saved future-session instructions | `pending`, `archived` |

Status definitions can be customized per type. Rich status objects co-locate
display, staleness, validation, terminal, and archive behavior in one place.

## Hubs, Ordered Plans, And Roadmaps

A **hub** is a Markdown document that organizes related plans and supporting
docs. Older documentation and filenames also call these documents
**runlists**. **Runlist** is the product name.

A **coordination hub** organizes an area through prose and links. It can rank
plans through linked body rows or lists. An **ordered hub** ranks plans with a
`hub:` array. An optional **roadmap** collects hubs and rolls up their progress.

```text
Roadmap (optional)
└── Hub (coordination or ordered)
    └── Plan
        └── Child plan (when work needs its own outcome or handoff)
```

These relationships can span folders. Plans and supporting docs can also stand
alone. Plans, child plans, hubs and roadmaps use `type: plan`. Specs, ADRs and
reference material can support work at any level. A plan's **stage** describes
when it should ship, and its **status** describes progress.

Use `runlist hubs` to see coordination hubs and their next available plan.
`runlist hub <hub>` and `runlist hub show <hub>` show a single hub's plans.
Use `runlist plans --tree` to see plan ancestry and `runlist children <plan>` to
see a plan's children.

```bash
runlist new hub auth-revamp --hub extract,rewrite,cleanup
runlist hub auth-revamp
runlist hub next auth-revamp
```

Use the CLI to keep the order, child `parent_plan` refs and body order list
synchronized.

```bash
runlist hub add auth-revamp docs/plans/existing-plan.md
runlist hub add auth-revamp follow-up
runlist hub reorder auth-revamp follow-up --before cleanup
runlist hub remove auth-revamp extract --clear-parent
```

The legacy `runlist lists` command and its `runlist list` alias still support
the dashboard and each hub subcommand with the same JSON output. Existing
`runlist:` arrays remain readable and writable. Using `--runlist a,b,c` to
scaffold an ordered hub still writes `runlist:`. Use `--hub a,b,c` for `hub:`.

```bash
runlist doctor --migrate-hubs          # preview changes to live ordered hubs
runlist doctor --migrate-hubs --apply  # write the changes
```

A plan can have **one parent** or stand on its own. Set the owner with
`runlist parent <child-plan> <plan>`. Put other relevant plans in
`related_plans`. For example, a checkout plan can belong to payments while
a launch hub ranks it and a reporting plan links to it.

```yaml
parent_plan: payments.md
related_plans: [launch.md, reporting.md]
```

Only `runlist children payments` includes checkout in this example.
`runlist hub launch` still shows it in the launch order. If a plan names
multiple parents, `runlist check` reports an error. Keep the owner in
`parent_plan` and move the other references to `related_plans`.

Archived children count as complete. Parked children (`blocked`, `partial`,
`paused`, `awaiting`, and `queued-after`) are skipped when choosing the next
pickup but do not count as done.

For a prose-first area map, create a coordination hub:

```bash
runlist new hub platform-work
runlist hubs
```

`runlist new hub` defaults to a coordination hub. Pass `--hub a,b,c` for an
ordered hub or `--roadmap` for a roadmap hub. With `new plan`, use
`--coordination`, `--hub` or `--roadmap` to select a hub shape.

For progress across several hubs, create an optional roadmap hub:

```bash
runlist new hub platform-roadmap --roadmap
runlist roadmap platform-roadmap
runlist roadmap platform-roadmap next
```

List each hub in the roadmap's `related_plans` for progress rollups. Use
`runlist parent <hub> <roadmap>` to place the hub under that roadmap in
`runlist plans --tree`. Roadmaps choose the first startable plan across their
child hubs and can also link plans directly. Dashboards count actionable plans
so hub rollups avoid double-counting their children.

### Product Yardstick

Optional yardstick support is included from CLI 0.94.0. The separately installed
GUI 0.92.0-rc.1 retains its earlier engine; yardstick controls in the GUI are
follow-up work. From a source checkout, use `node bin/runlist.mjs` in place of
`runlist` below.

Write your description of the finished product in an ordinary Markdown document
and opt in from repository config:

```js
export const yardstick = 'docs/product-yardstick.md';
```

Runlist reads that document's body and shows it beside a plan's literal
`delivers:` text on pickup cards. It records your judgment; it does not generate
the goal, score plans or decide which ones belong. Unset assessments are
**not yet reviewed**. The goal file must stay inside the repository; an unset
or false config disables the feature.

```bash
runlist yardstick show
runlist yardstick show docs/plans/navigation.md --json
runlist yardstick mark docs/plans/navigation.md serves
runlist yardstick fold docs/plans/old-navigation.md --into docs/plans/navigation.md --reason "Combined into navigation work." --dry-run
runlist yardstick close docs/plans/unused-navigation.md --reason "No longer needed." --dry-run
runlist yardstick clear docs/plans/navigation.md
```

**Close and fold actually archive the plan**, retaining the owner reason and
replacement link when folded. Removing `--dry-run` applies the displayed action.
Writes respect plan ownership, and archive/reference updates remain one
transaction. Replacement links are repaired when their targets move, including
with custom reference-field lists. Clearing an assessment does not reopen or
unarchive a plan. Every write supports `--dry-run` and `--json`; `--no-index`
leaves generated-index refresh to the caller.

Assessments use flat `yardstick_disposition`, `yardstick_into`,
`yardstick_reason` and `yardstick_revision` fields in plan frontmatter. After
the goal body changes, older assessments remain recorded and are labeled
**Reviewed against an earlier goal**. Goal frontmatter date edits and line-ending
changes alone do not require reassessment. `runlist check` warns about malformed
assessment fields or closed/folded metadata on live plans, and never closes
them automatically. Goal reads and assessments require no semantic provider,
local model or server. GUI controls are implemented in the source checkout:
Product goal shows the saved statement, delivery and assessment, with reviewed
Serves/Clear/Close/Fold actions and retained recovery. Structured plans display
the comparison with an explanation when assessment changes are unavailable.
These controls are included in the public desktop package.
`runlist update` updates an existing Mac app alongside the CLI and integrations.

### Plan Line And KB Caps

Set either cap or both in `runlist.config.mjs`. Each defaults to off.

```js
export const limits = {
  planLines: 300,
  planKB: 50,
  exclude: ['plans/roadmap.md', 'plans/**/*-hub.md', 'plans/reference/**'],
  planLinesBaseline: 'plan-lines.json', // optional
  planKBBaseline: 'plan-kb.json',       // optional
};
```

Both caps cover the whole file, including frontmatter and blank lines. A
final newline ends the last line. KB uses 1,024 bytes and counts the actual
UTF-8 bytes, including line endings. A file exactly at the limit passes.
The caps cover live plans, including hubs and quiet statuses. Archived
paths and plans with archive or terminal statuses are exempt. The existing
`planSize.warnKB` and `planSize.problemKB` warnings work independently.

Use `limits.exclude` to exempt matching files from both caps. Runlist still
indexes and validates them. Patterns match the full path relative to the
repository or the file's configured docs root. For example, with roots
`docs` and `notes`, `plans/roadmap.md` matches in either root, while
`docs/plans/roadmap.md` targets one. Use `/` as the separator. A `*` matches
within one path segment, `?` matches one character within a segment, and
`**/` matches zero or more directories.

`runlist show <plan>` and `--card` show how far the plan exceeds each cap.
`runlist doctor` includes the report. Run `runlist doctor --caps` for just
the overages, or add `--json` for counts in lines and bytes. For each cap,
the report ranks the three largest sections by that measure. A line belongs
to its closest preceding heading, so nested sections count once. Move dated
receipts and history to the plan's assets folder or Git history, and move
deferred work to a deferred child plan.

To adopt a cap with existing oversized plans, choose a separate repository-relative
JSON path for each baseline you want to keep. Preview the allowances, write
them, then commit the generated files with the config.

```sh
runlist doctor --caps --write-baseline
runlist doctor --caps --write-baseline --apply
runlist doctor --caps --check
```

Use the last command in CI. It exits 1 when a live plan exceeds a cap
without an allowance or grows past its recorded count. Otherwise it exits 0.
Invalid baselines and incomplete scans also fail the check. Without a
baseline every overage fails.

Only initial creation records all current overages. After shortening plans,
repeat the preview and write commands to lower their recorded counts and
drop entries that now fit, have closed, have disappeared or match an
exclusion. Commit the updated files, even when empty. Subsequent writes
never raise counts or add plans. Allowances use repository-relative paths,
so a renamed plan is checked at its new path. The report and cards still
show grandfathered overages.

### Plan Homes And Filing Checks

This policy is available in CLI 0.93.0. From a source checkout, invoke the
commands below as `node bin/runlist.mjs …`. The bundled GUI
The desktop app also includes a read-only Filing view. The correction
for category inheritance from status-less hub indexes is included in CLI
0.93.1.

Repositories can enable the plan-home policy in `runlist.config.mjs`:

```js
export const filing = true;
// Or choose the category heading level (default: ###):
// export const filing = { categoryDepth: 3 };
```

A home is a table row in a live hub whose **first cell links to the plan** and
whose status cell contains a recognized plan status. Explicit managed status
markers also count. Links in prose, another row's commentary, frontmatter,
order lists, or tables without statuses are references. A numbered row with
the plan in its second cell is an execution order, not a filing home.

Categories come from `###` headings by default (`categoryDepth` accepts 2–6),
or from explicit first-cell hub index rows beneath those headings. These index
rows can categorize a hub without a status column; they do not establish a
plan home or a home for its children. Categories propagate through nested hub
indexes. A plan row's own category takes precedence over inherited categories.
Hub titles do not supply an inferred category, and competing inherited mappings
stay visible. A child with no own row can inherit a home through its explicit
`parent_plan:` chain; the report names the filed ancestor and its home rows.
A child's own row takes precedence. Missing, ambiguous or cyclic parent links
do not invent a home. Hubs and archived/terminal plans are excluded from the
executable-plan totals; closed hubs do not provide current homes.

```bash
runlist check                       # filing defect counts
runlist check --verbose             # affected plans and hub:line locations
runlist check --json                # filingCoverage, including inherited homes
runlist coverage                    # plan homes, categories and locations
runlist coverage --json             # same report under filing
```

The three findings are **unfiled**, **multiply filed** (multiple rows or
categories), and **filed under no category**. Findings can overlap. These are
warnings; Runlist does not choose homes or add/remove rows. An incomplete scan
is labeled and suppresses absence/uniqueness findings. Path/type-scoped output
keeps the full hub/ancestor evidence while reporting only selected plans.
The source checkout also includes a read-only Filing view: open it to scan,
filter 50-plan pages, and inspect exact hub rows in 20-row evidence pages. Saved
edits invalidate the report. This view is included in the public desktop package.
The policy is off when `filing` is unset, false, or `{ enabled: false }`.
It can replace a repository's older “any link counts” coverage script once
that repository enables it and retires its custom check.

## Decisions

Everything new that waits on a person is a question in its plan. Write the
record (the situation, what exists today with its file and line, what each
answer leaves in place) to a file and add it:

```bash
runlist new decision auth-revamp --question "Which token store?" @record.md
```

It lands at the end of the plan's Questions section (a `## Questions` is
created before `## Version History` when there is none) as one numbered item,
`3. AR-Q3 **Which token store?** <the record>`. The ID is the plan's
`question_code:`, given first as `runlist question code` gives one when the plan
has none, and the next number no question of the plan has used. `--answers`
is added to the record's end. It refuses an empty record, and a title or
record start that would read as answered.

Run `runlist question raise <plan> <n>` in the agent session that should see
the question. In a shell with no session ID, pass `--session <id>` explicitly.
`runlist questions --raised` lists open questions raised across sessions in
this project on this machine. Add `--session <id>` to see just one session,
as the [optional Claude Code mod](#optional-raised-questions-in-claude-code)
does. Once you record the answer in the plan, the question drops out of
the next read.

Decision records a plan already holds stay as written, and `runlist decisions`
still reads them; `new decision` no longer writes a `D` record or a register
row. A corpus that indexes its decisions in one register names it so their
dispositions are read from it:

```js
export const decisions = {
  register: { file: 'docs/plans/register.md', statusLine: 'waiting on you:' },
};
```

The register block is the fenced block whose first line carries `statusLine`.

`runlist decisions --json` gives each open or held decision its `question`,
its document's `docTitle`, and `blocks`: what its record says it blocks or
gates, then every unticked checklist item and frontmatter blocker that names
its id, alone or inside a written range (`A2 to A12`). In another document the
id has to sit beside a link to the decision's document.

Record an outcome in an existing legacy decision with the same source operation
used by the app:

```sh
runlist decision docs/plans/work.md D1 --disposition held --note "Need evidence"
runlist decision docs/plans/work.md D1 --disposition ruled --choice "Blue bin" --note "Fits the shelf"
```

`--dry-run` prints prepared source. `--expected-revision sha256:<hash>` checks a
previous read; `--json` returns the operation receipt. Human rulings require a
human CLI context. Agent sessions may record open, held or closed outcomes.
The source editor retains receipts and checks claims and exact source revisions.

## Local model

Summaries (`--summarize`, `runlist summary`, `runlist diff --summarize`) and
lint's status inference use one local model server, Ollama by default or any
OpenAI-compatible server. runlist never starts it or pulls a model on its own:

```bash
runlist model                 # server, model, cap, free memory, what is loaded
runlist model start           # ollama serve, one model and one request at a time
runlist model measure         # record each pulled candidate's peak memory and speed here
runlist model use qwen3.5:9b  # name a model; `auto` picks the first measured one under the cap
runlist model cap 8           # most memory a model may take; `auto` is a quarter of the machine
runlist model stop            # unload it now
```

The model unloads after 5 idle minutes. Before it loads, the memory free right
now must hold it plus 1.5 GB with memory pressure normal, or the command goes
on without it. On an 8 GB machine the cap is 2 GB and model features stay off;
point `RUNLIST_MODEL_ENDPOINT` at a server on a bigger machine instead. Settings
are per machine in `~/.runlist/model.json`.

`runlist model status --json` leads with a one-line reading for dashboards,
`running`, `name` (the model loaded now, else the one runlist would load) and
`memoryMb` (what it holds, null when nothing is loaded), followed by the full
detail.

## Read a plan or long document

```bash
runlist show docs/plans/shelf.md          # card, outline and open boxes with line numbers
runlist show shelf --section "Phase 2"    # one section (-s is the short form)
runlist show shelf -s "Phase 2" --from 80 # continue at a source line
runlist show shelf --from 400             # the file from line 400, same caps
runlist show shelf --all                 # every open box (default: first 30)
runlist show shelf --card                # card only
runlist show shelf --frontmatter         # frontmatter, with long values collapsed
runlist show shelf bins --json           # cards with structured brief data in card.brief
runlist show --agent-brief               # a brief outline for one sub-agent
runlist show shelf -s "Phase 2" --agent-brief  # the outline with that section quoted
```

Read-only: nothing is claimed. `related` is what the frontmatter names
(`related_plans`, `related_docs`, `supports_plans`, `parent_plan`, `runlist` and
the configured reference fields), each with its title and status; `links` is
every other document the body links to. The text brief caps each related/link
list at eight entries; JSON retains the full lists.

Phase headings show checklist progress as `[done/total]`; `→` marks the active
phase. Contradictory phase markers are identified, and open boxes are grouped by
phase. Headings and boxes inside code fences or HTML comments are ignored.

`--agent-brief` prints the `handoff:brief` outline for briefing one sub-agent:
Goal, Code map, Already decided, Scope, Checks and Plan section, each with a
line of guidance. With a file and `--section`, the Plan section quotes that
section with its line numbers under a stamp naming the path, the lines, the
heading and the file's last commit, and says when the file has uncommitted
changes (outside Git, or for an untracked file, no commit is named). Code map
lists the files the section cites that exist: Markdown link targets, backticked
paths and bare paths with a `/` and an extension, resolved from the repo root
and then the document's folder, each file once where it is first cited with its
`:line` suffixes kept (`a.mjs:1-2, :9`), at most 40 files. With a file and no
`--section` it prints that file's outline and the command that briefs from one
section; with `--json` too, that is refused. It refuses `--card`,
`--all`, `--frontmatter`, `--from` and a second file. `--json` returns
`{ operation, origin, path, heading, lines: { from, to }, commit, paths, brief }`.

A box carries 1 of 6 marks, and every mark but open and done needs a tail:

| Mark | Meaning | Tail | Counts as |
|---|---|---|---|
| `[ ]` | open | none | open |
| `[x]` | done | none | done |
| `[~]` | started | text leads with `Partway <date>:` and where it stopped | open |
| `[!]` | blocked | `blocked: plan:`, `decision:`, `external:` or `deploy:` and what | open |
| `[-]` | closed, nothing owed | the reason | out of the count |
| `[>]` | moved to another plan | `moved:` and a link to the plan that owns it | out of the count |

`runlist check` warns on a missing tail, a `moved:` link that does not resolve
and any other mark, which counts as open. `runlist blockers` lists the blocked
boxes in live documents, grouped by blocker, and `runlist boxes` lists every open
one, by document (below). Read the outline first, then one section at a time.
Section reads stop at 500 lines or 60 KB and print the continuation command with
`--from` when needed.

`runlist use <doc>` also prints this brief for documents over 500 lines or 60 KB.
Use `runlist use <doc> --full` when the whole body is needed.

### List open boxes by label

Start a box with a word such as **Bug:** and `runlist boxes` finds it in every
live document:

```bash
runlist boxes                          # every open box, by document
runlist boxes --label bug              # the ones that start with "bug"
runlist boxes shelf --label bug        # in 1 document
runlist boxes --label bug --since 2026-01-02   # added since that day, from Git
runlist boxes --label bug --count      # only the totals
```

Letter case and plural do not matter, and bold marks, an ID or a `Partway <date>:`
may come first: `**[AB-12] Bug, low: the shelf leans**` counts, "Bugfix the shelf"
does not. Any word is a label with no setup. To count several words as 1 label,
add `export const boxLabels = { bug: ['bug', 'defect'] }` to the config.

With `--since`, a box that moved to another document or changed its mark is not
new. One that was reworded, or got the label since, is, so the command also prints
how many of the new boxes may be older ones reworded. `runlist boxes --help` has the exact rules.

## Failed commands

Every runlist command that fails, by an error or a non-zero exit, appends one
line to `~/.claude/logs/runlist-errors.log` (`RUNLIST_ERROR_LOG_DIR` moves it)
with the time, the command with secrets redacted, and the error's one-line
message. It rotates at 5 MB or 30 days of active
history, retaining up to eight numbered backups for 30 days. Readers include
the retained backups. Dry runs and the session-start `hud` are never logged.

```bash
runlist errors                # the newest 20 failures, newest first
runlist errors --limit 50     # the newest N
runlist errors --json         # [{ at, command, message, repo, exit }]
runlist errors --by-family --json  # validation, unknown-command, conflicts, exceptions
```

Validation findings remain non-zero results and remain in the raw chronological
view. Grouping distinguishes those findings from command errors and unexpected
exceptions. Failed `xref --check` entries include the first finding's file,
line, and message.

### Sessions that share a checkout

When several agent sessions work in one folder, `runlist sessions` lists them,
the plan each holds and the uncommitted files each changed:

```bash
runlist sessions                  # everyone here, and changed files nobody is known to have made
runlist sessions --mine           # this session's files to commit, one per line
runlist sessions --file <path>    # who changed one file, and when
runlist sessions changing src/ui  # tell the others you are about to change this folder
runlist sessions done             # you are finished there
```

The guard hook keeps the record, in `.runlist/sessions/` on your machine: names and
times of files a session edits, or changes with a shell command that names them. A
file a script or formatter changed without being named is listed as unclaimed.
`--mine` leaves out a file another session also edited and says so. Claude Code and
Codex sessions are recorded. Codex sessions show as "may have ended", because
Codex names no process to check, and only Claude Code sessions have names. OpenCode
sessions are not recorded, so their changes are listed as unclaimed.

A script, or several agents at once, can change a folder without any command naming the
files. `runlist sessions changing <folder>` says so first. Other sessions get one line when
they open a file there, and a file that changes there later with nobody recorded is listed
as likely that session's. If two sessions name the same folder, the second is told about the
first, and files that change while both are there are credited to neither. It ends with `runlist sessions done`, when the session ends,
or after 4 hours. It reserves nothing: others can still work there.

Sessions are also told when they meet each other's work:

- **Opening a file** that another live session changed and has not committed adds one
  line that says who and when, and again if that session changes it later. It never
  blocks.
- **Committing or discarding files** is stopped. `git add -A`, `git add .`,
  `git commit -a`, `git stash`, `git reset --hard` and the like stop when they would
  include a file not recorded as this session's. A file named on purpose stops only when
  it is another session's. The stop lists the files and the session's own.

The same command run again within 10 minutes goes through. After that answer a commit is
not stopped again for the same files unless their session changes them. A discard is asked
about every time, and committing only your own files does not count as an answer. A command
that runlist cannot follow, such as one that names files through a variable, goes through.

With no other session in the checkout nothing is stopped, unless a session that ended
left uncommitted files there. Claude Code and Codex sessions are told and stopped;
OpenCode sessions are not. `export const guard = { sessions: false };` turns both off.
`runlist misuse --by-rule` counts them: `others-files` for stops, `others-files-repeat`
for commands run again, `others-file-open` and `others-folder-open` for lines.

The repository invocation journal remains opt-in through
`export const journal = true;` in config or `RUNLIST_JOURNAL=1`. It uses the same retention policy.
Top-level and per-command help calls record their topic and outcome without
authored arguments. Use `runlist journal --help-topics --json` to see topic,
session, version, and retained invocation counts. These denominators cover the
retained opt-in window; passive context, HUD, dry runs, disabled journaling,
and pruned history are excluded. They are not machine-wide usage rates.

## Safety Model

- Mutation commands support `--dry-run` / `-n`.
- Managed writes are confined to configured document roots.
- Lifecycle and multi-file moves use atomic, conflict-aware mutation paths.
- Session ownership is durable local state, not inferred from telemetry.
- Passive orientation commands do not mutate repository state.
- Repository paths in machine and human output use stable slash-normalized
  identities across supported operating systems.

## Command Reference

The CLI is the source of truth for command syntax and options:

```bash
runlist --help
runlist help all
runlist help statuses
runlist <command> --help
```

For a short recipe for one task, request focused help:

```bash
runlist new plan --help       # also: new doc, new prompt
runlist prompts show --help   # inspect without consuming
runlist baton --subagent --help
```

The parent command's help retains the complete options and examples.

Shell completion is generated from the same command registry:

```bash
eval "$(runlist completions bash)"
eval "$(runlist completions zsh)"
```

This README intentionally documents onboarding and concepts instead of
duplicating the complete command catalog.

## Configuration

Run `runlist setup` to create `runlist.config.mjs` (a legacy `dotmd.config.mjs` is still read). A minimal typed configuration:

`runlist config set` supports `promptTracking` and `maxPrompts`; `show` and `get` report
the effective value, source and config path. Writes accept validated values,
preserve unrelated JavaScript and hooks, and refuse symlinks, computed or ambiguous exports
with instructions for a manual edit. Other settings are edited in the JavaScript
config; the GUI is optional.

```js
export const root = 'docs';
export const archiveDir = 'archived';
export const promptTracking = 'untracked';

export const types = {
  plan: {
    statuses: {
      'in-session': { context: 'expanded', staleDays: 1 },
      active: { context: 'expanded', staleDays: 14 },
      planned: { context: 'listed', staleDays: 30 },
      archived: {
        context: 'counted',
        archive: true,
        terminal: true,
        skipStale: true,
        skipWarnings: true,
      },
    },
  },
};
```

### Code references

Archive and rename repair every reference inside the doc roots. Archiving a
saved prompt leaves links to it as they are; `runlist fix-refs` repoints them.
`codeRoots` extends that to source files that cite a document by its
repo-relative path in a comment, a docstring or a string literal:

```js
export const codeRoots = ['packages', 'scripts', 'services'];
export const codeRefsUntouched = ['scripts/guards/plan-baseline.json'];
```

`runlist refs <old> <new>` reports every citation by file and line and writes
only on `--fix`; `runlist refs repair` does the same for every archived
document still cited at its previous path. Archive and rename print the count
afterwards and take `--fix-refs`. Only the full repo-relative path matches,
never a bare basename, and only that segment is replaced, so a trailing `§` or
`#` anchor survives. A citation inside a string literal waits for `--strings`,
a file in `codeRefsUntouched` is never written, and with no `codeRoots` set
no source file is scanned.

Markdown links in files a move does not edit are listed by file and line
afterwards: files outside the doc roots such as a README or
`.claude/commands/`, files with no frontmatter, and a record below its header. The same `--fix-refs` and `runlist refs <old> <new> --fix`
repoint them. A file whose SHA-256 is written down in the repository or beside
it is never edited.

Configuration supports multiple roots, custom types and templates, taxonomy,
reference fields, presets, rendering, lifecycle hooks, validation hooks, and
AI summarization hooks. See [`runlist.config.example.mjs`](runlist.config.example.mjs)
for the complete annotated reference.

## Hooks

Functions exported from `runlist.config.mjs` are detected as hooks. They can add
validation, customize rendering and summaries, or react to lifecycle events.
Hooks receive the resolved config and command context; mutation hooks participate
in the command's dry-run and failure contracts.

## Development checks

See [VERIFYING.md](VERIFYING.md) for local checks, qualified Git toolchains,
and the explicit compatibility and desktop qualification workflows.

## License

MIT
