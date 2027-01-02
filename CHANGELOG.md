# Changelog

All notable changes to `runlist` are documented here. Older releases predate this file — see git tags and the GitHub Releases page for their notes.

## 0.130.0 — 2027-01-01

### Added

- `runlist sessions changing <folder>` tells other sessions what this one is about to change, for work whose files no command names: a script, a formatter or several agents. Others get one line when they open a file there. A file that changes there afterwards with nobody recorded is listed as likely that session's, and a commit or discard of it is stopped once. It ends with `runlist sessions done`, when the session ends, or after 4 hours.

### Fixed

- A file a command changed in the same millisecond as `runlist sessions` looked is credited at once, not only at the next look.
- The plugin README sends security problems to GitHub's private reporting instead of public issues, says the guard asks Claude Code which sessions are open, and no longer says the logs are set aside when the version changes. `runlist journal --help` no longer says that either.
- The README says how long a repeated command counts as the answer to a stop, and that OpenCode sessions are neither recorded nor stopped. The Codex skill says how to work beside other sessions.
- On Windows, the `git add` that a stop suggests for your own files names them with forward slashes.
- Archiving and renaming are faster in a large repository and no longer get in each other's way:
  - A move locks only the documents it changes. Before, it locked every document for the whole move, so two archives at once, or an archive and a `runlist set`, could fail each other.
  - Several moves at once take turns at the Git index, and one that waits keeps nobody from a document. Documents that all link each other can be archived at once.
  - An archive no longer fails because another session runs `git add`. Runlist holds Git's own lock only when it lost that race, for about as long as one Git command; a `git add` in that moment still says the index is locked.
- Archiving a saved prompt no longer searches every document for links to it, and finding one opens only the prompts. `--fix-refs` on a prompt says so and names the commands that repoint its links.
- A move that was stopped part-way, by a closed terminal or a crash, is finished or taken back by the next command that touches one of its files, and by the next move. Before, a `runlist set` or a waiting archive could change a file first, and every later move then refused.
- Each move keeps one copy of the Git index beside its record instead of many inside it, which made up most of the time in a repository with a large index. Update every runlist that shares a checkout together: an older one refuses to change documents while a newer one is moving one, and after a crash until a newer one runs. Records left by older versions are still recovered.
- Code references are found with one Git search instead of reading every source file. A `.git` folder inside a code root is never searched or changed, even when `codeExcludes` does not name it.
- `runlist doctor --transactions` keeps the record of a stopped move while the Git index still lists the old path, and says how to finish it.
- Archiving or renaming a plan refuses when another session claims it meanwhile, instead of leaving that claim on a path that is gone.
- A link added while its target is being moved is repointed even when the document it is in is moved too. One document that cannot be repaired no longer stops the others, and each one left is named. A link is left alone when a new document is at the old path.

## 0.129.0 — 2026-12-31

### Added

- Sessions that share a checkout are told when they meet each other's work. Opening a file another live session changed and has not committed adds one line that says who and when. A Git command that would commit or discard files not recorded as this session's, such as `git add -A`, `git commit -a`, `git stash` or `git reset --hard`, is stopped once and lists them; the same command run again goes through. `guard: { sessions: false }` turns both off.

### Fixed

- `runlist sessions` credits a file to the session whose script changed it when the script keeps the folder and the file name apart, such as `R = 'src/'` and `R + 'a.js'`.

## 0.128.0 — 2026-12-31

### Added

- `runlist sessions` shows who works in a checkout and whose uncommitted files are whose, for when several agent sessions share one folder. It lists each session's name, plan and changed files, and the changed files no session is recorded for. `--mine` prints the files a session should commit and leaves out any another session also edited. `--file <path>` says who changed one file. The guard hook records file names and times in `.runlist/sessions/`, with words in a command that look like a file name, and never the command itself. Each edit or command in a project that uses Runlist takes about 0.1 s longer for it.
- A handoff whose work is already done says so. `runlist prompts` marks it `[LOOKS FINISHED]`, and picking it up says why: its plan is archived, or no open box is left where it points. Runlist reads the section from the `Owning plan: <path> § <heading>` line, or the whole plan when no section is named. It only tells you: nothing is archived for you.
- Picking up a handoff lists the plan's boxes ticked since it was saved, when Git tracks the plan. This and the plan's commits now also show for a handoff that names its plan only in its text.
- `runlist show <file> --agent-brief` with no section prints the file's outline and the command that briefs from one section, instead of refusing.

### Fixed

- Archiving, renaming or moving a document no longer leaves these links broken without saying so:
  - A link after an inline tag at the start of a line, such as `<a id="x"></a>[Plan](plan.md)`, is repointed. This works in the moved document and in documents that link to it.
  - Links in Markdown that Runlist does not manage are listed by file and line: files outside the doc roots such as a README or `.claude/commands/`, files with no frontmatter, and a record below its header. `--fix-refs`, or `runlist refs <old> <new> --fix` afterwards, repoints them. A file whose SHA-256 is written down is never edited.
- The error, misuse and journal logs no longer start a new file each time a different Runlist version writes. Two versions used in turn pushed out all the kept files within hours.
- For maintainers: a finished release records itself in `desktop/VALIDATION.md` and pushes that one commit to main, instead of leaving it to be done by hand.

## 0.127.0 — 2026-12-26

- `runlist boxes` lists every open box in live documents, by document, with the total and how many are blocked and partway.
  - `--label bug` keeps the boxes that start with that word, in any letter case, singular or plural, after bold marks, an ID or a `Partway <date>:`. Any word works. `boxLabels` in the config makes several words count as 1 label.
  - `--since <YYYY-MM-DD>` keeps the ones added since that day, read from Git. A box that moved to another document or changed its mark is not new. One that was reworded, or got the label since, is, and the command prints how many may be older boxes reworded.
  - `--status`, `--type` and file names narrow the list, `--count` prints only the totals, and `--json` prints it all as JSON.

## 0.126.2 — 2026-12-26

- Saving past a `maxPrompts` limit above 1 no longer archives the oldest prompt, which could still be wanted. The save goes through, says how many are waiting, names the oldest and gives the command that archives it. A limit of 1 works as before: saving archives the last one.
- `runlist prompts` gives each handoff 1 line: its name, the day it was saved when that is before yesterday, and its plan when the name does not say it. It no longer adds a line of text picked out of the handoff. `runlist prompts show <name>` prints the handoff.

## 0.126.1 — 2026-12-25

### Fixed

- The release tests no longer depend on which Git the computer has. That difference stopped 0.126.0 before it reached npm, so this version carries everything listed under 0.126.0.

## 0.126.0 — 2026-12-25

- `runlist config set maxPrompts <number>` limits how many saved prompts can wait, in any project, with plans or without. It is separate from planning.
  - Saving past the limit archives the oldest prompt and names it. One that another open session saved is left alone. Held prompts and subagents' handoffs do not count.
  - If more are waiting than a new limit allows, the command lists which would stay and which would be archived, and changes nothing until you add `--archive`. `none` removes the limit.
  - Turning planning on or off keeps the number. Before, keeping one prompt was possible only with planning off.
  - It replaces the `handoffs` setting. A config with `handoffs: 'single'` still keeps one, and `runlist config set handoffs single|list` still works.
- Runlist stops an edit only in this project's own Runlist documents, and only of the status at the top. In a project that uses plans, it also stopped edits to a `status:` line in ordinary files, in the text of a file, and in another project's `docs/` folder. A project's own `prompts/` files, such as `src/prompts/`, are no longer taken for saved notes, so they can be committed.
- The check on committing saved notes works from a folder below the top of the project. It missed them there.
- Install instructions say `runlist@latest`. With Node.js 18 or 20, npm could quietly install an old or empty Runlist.
- The README says when Claude's own resume and memory are enough, how to see that Runlist is working, where it works, and how to remove it.
- Asking Claude to save or pick up no longer brings an approval request for each step. Claude uses the plugin's save and pickup skills, so it asks once.
- "Pick up where we left off" in the main folder asks which note you mean when one saved in a worktree is newer. It took the older one.
- Every save says "Saved your place" and how to come back, not only the first. Claude no longer tells you to run a `runlist` command you may not have.
- In a cloud session, Claude tells you that a handoff must be committed and pushed, and offers to do it.
- The plugin's description says what you get. Its README says that `runlist.config.mjs` runs as code, what the check can stop, what is stored and what goes online.
- The plugin's commands allow only the `runlist` commands they use to run without asking. `/runlist:baton` can edit its draft and `docs/plans/` without asking, not every file.
- `runlist baton --separate` no longer archives the waiting handoff in a project that keeps one. It refuses and names the setting that keeps several.
- `runlist use --dry-run` of a handoff in a worktree's old `prompts/` folder shows where it will move, and no longer ends in an error.
- The desktop app finds a gmax installed with npm for its experimental search by meaning. It said gmax was not installed.
- For maintainers: a release picks a supported Git and checks the GitHub sign-in before it changes anything, and `node scripts/stamp-release-docs.mjs <version>` writes a finished release's validation notes for review.
- In Codex's sandbox, plan commands no longer treat an answer from Git as a failure when Node adds a permission error to it.

## 0.125.0 — 2026-12-25

- `runlist baton --start [<plan>|<name>]` writes a draft to fill in, from the project's template, and prints the command that saves it. The plan and its next step are filled in. Nothing in the project changes until you save.
  - If a handoff for that work is waiting, its text is at the end of the draft, and the save refuses until it has been dealt with.
  - The save refuses while a part of the template is blank, and names it. Change the parts in `runlist.templates.json` or the desktop app's Templates editor; the next draft follows, with nothing to reinstall.
  - The built-in template puts the next move at the top. A template can use `{{plan}}` and `{{next_step}}`; an older Runlist refuses a template file that has them.
- A save finds a handoff waiting for the same plan under another name, and refuses. `--replace` refreshes that one; `--separate` saves other work on the plan beside it. Before, a save by name checked only that name.
- A refreshed handoff keeps the date it was started. `created` was reset to the day of the refresh; `updated` holds that now, and ages count from it.
- `runlist prompts` groups the waiting handoffs by age, newest first, with the plan, what is next and when each was started and updated. What changed in the plan since the save is in `--verbose` and shown on pickup.
- Asking to baton now points the agent at `--start`.
- Handoffs work across Git worktrees, in projects that use Runlist for handoffs only. A handoff saved in a worktree is kept in the project's main folder, so any other worktree can pick it up, and deleting the worktree no longer deletes it.
  - Each worktree keeps its own waiting handoff. Saving in one never replaces another's; before, it could when the config was not committed.
  - Picking up takes this worktree's own handoff first, then the only other one. With several it lists them with their branches, and you choose.
  - A handoff saved elsewhere starts with the branch and folder its work is in, or says that the worktree is gone.
  - In a project that has plans but no settings file yet, a first handoff saved in a worktree sets up that worktree only, and says that it is kept there. Planning stays on everywhere else.
  - Handoffs already saved in a worktree move to the main folder with the next pickup there, or the next save if the worktree has the settings file. `runlist doctor` lists them.
  - A handoff committed on a branch stays with it: that branch's worktree lists it and picks it up.
  - When a name or path fits a file in the worktree and another handoff in the main folder, the command changes nothing and names both by their full paths.
  - `runlist setup` in a worktree without its own config no longer turns planning on in the main folder.
  - A session that may not write to the main folder, such as a sandboxed one, is told so instead of saving where the handoff would be lost.
  - Projects that use plans or commit their handoffs are unchanged.
  - Update Runlist everywhere the project is used. An older version sees every worktree's handoff without its branch, and refuses to save or pick up while several wait.
  - `runlist hud --json`, `runlist prompts --json` and `runlist baton --json` say where a handoff was saved.
- `/runlist:pickup` takes this worktree's own handoff first too, and `runlist prompts` names the branch of each one saved elsewhere.
- The first save in a project works inside Codex's sandbox. It said that it could not run Git.
- Session start answers for the folder Claude names in the hook's input. Before, a worktree session whose hooks run in the main folder was told about the main folder.
- `runlist doctor --claims --apply` releases a claim taken before the project's folder moved, or on a plan that is already `active`. It used to say "Released" and leave the claim. It also no longer takes a plan from the session working on it now to release an older claim.

## 0.124.0 — 2026-12-24

- On Windows without Git Bash, the Claude Code plugin's file check can no longer stop Claude from reading, editing or running commands when it cannot start. The plugin still needs Git for Windows to work there, and its README now says so.
- `runlist baton <name> draft.md`, without the `@`, saved the words "draft.md" as the handoff and archived the real one. It is refused now, with the command to run instead; so is `runlist new`.
- `runlist` on its own, in a project where nothing is saved yet, says what it does and how to start, instead of listing untagged files.
- `runlist save`, `resume`, `handoff` and `pickup` work: they are `baton` and `use`.
- `runlist prompts show <name>` shows the newest archived handoff saved under that name, and names the earlier ones. When nothing is waiting, `runlist use` says how to read the last one again.
- `runlist setup` and `runlist init` run in a subfolder of a Git project set up the project, not the subfolder. Setup used to fail there and leave files behind.
- Saving through Claude asks for fewer approvals.
- The README opens with handoffs, and says how to install the plugin from Claude Desktop's Code tab as well as from a terminal.
- `runlist update` shows what it is doing. In a terminal, everything it will update is listed from the start, and the line being worked on names the step and counts the seconds.
- `runlist update` moves the short name `rl` along with a pinned `runlist`. It stayed on the old version.
- When npm is set to wait before installing new versions (`min-release-age`), `runlist update` says so and how to skip the wait once, instead of showing npm's "no matching version" error.

## 0.123.0 — 2026-12-23

- The Claude Code plugin is ready for Anthropic's plugin directory, which claude.ai, Claude Code and the desktop app share.
  - It has no `bin/` folder, which claude.ai and Cowork refuse. Session start adds `runlist` to the commands Claude can run instead, after anything you installed yourself. In a session that never got that step, the plugin's commands and skills run the same copy by its full path.
  - It has a README that says what it runs, what it stores and when it goes online, and an icon.
- `runlist update` shows one line per thing it updates, with the old and new version, and a failure's reason under its line. `--verbose` shows every command as it runs, as before.
- `runlist update` works with npm 12, which answers with a list. It failed with "Invalid published Runlist version".
- A release stops when the plugin's launcher is missing, instead of keeping the last release's copy of `runlist`.

## 0.122.0 — 2026-12-23

- The Claude Code plugin brings its own copy of `runlist`, so installing the plugin is enough. `npm install -g runlist` is now only for your own terminal, Codex and OpenCode; a copy installed that way still comes first.
  - It needs Node.js 22 or newer. When Node.js is missing or older, session start tells Claude, which offers to install it, and `runlist` says the same instead of failing with a shell error.
  - `runlist update` run from the plugin's copy says that updating the plugin updates it.
  - `runlist install claude` and `runlist setup --host claude` no longer ask for a separate install.
- A plan file created moments after its folder was read is found under its real spelling. On Windows, whose folder times are coarse, it could be missed.

## 0.121.0 — 2026-12-23

- New projects that only save handoffs keep one saved place. Saving again replaces it and archives the last one, so there is no list to choose from:
  - The first save says how to come back, and that saving again replaces it.
  - Baton asks before replacing a handoff another open session saved, and stops when several are waiting. Subagent handoffs and held prompts are never replaced.
  - `runlist use` with no name resumes the saved handoff.
  - `runlist new prompt` refuses while a handoff is waiting, and the next baton archives a prompt saved this way. Both say so, and that `runlist config set handoffs list` allows a queue.
  - `runlist config set handoffs <single|list>` switches. Existing projects keep their list, as do projects that use plans and projects where a handoff was already waiting at the first save. Switching to `single` refuses while several are waiting.
- `runlist setup` first asks whether to save your place between sessions, or to save your place and manage plans. `--handoffs` and `--planning` choose without the question; `--yes` alone still sets up planning.
- `runlist setup --handoffs` sets up a folder without Git, which a first handoff cannot do alone. Claude asks once, then runs it. A home folder, a whole disk or a folder of projects is refused.
- `runlist setup --handoffs` in a project that uses plans turns planning off and leaves the plans on disk. It refuses while a plan is being worked on, and never rewrites a config with settings of its own.
- `runlist doctor` in a handoffs-only project leaves out plans, hubs and the index, and lists the handoffs that are waiting.

## 0.120.1 — 2026-12-23

- Handoffs: saving works in a clone or a new worktree of a handoffs-only project. The settings file is committed and the handoffs usually are not, so `docs/prompts/` was missing there and `runlist baton` stopped with "Configured docs root cannot be resolved". The first save now makes the folder.

## 0.120.0 — 2026-12-23

- `runlist split --to child` leaves the new plan ready to work and the parent listing it:
  - The child takes its title, summary, current state and next step from the section, its status from the parent, and opens with a line saying what it owns. Its lines sit under `## Work`, without the `From ...` headings.
  - The parent lists each child and what it owns under `## Child plans`.
  - Each live plan the moved lines link is related to the child both ways, as is the parent's own parent when that plan lists the parent.
- `runlist split --section <line>` also takes a list item. The item stays, and the lines nested under it move with their shared indentation removed.
- `runlist split` renames a repointed link whose text opened with the plan's name, and follows line numbers written in prose, such as `garden.md line 20` or `lines 20-22 of Garden`.
- Windows: archiving or renaming a tracked document stages the move in Git again. Since 0.100.0 the document was taken for an untracked one, so Git showed a deletion and a new untracked file.
- Windows: the first handoff saves in a folder whose path uses a short name, such as `RUNNER~1`. It was refused as a different Git working tree.
- Windows: `install` and `update` run a host's `.cmd` launcher from a path with spaces, and no longer print Node's DEP0190 warning.
- `runlist show` on a plan with dependencies builds the index once instead of twice.
- `runlist agent-context` no longer fails in a large repository whose claims and owned plans need more than 16384 bytes. A `--max-bytes` you set is still kept or refused.
- Guarded local commits accept Git 2.56.1 and later 2.56 maintenance releases on macOS.

## 0.119.1 — 2026-12-22

- `runlist archive <file> --closeout-template` now adds the `## Closeout` from your own plan template when it has one, with its subheadings and comments. Placeholder text is added as comments, so archive still refuses until someone fills the closeout in. Without one, or if the template cannot be read, the standard closeout is added as before.

- The Claude Code skill description now names `plans` as the first step, matching the workflow it teaches. `runlist briefing` stays the comprehensive view.

## 0.119.0 — 2026-12-20

- Archiving a plan now requires an outcome under `## Closeout`. Use `runlist archive <file> --closeout-template` to add a missing section. Open deploy blockers and outstanding deployments reported by the optional `owedDeploys` hook prevent archival, including with `--force`.

- A plan can stand alone or have one `parent_plan`. `runlist children` lists the plans that name that parent. Other hubs can rank those plans independently. If `runlist check` reports multiple parents, keep the owner in `parent_plan` and move other links to `related_plans`.

- The optional Claude Code mod in `plugins/runlist-questions` shows open questions raised for the current session. Other mods can use the same reader and renderer beneath their own content.

- Projects can set `limits.planLines` and `limits.planKB` independently and exempt plans from both caps with `limits.exclude` path globs. Plan cards show overages and `runlist doctor` lists the largest sections. Use `runlist doctor --caps --check` in CI and `--caps --write-baseline --apply` to record or lower allowances for existing oversized plans.

## 0.118.3 — 2026-12-18

- Runlist Desktop now uses a cobalt icon with stacked cards and a handoff arrow.
- `runlist question raise` and `runlist question code` count a question's number as used only where a list item or table row of the plan body starts with its ID (`- WXY-Q1 was ruled.`, `- ~~**WXY-Q1** ...~~`). A paragraph that starts with the ID (`WXY-Q1 covers ...`), a frontmatter value and a line inside a code fence no longer refuse the question as a reused number.

## 0.118.2 — 2026-12-14

- Under a rootless Docker daemon, the folder permission repair after each `npm run check:linux` run reaches every cache key folder under `.runlist/docker/cache/`, not only the run's own, so folders left by keys no run uses any more become writable and removable by the host user again. It still takes only the run's own cache lock. A key folder the repair container cannot enter is skipped with 1 line in `permissions.log` and does not fail the run.

## 0.118.1 — 2026-12-14

- `runlist show <file> --section "<heading>" --agent-brief` lists each cited file once under Code map, where it is first cited, with its `:line` suffixes merged in first-seen order (`a.mjs:1-2, :9`); a file cited only bare stays bare, and the limit of 40 counts files.
- `npm run check:linux` works with a rootless Docker daemon. The container's user is then a subordinate uid on the host, so the runner works out that uid from `/etc/subuid` and grants it access (with `setfacl`, default entries included) to the run's `artifacts` folder and the cache folders it mounts writable. A rootless host with no subordinate uid range or no `setfacl` stops before the build with 1 line naming what is missing. The cache key folder gets the same entries and the container may read the source snapshot, so a host umask of 077 works. After each run, passed or failed, a short container running as the folders' owner restores the inherited entries and the ACL mask that tools in the container cut, so the host user can write and delete every folder under the cache and `artifacts`; this also repairs folders left by earlier runs under the same cache key. `run.json` records `permissionsRepaired`, and a failed repair exits nonzero without changing `passed`. A rootful daemon is unchanged.

## 0.118.0 — 2026-12-14

- `runlist show --agent-brief` prints a brief outline for one sub-agent: Goal, Code map, Already decided, Scope, Checks and Plan section, each with a line of guidance. `runlist show <file> --section "<heading>" --agent-brief` quotes that section with its line numbers under a stamp naming the path, lines, heading and the file's last commit (and any uncommitted changes), and lists under Code map the files it cites that exist, `:line` suffixes kept, at most 40. `--json` returns `{ operation, origin, path, heading, lines, commit, paths, brief }`. A repository can replace the outline under `handoff:brief` in `runlist.templates.json` or the desktop Templates editor; `{{paths}}` and `{{section}}` mark what is filled in.
- The child handoff outline (`runlist baton --subagent --template`) has a Code map heading between Evidence and Boundaries, for the files and line ranges that mattered.

## 0.117.0 — 2026-12-13

- **A folder of repositories works as one place.** List the repositories in the folder's `.runlist/workspace.mjs` (`export const members = { app: 'app', infra: 'infra' }`), and a session opened in that folder runs each command in the member that owns it: a path inside a member, or `--repo <name>`, picks it. `plans`, `prompts`, `hud`, `briefing` and other reads with no owner show every member under its name, capped per member (`maxLines`). A write with no owner is refused with the member list. A handoff saved in the folder stays in its `.runlist/prompts/`. The hook guard checks a tool call in the member that owns its file. `runlist workspace` lists the members with their open plan and prompt counts. Inside a member, a reference field can name `<member>:<path>`: `check` resolves it, a hub shows its live status, and a member not checked out is reported, not an error. A session inside any repository is unchanged.
- Semantic search accepts a native gmax executable (the Rust `gmaxd`, also run as `gmax`) as well as Node with gmax's `dist/bin.js`. In Settings, leave the Node path blank and choose the executable; automatic discovery takes a native `gmax` found on `PATH`. Runlist recognizes it without running it (its name, an executable ELF or Mach-O header and a size limit), starts it directly as `gmax mcp --existing-index-only` with the same sanitized environment plus `GMAX_RUST_MCP=1`, and tells a changed file by its file details and first 64 KiB.

## 0.116.0 — 2026-12-06

- `runlist hubs` shows the coordination hub dashboard, and `runlist hub <hub>` shows a hub's plans. Use `runlist hub show|next|add|remove|reorder` for explicit actions. The legacy `runlist lists` and `runlist list` commands keep their dashboard selection and JSON output.
- `runlist new hub <hub> --hub a,b,c` scaffolds an ordered hub with a `hub:` array and child plans. Legacy `--runlist` still writes `runlist:` and existing arrays still work. `runlist doctor --migrate-hubs` previews converting live ordered hubs to `hub:`. Pass `--apply` to write the changes.
- **The standalone CLI now requires Node.js 22 or newer.** Upgrade Node before updating Runlist on a machine that still uses Node 20.
- The default plan template explains how to organize Roadmap → Hub → Plan → Child plan and record handoffs between plans.
- The desktop bundles Node.js 26.14.0 LTS and uses Tauri 2.13.0.
- `runlist question raise` and `runlist questions <plan>` on a plan with no question under a Questions heading name the Q items it lists elsewhere, with their lines, and where to move them.

## 0.115.1 — 2026-12-02

- `runlist prompts` in a terminal too narrow for its rows puts each prompt's plan on its own indented line, shortened from the left to fit, instead of letting it wrap. `--verbose` does the same for a row that does not fit. Piped output is unchanged.

## 0.115.0 — 2026-12-01

- `runlist baton` with no name, in a session that claimed a plan, says the handoff is named after that plan and how to name it for other work instead (`runlist baton <slug> @<draft-file>`). `--json` carries `namedFrom`: `owned-plan`, `plan` or `slug`.

## 0.114.0 — 2026-12-01

- A plan over `planSize.problemKB` (100 KB) is a warning, no longer an error, so `runlist check` does not fail for size. The message suggests consolidating the plan or splitting it into child plans (`runlist split --to child`) or a history record (`runlist split --to record`), and still lists its largest sections. A status that silences warnings still shows it.
- `runlist show <file> --from <line>` reads the file from that line without `--section`, under the same 500-line and 60 KB caps, and prints the command that continues it.
- `runlist show` prints the open-box count above the outline (`Open boxes: N of M, listed after the outline`), so a read cut by `| head` still sees it.

## 0.113.0 — 2026-12-01

- A box carries 1 of 6 marks, each non-done mark with a required tail: `[ ]` open, `[x]` done, `[~]` started (its text leads with `Partway <date>:` and where it stopped), `[!]` blocked (`blocked: plan:`, `decision:`, `external:` or `deploy:` and what), `[-]` closed with nothing owed (its reason) and `[>]` moved to another plan (`moved:` and a link to the plan that owns it). Started and blocked boxes count as open; closed and moved boxes leave the count. `runlist check` warns on a missing tail, a `moved:` link that does not resolve and any other mark; `runlist show` labels started and blocked boxes.
- `runlist blockers [--json]` lists every blocked box in a live document, grouped by its blocker, the one holding the most boxes first.

## 0.112.0 — 2026-12-01

- Flags are removed: `runlist flag`, `runlist flags`, `check --flag`, `xref --check --flag`, the hud flag line, and flag records in the desktop app. Existing `.runlist/flags.jsonl` files are left on disk and no longer read.
- A checkbox is `[ ]` or `[x]`. Any other 1-character mark, such as `[~]`, `[/]` or `[-]`, still counts as an open box, and `runlist check` warns on it in a live document with its lines; archived documents are not warned.
- A checkbox inside an HTML comment (`<!-- -->`) is no longer counted, ticked or listed as open.

## 0.111.0 — 2026-11-28

- `runlist lists` (alias `runlist list`) shows the runlists, one row each: name, status, how many live plans it holds, age and the next plan a session can start. A runlist's plans are the ones it ranks (`runlist:` or `## Order of operations`), then the plans whose `parent_plan` names it, then the live plans in its `related_plans` that are not runlists themselves. `--json` gives `plans` and `nextPlan` per list.
- `runlist lists show <list>` lists a runlist's plans, one line each with status, age and the start of its next step. `runlist lists next <list>` starts its next plan, and `add`, `remove` and `reorder` change what it holds, as `runlist runlist` did.
- `runlist runlists` and `runlist runlist` are removed. Plain `runlist` still lists documents by status; that view no longer answers to `runlist list`.
- `runlist children <plan>` (alias `runlist child`) lists the live plans whose `parent_plan` names the plan, by status and then the most recently updated.
- `runlist show <plan>` lists the plan's children on its card.
- `runlist plans --tree` prints every lead plan with its children under it, then the plans whose parent is not a live plan, then the plans with no parent.
- `runlist parent <plan> <parent>` sets a plan's `parent_plan` with a path relative to the plan, and `--clear` empties it. It refuses a parent that is the plan itself, sits under the plan, or is not a plan.
- `runlist new plan <slug> --parent <plan>` writes `parent_plan` on the new plan. A plan made without it prints a line saying it has no parent and how to give it one.
- A runlist's body link to a section of a plan (`plan.md#phase-2`) reads as that plan, and a runlist is no longer called ready for archive while one of its plans is missing.

## 0.110.1 — 2026-11-28

- A bare name resolves to its document when a folder of the same name sits in the repo root or a docs root: `runlist show gallery` reads `docs/plans/gallery.md` past `docs/modules/gallery/`, where it failed with `EISDIR`. Every verb that takes a document resolves this way, `set`, `archive`, `split`, `tick`, `history`, `diff`, `deps`, `summary`, `use` and `question` among them, and `export` now takes a bare name too. A name that still matches more than 1 document by basename is refused in 1 line naming each.

## 0.110.0 — 2026-11-28

- `runlist check` warns for a body link whose `#anchor` matches no heading or `<a id>`/`<a name>` in its target, Markdown files only, naming the link's file and line, the target file and, when one is close, the nearest heading and its line. Slugs are GitHub's: lowercased, everything but letters, marks, digits, `_`, `-` and spaces dropped (so `§`, dashes and emoji go), spaces to `-`, and a repeated slug numbered `-1`, `-2`. Same-file `#anchor` links are checked; `#L12` line fragments, external URLs and archived documents are not.
- `runlist check` warns when a heading ends in a count, `(7)`, and its section holds a different number of top-level list items and table rows, subheadings included; a year, a commit number or a clause like `28(3)` is not read as a count.
- `runlist check --flag` puts these 2 warnings on the flags list as `warn`, at their line, and resolves them when they are fixed.
- `runlist check` reads each line citation between documents, `<doc>.md:N`, `:N-M`, `:N,M`, `#LN` and a bare `` `:N` `` after one on the same line, against the target as of the commit that last changed the citing line (git blame), and warns when the cited text is no longer at N: where it is now in the same document (placed by git's diff, or by its text found there once), the other document a move sent it to (a file a later commit to the target changed, a file its `Moved to` lines link, or an uncommitted file while the target is uncommitted), edited in place, in more than 1 place, gone, or past the end of the target when written. A bare name is taken as the 1 live document of that name. Uncommitted citing lines are not read.
- `runlist check --fix-citations` rewrites the numbers placed in the same document, and only on a line where every drifted citation is placed; `--dry-run` previews. `--flag` puts the drifted citations on the flags list as `warn`.
- `citations` in config: `skip` globs, `skipArchived` and `skipDated` (both on) name the citing files that are neither read nor rewritten; `false` turns the pass off. Blame, diffs and history are cached under the state directory.
- `runlist split <plan> --section <heading> --to record [topic] | child <slug> | <plan>` moves 1 section of a plan whole: to a dated record beside it, to a new child plan made by `runlist new plan` with `parent_plan` and `related_plans` both ways, or to the end of an existing plan before its Version History. The heading stays with 1 pointer line. Links to the moved headings are repointed in every document, line citations into the plan follow their text as `check --fix-citations` reads them, and a typed count the move made untrue is corrected. It previews by default and writes with `--apply`. It refuses an open box bound for a record, and a block matching `split.rulings` or `split.holds` in config, unless `--allow open-boxes,rulings,holds` names the kind.
- Before it writes, `runlist split` checks that each moved line landed once, unchanged but for link paths and citations, that the plan kept every other line, and that each relative link on a moved line reaches the file it reached before, or the new place of the anchor it named; a link inside code is not checked.
- Moving or renaming a document rebases links on list lines nested 4 or more spaces deep (`    - item` under `- item`, `     - item` under `   - item`): they were read as indented code and kept their old paths. `rename`, `archive` and `split` all rewrite them now; a line indented 4 or more past its list item's text is still code.

## 0.109.0 — 2026-11-27

- The release script watches the publish run again when its own status request fails while the run is still going, so 1 failed request no longer stops a release for a resume.
- `runlist questions` lists the questions plans put to a person, read from each plan's Questions section: every open one, every question of a named plan, or 1 question by its ID (`ABC-Q3`, `abc q3`, or the older `ABC-3`). Each row says whether `next_step` names it and how many open boxes it holds; `ABC-3.2` never names `ABC-3`. `--raised` and `--session <id>` list the questions raised on this machine, `--all` adds the open and held decision records, and `--json` prints the rows as data. The heading, the fallback heading, the ruling words and the code field come from `export const questions = { ... }`.
- `runlist question raise <plan> <n>` raises a question for a session, 1 file per session and question under `.runlist/questions/`, and `runlist question code <plan> [<CODE>]` gives a plan a code of 2 to 4 capital letters and digits and writes `<CODE>-Q<n>` beside each open question. A new code is never one another plan holds or numbers its own items with, archived plans included.
- `runlist show` lists a plan's open questions, each with the open boxes it holds and whether `next_step` names it (`questions` in `--json`, with the held boxes' lines). The pickup card lists the first 5 the same way, and its Open Questions count now reads the questions rule: numbered items under any Questions heading, answered ones left out, where it counted every bullet under `## Open Questions`.
- The desktop app's Decisions list carries each open question beside the decision records, with the boxes it holds; its detail is read only, since a question is answered in its plan.
- `runlist check` warns when every open box of an `active` plan names an open question, and names `awaiting` as the status that says so.
- A question's held boxes are counted outside code fences, as the brief counts open boxes.
- A box or `next_step` that writes a list or range of questions, `Questions 1 to 5`, `Questions 8 and 9` or `Questions 1, 3 and 5`, names each question in it, so the boxes a question holds and whether `next_step` names it count it.
- `runlist new decision <plan> --question "…" @record.md` writes a question: a numbered item `<CODE>-Q<n> **<question>?** <record>` at the end of the plan's Questions section (a `## Questions` is created when there is none), with the plan's `question_code:`, given first when it has none, and the next number no question of the plan has used. It no longer writes a `D` record, a `Disposition:` line or a register row, `decisions.prefix`, `section` and `register` no longer shape what it writes, `--answers` is added to the record's end and is never required, and `--disposition held` is refused. Decision records a plan already holds stay as written and `runlist decisions` still reads them.
- Decision IDs and written ranges take codes of up to 4 letters, or 2 to 4 letters and digits before a hyphen: `MLAS-2 to MLAS-5` names `MLAS-3`, and `PTR-2.3` does not name `PTR-2`.

## 0.108.4 — 2026-11-24

- `runlist update` follows the persistent CLI on PATH, verifies the version after an npm-global or pinned update, and reports checkout links and conflicting aliases.
- `runlist doctor --hosts --live` and Codex plugin updates report trust and enablement for Runlist hooks. A failed backup cleanup now leaves the newly published Codex plugin in place.
- `bulk-tag` preserves existing fields, derives missing status from the retained type, and reports failed writes with a nonzero exit. Explicit paths skip the docs-tree scan and are checked before writing.
- `watch` refreshes after the final save in a burst, including edits during startup.
- A claim held by a Codex conversation is judged dead once Codex has archived that conversation, so session start names it and `doctor --claims --apply` releases it. An idle conversation stays unjudged, and `doctor --claims` shows when it last wrote.
- `doctor --claims` counts only claims with no recorded owner as ones it cannot judge. A claim held by a running session is no longer listed there, and `--apply --older-than` no longer releases it.

## 0.108.3 — 2026-11-17

### Fixed

- The status-edit guard previews supported simple `sed -i` substitutions before
  refusing them. Link corrections containing `status` pass when lifecycle lines
  stay unchanged; actual status changes, including long `--in-place` forms,
  remain refused. Unsupported status-related programs retain their refusal.

## 0.108.2 — 2026-11-14

### Fixed

- Baton commit hooks can return a notice when repository policy defers the
  commit. Failed hooks retain the saved handoff without suggesting a Git
  command that could bypass that policy.

## 0.108.1 — 2026-11-12

### Fixed

- `runlist rename` repoints links in records under an excluded records folder
  (`history.recordDirs`, default `assets`), in their frontmatter and first 8
  lines only, as a lifecycle move does. Its dry run names each record it would
  change.

## 0.108.0 — 2026-11-11

### Added

- `runlist history <plan>`: where a plan's past lives, read-only. It lists the
  plan's records (the files in `<dir>/assets/<slug>/`, and records elsewhere
  whose first 8 lines link the plan), the plans before and after it (a
  `supersedes`/`superseded_by`-style frontmatter key or a cue word beside a
  link, read both ways, then other archived plans linked either way), the
  documents that link it, the commits on the plan and its records folders
  (newest first, `--limit N`), and its decisions as `runlist decisions` reads
  them; an archived plan, which `decisions` skips, is read alone. `--all` and
  `--json` as elsewhere.
- `runlist history --find "<text>"`: every Markdown file under the roots that
  holds the exact text, record folders included; the commit that first wrote
  it, from `git log -S` scoped to those files, the plans they belong to and
  those plans' records folders, so text moved from a plan into a record still
  finds the commit that wrote it in the plan. When the oldest commit renamed a
  file into that scope, the old path is added and the search runs again, up
  to 3 times. Then the plan it came from, and the
  commit messages naming it. `git log -S` runs only when 25 files or fewer hold
  the text, since with no path it walks every commit's whole tree.
- Records folders are named by `export const history = { recordDirs: [...] }`
  (default `assets`). When `excludeDirs` lists one, every other command still
  skips it.

### Fixed

- Archiving a plan (and any other lifecycle move) repoints its links in record
  files under an excluded records folder, frontmatter or not. Those files were
  never read, so a record's link to its plan pointed at the old path. Only a
  record's frontmatter and first 8 lines are rewritten; the rest stays byte for
  byte, because a record can be a verbatim copy or have its sha256 pinned. The
  dry run names each record it would change.

### Changed

- The generated index's archived section no longer prints how many docs are
  archived or how many highlights it shows. The total changed on every archive,
  so each archive rewrote that line of a committed index as an unrelated diff.
  `runlist list` and `runlist json` still give the totals.

## 0.107.0 — 2026-11-09

### Added

- `runlist tick <file> <line|text>` closes one checklist box (`- [ ]` or
  `- [~]` to `- [x]`), named by the line number `runlist show` prints or by a
  piece of its text. `--undo` reopens a box and `--note "<text>"` appends the
  evidence to the box line. It writes the working tree only and never stages or
  commits. A missing or ambiguous item is refused with the candidate boxes.
- Per-status `requiresClosedBoxes` in `types.<type>.statuses`: `runlist set`
  (and the deprecated `status`) refuses that status while the document has an
  open box, naming the count. A string value is the line the refusal prints,
  with `{slug}` and `{path}` filled in. `--force` sets the status anyway.

## 0.106.0 — 2026-11-09

### Added

- Versioned read-only `runlist/gates` package interface for consumers: the
  shared declaration parser, gate reader, configuration loader and index,
  with `GATE_API_VERSION = 1`. Consumers can check capabilities instead of
  maintaining another parser or importing checkout-specific source paths.

- Explicit Markdown gate diagnostics in `deps`, `unblocks`, `show`, bounded
  `agent-context`, and ranked pickup output. `dependencyField` defaults to
  `depends_on`, separate from context reference fields. Plan fragments and
  linked decision records remain identifiable; unknown and external requirements
  remain unevaluated. Empty metadata differs from an explicit `none: reason`.
- Typed gate paths participate in rename/archive reference repair without
  rewriting external descriptions or introducing reciprocal prerequisites.

### Fixed

- Dependency trees expand each shared node once and bound traversal/output,
  reporting shared references and explicit truncation. Depth accepts 0 through
  64 and rejects invalid values. Existing JSON relationship keys retain their
  meanings; gates and truncation metadata are additive.

## 0.105.0 — 2026-11-08

### Added

- `runlist set` writes `next_step` and `current_state`: `runlist set <file>
  --next-step "…" [--current-state "…"]` writes them in place and leaves the
  status and any claim alone, and `runlist set <status> <file> --next-step "…"`
  writes them in the same step as the status change. Each takes one line
  within the caps `runlist check` reports (800 and 1500 characters). A plan
  another session holds is refused exactly as a status change is. They do not
  combine with `in-session` or an archive status. `runlist set <file>
  <status>` now says the status comes first.
- `runlist baton --done --next-step` and `--current-state` now check the
  same 800 and 1500 character caps before writing.
- `runlist show --section` takes a heading by its leading number (`6.4`,
  `6.4.`, `Phase 3.5`, `A4`), and ignores trailing `[n/m]` box tallies, so a
  heading copied from the outline matches. A number, prefix or substring
  that more than one heading meets is refused with the candidates listed;
  repeated exact headings still read the first.
- `runlist docs` names the commands for reference docs instead of a generic
  unknown-command error.

### Fixed

- `runlist show` prints the pointer to the active phase's section (`Next:
  runlist show … --section …`) under the card, above the outline, so `| head`
  keeps it. A heading that already ends in its own box tally no longer gets a
  second one in the outline.
- The prompt guard also catches `sed`, `awk`, `grep` and `rg` reads of a
  saved prompt and points to `runlist prompts show`; `sed -i` stays an edit.
  A prompt path outside the repo, or behind an unexpanded `$` or `~`, is no
  longer logged as this repo's trip, so the SessionStart misuse recap counts
  only this repo's.

## 0.104.8 — 2026-11-08

### Added

- After a release installs the CLI, it finds every `runlist` and `rl` that
  the host's interactive login shell, its non-interactive SSH shell or the
  release process can run, plus those in each npm global prefix on those
  PATHs, under every nvm Node version and in `~/.local/bin`, and reads each
  one's version. This runs on the release host and on each `cliHosts` entry.
  A copy at another version, or a shell that runs neither, keeps the host owed
  and the release resumable, and the report names each stale path with the
  command that removes it; nothing is removed. `node
  scripts/check-cli-copies.mjs <version> [--host <ssh>]` runs it on its own.

## 0.104.7 — 2026-11-07

### Added

- A host other than the release Mac can run the whole release itself and
  hand only the Mac app's build, signing, notarization and publication to a
  remote desktop release host, named as `desktopReleaseCommand` (an argv
  array) in the private release config or as
  `RUNLIST_DESKTOP_RELEASE_COMMAND`. The command gets the version and commit;
  this host then verifies the public release against its downloaded manifest.
  A non-zero exit keeps the release resumable, and exit 112 is reported as no
  desktop session on that host. On the Mac nothing changes.
- With the private public-content key present, release preflight runs
  `check:public` on the tree, so a private name stops the release before the
  tag is cut instead of in the publish workflow after it.

## 0.104.6 — 2026-11-07

### Fixed

- A release that reruns its failed publish run now waits for the rerun to
  register before watching it, instead of reading the failed attempt and
  stopping as incomplete.
- `npm run release:resume` run from another host fast-forwards the release
  host's checkout to origin/main before resuming, so a fix pushed from here
  mid-release no longer makes its push a non-fast-forward. A version commit
  the release host has not pushed stays as it is; a diverged checkout is
  refused with what to merge.
- Repository root discovery honours `GIT_CEILING_DIRECTORIES` as git does: it
  never steps up into a folder the variable names, so runlist and git agree
  on the root. The root test preload and the desktop test helper set it to the
  temporary folder, so a fixture project in a temporary folder inside a Git
  repository, such as a home folder kept under Git, stays its own root. Before,
  it resolved to the enclosing repository and desktop and CLI tests failed.
- `runlist update`, `runlist install codex` and the release's host step find
  a Codex CLI that PATH does not name, in `~/.local/bin` or in any nvm Node
  version's `bin` folder (newest first, `NVM_DIR` honoured). A release run
  with another Node first on PATH stopped with "codex CLI not found" after the
  plugin files were already updated. When none is found, the reason names
  every place it looked.

## 0.104.5 — 2026-11-07

### Changed

- `check` no longer fails on broken references inside archived documents and
  prompts. A document is archived when it lives in the archive folder or carries
  an archive status its type declares. Its dead frontmatter refs and body links
  stay as dated records: they leave the error list, the exit code and every
  command that counts errors (`doctor`, `fix-refs`, `agent-context`, `briefing`,
  `hud`, `stats`, `check --flag`), and `check` prints their count on 1 line
  ("N broken references in archived documents, not checked"), with
  `archivedBrokenRefCount` in `check --json`. A live document's broken link
  still fails, including a link to a missing file in the archive.

### Fixed

- Updating the Codex plugin no longer fails with EACCES on a host that runs the
  CLI from a read-only package copy. The copied plugin keeps owner write
  permission, and an old read-only install is made writable before it is removed.
- `agent-context`, `briefing`, `check` and the other commands that build the
  full index are faster on a large corpus, with the same output. A warm build
  no longer reads again a cached document that no shape check reads (closed
  plans and docs, prompts, research); each body-link target is checked on disk
  once per build instead of once per link; `walkSections` finds section ends in
  1 pass and joins a section's body only when it is read; the docs-root lookup
  orders the configured roots once per config; plan-size messages group
  thousands without building a number formatter per call; the ownership check
  lists each directory again only after it changes; and `agent-context` ranks
  "Did you mean" candidates only for the issues it prints. On a corpus of about
  7,600 documents, warm medians went from 1.74 to 0.94 s for `agent-context`,
  1.46 to 0.87 s for `briefing` and 4.27 to 2.81 s for `check`.

## 0.104.4 — 2026-11-07

### Added

- `npm run release [-- minor|major]` releases from any host. On the qualified
  Apple Silicon Mac it runs `npm version` in place. Anywhere else it drives the
  Mac named as `releaseHost` (`ssh`, `checkout`, optional `node` and `env`) in
  the private release config: it checks that this checkout is clean, on `main`
  and pushed, and that the Mac's checkout is clean, has no incomplete release
  and fast-forwards to `origin/main`; it refuses while a release tmux session
  runs there or when no tmux server does. It then starts `npm version` in a new
  tmux session on the Mac, streams `~/runlist-release-<version>.log` until
  `release-exit=`, exits with that code and, on success, fast-forwards this
  checkout. `--attach` re-follows the release after a dropped connection,
  `--dry-run` prints every check and the command it would start, and
  `npm run release:resume` forwards to the Mac when the Mac holds the release
  intent. `npm version` run directly off the Mac now fails in preflight with a
  message naming `npm run release`.

## 0.104.3 — 2026-11-07

### Fixed

- When the `codex` CLI cannot be found, host verification reports only that
  the installed Codex plugin is unverified, not also "codex integration has
  X, expected X" for a matching version.
- The release no longer stops at "waiting for registry" while npm is still
  propagating the new version. The check asks the registry directly
  (`npm view --prefer-online`) instead of npm's local metadata cache, and waits
  up to 15 minutes (`RUNLIST_REGISTRY_WAIT_SECONDS`) with a progress line every
  10 seconds instead of about 2 minutes.
- A release now refreshes and verifies the host integrations already installed
  on every `cliHosts` machine, not only on the machine that ran it. After a
  host's CLI install, the installed CLI runs the same exact-version host update
  over SSH. Plugins in every Claude config folder are found, including ones
  outside `~/.claude` such as `~/.claude-work`. A host whose refresh fails is
  reported as owed, and `npm run release:resume` retries it. No new host is
  adopted. The refresh puts `~/.local/bin` on PATH, since a non-interactive SSH
  shell often leaves it out, and that folder holds the `runlist` links the
  install just selected and host CLIs such as `codex`. Config folders that
  share 1 plugin folder are updated once.
- `runlist update` no longer refuses to update the Claude plugin when the first
  `claude` on PATH is a wrapper script and exactly 1 native Claude Code binary
  is known. It runs that native binary with each profile's
  `CLAUDE_CONFIG_DIR`. An explicit `--claude-bin` wrapper, or more than 1
  native binary, is still refused.

## 0.104.2 — 2026-11-05

### Added

- A release installs the new CLI on every machine listed as `cliHosts` in the
  private release config, not only on the machine that ran it. Over SSH, each
  host fetches the release tag into its checkout, prepares that commit with
  `scripts/prepare-local-cli.mjs` and points its `runlist` and `rl` links at
  it. A host that cannot be reached or refuses is reported as owed, and
  `npm run release:resume` retries it. A release host other than a Mac
  installs the same way instead of with `npm install -g`.
  `scripts/prepare-local-cli.mjs` reads both the npm 10 and 11 list and the
  npm 12 object from `npm pack --json`, and runs when started from a folder
  behind a symbolic link, such as a macOS temporary folder. A host whose
  install selects no link is reported as owed.

### Changed

- `runlist prompts` asks Git only about plans whose file changed after a
  prompt about them was saved, and starts its history window at the earliest
  of those prompts. A plan untouched since its prompt now reads
  `no edits since save (file clock)` without a Git call, where a tracked one
  read `no commits since save` before. The `git log` call over the remaining
  plans is still most of the step's time.
- Commands whose output carries no issue messages, such as `briefing`,
  `context`, `stats` and the text lists, no longer rank "Did you mean"
  candidates for every broken reference. `check`, `doctor`, `json`,
  `agent-context` and any `--json` output still do, and rank each missing
  target once per reference type instead of once per reference. Their output
  is unchanged; `briefing` took about a fifth less time in a 7,500-document
  repository.

## 0.104.1 — 2026-11-05

### Fixed

- `runlist check`, `briefing` and `agent-context` no longer resolve the
  repository root and every `externalBodyLinkRoots` entry again for each
  Markdown body link. An index build resolves those roots once and looks up
  only each link's target, which took about 45% off `agent-context` and
  `briefing` and a third off `check` in a 7,500-document repository. Results
  are unchanged.
- `runlist prompts` reads each file's frontmatter with one read of at most
  16 KB instead of one byte at a time, which cut its run time by more than half
  in the same repository. The listed prompts are unchanged.

## 0.104.0 — 2026-11-05

### Added

- `runlist check` and `runlist doctor` flag plans too large for an agent to
  read: a warning over 50 KB and a problem over 100 KB, each listing the plan's
  largest sections with their line and size, largest first. A section bigger
  than the warning limit is listed by its subsections. Archived plans are
  skipped and nothing is edited. Set the limits with
  `export const planSize = { warnKB, problemKB, sections }`, or turn it off
  with `planSize = false`.

## 0.103.0 — 2026-11-02

### Changed

- The Codex hooks now live in your `~/.codex/hooks.json` instead of the plugin,
  so they stay trusted across runlist updates. Codex reset trust for plugin hooks
  whenever the plugin changed, which turned them off until they were re-trusted.
  `runlist install codex` and `runlist update` add them and leave your other
  hooks in place. Trust them once more in `/hooks` after this update. Codex will
  no longer ask you to review the hook scripts when an update changes them.
- `runlist install codex --remove` now takes those hooks out of `hooks.json`.
  `codex plugin remove` alone leaves them running.

## 0.102.0 — 2026-11-02

### Added

- `runlist plans` shows who holds each in-session plan: `yours`, `other`, `gone`
  or `no claim`, with the same state as `claim` in `--json`. `no claim` means no
  claim on this machine; claims do not travel between machines.
- `runlist doctor --claims` lists in-session plans with no claim, and `--json`
  gives them as `unclaimed`. `--apply` leaves them alone.
- Taking over an in-session plan with no claim on this machine now prints a
  warning that another machine's session may hold it, through `use`,
  `set in-session` and consuming a linked prompt. `use --json` gains `adopted`.

### Fixed

- The plan card named `runlist set in-session <path> --full`, which fails with an
  unknown flag. It now names `runlist use <path> --full`.
- `runlist use` on a plan you already hold no longer prints
  `Started (in-session → in-session)`.

## 0.101.0 — 2026-11-01

### Added

- The OpenCode plugin adds the same save and pickup hint Claude Code gets:
  asking to baton or to pick up saved work gives the model the exact steps,
  and any other prompt adds nothing. Run `runlist update` or
  `runlist install opencode`, then restart OpenCode.

### Changed

- `runlist set --help` and the error for `runlist set <file> next_step …` now
  say that `set` only changes status, and how to change `next_step` and
  `current_state`.

## 0.100.2 — 2026-10-30

### Fixed

- The README and desktop Air notes no longer link to documents outside this
  repository; those links could not resolve for anyone else.
- `npm run check:public` now fails on a Markdown path that climbs out of the
  repository.

## 0.100.1 — 2026-10-29

### Fixed

- Claude handoff guidance names the commands Claude Code registers,
  `/runlist:baton` and `/runlist:pickup` (0.100.0 said `/baton` and `/pickup`);
  Codex guidance names no slash commands. Baton drafts go to a fresh temporary
  file rather than a fixed `/tmp` path, and pickup reads naturally without
  arguments.
- Local `.runlist/` state hides itself with its own `.gitignore` (`*`), written
  when runlist creates or writes its state folder. It never changes the
  repository's ignore rules or replaces an existing state ignore file, and its
  search for the state folder stops at the repository top (a `.git` entry or a
  runlist config); a folder of that name anywhere else is left alone. Writing it is best-effort: a failure never blocks the lock,
  ownership, flag or handoff write that needed the folder. A legacy
  `.dotmd/.gitignore` carries over intact when `.dotmd/` moves to `.runlist/`.
- The first saved prompt asks users to commit the handoffs config, whose comment
  now covers both baton and new-prompt saves. Unlinked prompts show their age
  without an unknown target hint.
- When a fresh `runlist setup --adopt` refuses a file outside its docs root, it
  names the fix: run setup with `--docs-root <folder>` for the file's folder, or
  move the file under the docs root first.
- Help and plugin guidance no longer mention the removed `held`/`claimed`
  prompt statuses or `prompts hold`, and no longer say `git add -A` may stage
  `.runlist/`. The README quick path says what `git status` shows after the
  first handoff and that a user-scope plugin install covers every project.

## 0.100.0 — 2026-10-29

### Added

- `runlist prompts` shows prompt age and bounded target-plan change hints,
  keeps child handoffs grouped, and leaves prompt selection explicit.
- The Codex plugin registers a `SubagentStart` hook (`plugins/runlist-codex/bin/subagent-start.mjs`)
  that gives a Codex child the same HUD primer a Claude child gets, and says nothing when the
  primer is absent or fails within its time limit.
- Handoffs need no setup. In a Git repository with no runlist config, the first
  `runlist baton <slug>` (or `runlist new prompt`) also writes a handoffs-only
  `runlist.config.mjs` at the top of the Git worktree: `mode: 'handoffs'` and a
  root that is the prompt folder itself, `docs/prompts/` (made, with `docs/`,
  when missing). Inside that folder runlist manages only `type: prompt` files:
  other Markdown there is never indexed, checked, searched, repaired or moved.
  There is no index, and `plans`, `health`, hub and module views say planning
  is off; `new plan` and `new doc` refuse.
- One prompt location for new and baton-only projects: runlist writes prompts
  to `docs/prompts/` in a repository with no config (the unconfigured save that
  remains is outside Git, where earlier handoffs keep working), in a
  handoffs-only project, and in a project a fresh `runlist init` starts. A
  fresh `runlist setup --docs-root <x>` writes `<x>/prompts/` into its config as
  the prompt folder, so a root named like `review-prompts` or `notes/prompts`
  no longer takes prompts directly. Nothing new creates, writes to or archives
  into a root `prompts/`, including a fresh `init` whose `docs/` leads there
  through a symlink; configured planning projects keep the prompt folder they
  chose, and `init` on an existing planning config is unchanged. A fresh `init` carries
  prompts saved in a root `prompts/` into `docs/prompts/` before writing its
  config, as setup does. Prompts an older runlist
  saved there before any config are carried into `docs/prompts/` by the first
  baton or `new prompt`, with setup's transactional carry: runlist-typed prompts
  only, archive-status ones into `docs/prompts/archived/`, references and
  handoff records updated. One line names the move before the config is
  written, `--dry-run` lists the moves, and baton `--json` lists them under
  `handoffsSetup.moved`. Foreign files in `prompts/` stay and are never read as
  runlist documents. A name collision refuses the save with guidance and
  writes no config, and a save under the name of a prompt about to be carried
  is refused as the pending duplicate. `runlist setup` keeps carrying such
  prompts (it now names the root `prompts/` as a source explicitly).
- The first baton checks with Git that it is inside a working tree whose top
  holds the nearest `.git`, so a bare repository nested in a worktree, a stray
  `.git` file, or `GIT_DIR`/`GIT_WORK_TREE` pointing elsewhere refuse instead
  of configuring the outer folder. It refuses outside Git (unless the folder
  already holds handoffs or plans saved without a config, which keep working as
  before) and in a home directory that is a repository; existing configs work
  outside Git as before. Plans and other runlist documents saved before any
  config do not stop it: they stay where they are, and the planning-off line
  says how many `runlist setup` will bring in ("2 runlist documents saved
  before setup are waiting for it."). Every check that
  can refuse the save runs before the config is written, so a refused baton
  leaves nothing behind and `--dry-run` refuses where apply would; baton
  `--json` gains `handoffsSetup`. The config is created exclusively, never
  shadows a parent folder's config that appears meanwhile, and on a filesystem
  without hard links baton refuses and prints the config to create by hand,
  rather than risk leaving a half-written config that stops every command.
- In a handoffs-only project, every command that only means something with
  planning on goes through one gate, driven by a `planning` mark on the
  command registry: a view (`plans`, `health`, `stats`, `graph`, `glossary`,
  `stale`, hub and module views, …) prints the planning-off line and exits 0
  (`{ "planning": false }` with `--json`); an action (`runlist runlist next|add|
  remove|reorder`, `roadmap next`, `bulk-tag`, `sync-status`, `fix-membership`,
  `record`, `decision`, `yardstick` changes) refuses with it. A command filtered
  to a type other than prompts (`--type plan`) is gated the same way, and a
  file argument outside the prompt folder says it is outside this project's
  handoffs rather than "not found". `flag add` still takes any repository path.
  The setup preview for turning planning on counts the existing Markdown it
  will start checking. The README has a "What baton-only mode does and doesn't
  do" section.
- The save hint answers an explicit save request ("baton", "save where we
  are") in an unconfigured Git repository; SessionStart stays silent there.
  Handoffs-mode hints, the subagent primer and baton's missing-name error say
  nothing about plans.
- `runlist setup` in a handoffs-only project turns planning on: it previews and
  then rewrites the config's `mode`, widens its `root` from `docs/prompts` to
  `docs`, adds plans and an index, and leaves the saved prompts where they are;
  `--docs-root` cannot choose another folder there. The README quick path is now install,
  "baton", `/pickup`; the skills put handoffs first and mark plan sections
  conditional on planning being on. Their shared save rule says to run
  `runlist baton @<draft>` with no slug when the session owns an in-session
  plan, and a planning-repo baton that saves under a slug while owning one
  says the plan stays claimed. Values written into the upgraded config are
  JavaScript literals, and the result must parse and read back as intended
  before it replaces the live config.
- Newcomer handoffs have a `/pickup` command, distinct save/pickup hints, and a
  session-start introduction until the first saved prompt. Hints recognize
  session/time-qualified save requests and ignore relayed task reports, quoted
  lines, and code blocks without building the document index.

### Fixed

- Refuse automatic handoff setup when the Git repository is also the home
  directory through a symlink alias.
- `runlist setup --adopt` preflights missing docs roots using the same adoption
  boundaries as existing roots, leaving root creation to setup.
- `runlist new` replaces draft statuses invalid for the target type with its
  normal starting status and reports the replacement.

- Carrying prompts out of the root `prompts/` (the first save, `runlist setup`,
  a fresh `runlist init` and the change-time carry) no longer rewrites links in
  documents that stay there. Each such link is listed, on dry-run and apply, as
  "<file> links to prompts/<x>.md; update it to docs/prompts/<x>.md". Links in
  managed documents elsewhere are still rewritten.
- Baton-only mode, second review. A carry killed part-way (any phase) no
  longer breaks the next baton: moves an earlier command left unfinished are
  finished under the unconfigured roots before anything is surveyed, and a
  move that cannot be finished refuses the save, so no config is written over
  it. Prompts below the root `prompts/` are found at any depth and carried with
  their folders (`prompts/team/old.md` → `docs/prompts/team/old.md`), on the
  first baton and in setup; prompts saved with a status older builds wrote
  (`held`, `shelved`, `claimed`) count. A save is checked against
  `docs/prompts/` as the carry will leave it before anything moves: a duplicate
  refuses with nothing carried, and `--replace` dry-run reports the same
  replacement apply makes. An unconfigured save carries the same way and saves
  to `docs/prompts/` at the Git toplevel, never below the working folder. Before
  any config, a command that changes documents (`use`, `next`, `prompts use|
  next|archive`, `archive`, `set`, …) carries those prompts first; dry-run
  lists the move and stops. Nothing creates a file in a root `prompts/` before
  setup or where planning is off; a path-like prompt name outside
  `docs/prompts/` refuses, and `setup --docs-root prompts` or `.` refuses. Links
  to a carried prompt from Markdown runlist does not manage (no frontmatter, a
  README say) are listed for the user to update, never edited.
- In a handoffs-only project `init`, `bulk tag`, `xref` and
  `migrate type <x> <non-prompt>` meet the planning gate.
  The gate reads arguments as the command runs them: a preset's own `--type`,
  repeated `--type` and comma lists count, and a preset no longer skips it. The
  registry walk now fails for a command that is neither marked nor listed as
  working without planning. A `type: prompt` file outside the prompt folder is
  not one of the handoffs (`show`, `prompts show`, `use`, `check <path>`).
- Handoffs-only output: the hook no longer asks for plan updates for a carried
  handoff record; `statuses`, `new --list-types`, `new --help`, `help`, `help
  statuses`, a planning command's `--help`, the removed lifecycle verbs and the
  child-handoff footer speak of prompts only. The setup preview reports foreign
  files in the root `prompts/` as left untouched and never suggests it as a
  root.
- Baton-only mode, third review.
  - The first baton sets up handoffs even when the repository holds plans or
    prompts an older runlist saved before any config. They stay where they
    are, and the planning-off line counts the ones `runlist setup` brings in,
    using setup's own carry planner (never on a hook path). Setup turning
    planning on now carries plans saved in `plans/` (and any prompts in the
    root `prompts/`) into `docs/`, as a fresh setup does, before it rewrites
    the config.
    A command refused because such a carry was interrupted says that
    `runlist setup --yes` finishes the upgrade.
  - Planning is blocked only where it is off. A repository with no config
    starts planning as before: `new plan`, `new doc`, `new hub`,
    `new decision`, an implicit doc and the full `new --list-types` work
    again there. In a handoffs-only project they still refuse, and so do
    `statuses migrate <type>` and `migrate type <old> <new>` when the type is
    not prompt (a positional type now meets the gate like `--type`). The local
    app's creation API offers and creates nothing but a prompt there.
  - Nothing new writes into the root `prompts/` before any config or where
    planning is off: `setup --docs-root` refuses `prompts/` and anything below
    it before scaffolding, `export --output` refuses files and folders there,
    a prompt renamed before any config stays in the toplevel `docs/prompts/`,
    and a `docs/` that is a symlink into `prompts/` refuses the first save
    before anything is carried or written (paths are checked physically as
    well as by name).
  - Where planning is off, `runlist help <cmd>` and `runlist <cmd> --help` come
    from one renderer and print the same text: the planning-off line for a
    planning command, and prompt-only help for `new`, `baton`, `set`,
    `status`, `statuses`, `prompts`, `archive`, `briefing` and `hud`.
    `prompts hold`, the deprecated `status` notice and the `/docs` command
    speak of prompts; text `context` ends with the planning-off line, as
    `briefing` does.
  - A dry-run after a carry killed part-way says the unfinished move comes
    first and stops, instead of reporting a collision apply would not hit.
    Setup plans the carry again after recovering such a move, so one rerun
    completes, with no stale notes.
  - A prompt carried before a change is found when the command runs from a
    subfolder. The guard treats only prompts in the prompt folder as saved
    prompts where planning is off. Prompts carried with a status older builds
    wrote (`held`, `shelved`, `claimed`) keep it, and `check` warns with the
    verb that settles it instead of failing. Setup's refusal of another
    `--docs-root` when turning planning on says why.
- `runlist setup --docs-root` with `$&` or `$'` in the folder name wrote the
  pattern's expansion into a fresh config; the name is now written as given.

- `doctor --transactions --apply` can clear a durably complete move after later
  edits, deletions or prompt consumption, with verified transaction-created
  folders and markers and no retained Git or unknown artifacts. It preserves
  content, removes markers and now-empty folders, and keeps generation checks
  for unfinished moves. Setup and doctor tell users to wait for live moves;
  setup names the manual-repair directory for unverified evidence.
- Setup names the prompts and plans left outside configured roots when carry
  is disabled, explains that carry is unavailable after configuration, cleans
  empty carry scaffold folders and moved-source parents after failures or recovery,
  preserves unrelated empty folders, and detects
  case/Unicode-normalized collisions between files being carried.

- Fresh `runlist setup` carries prompts and plans saved before configuration,
  including archives, into its new folders without overwriting collisions or
  moving foreign Markdown. Previews and JSON list the moves; apply repairs
  references and local handoff/ownership paths. `--no-carry-prompts` opts out.
  Unconfigured baton and prompt creation now point newcomers to setup.
  Recover retained carry-over transactions with this version; older binaries
  cannot read their new handoff participant label.

- Handoff hints check that the host ships `/pickup`, keep user text outside
  relay reports, and reject code-subject save requests and possessive pickup
  times. Hook globs skip ordinary words and repository paths containing
  `holiday` or `somewhere`; quoted fragments cannot join into a request.

- Host installs warn when hooks lack a persistent CLI on PATH, checking the
  names hooks call and excluding npx, pnpm 8–11 dlx (including custom cache paths),
  bunx, nested Yarn temporary wrapper bins and npm-injected project bins. Setup keeps
  this prerequisite under Outstanding; install and setup JSON expose
  `persistentCliMissing` only when true.

- Baton's printed Git command stages new files before committing, preserves
  both sides of tracked plan moves, and omits ignored or never-tracked missing
  files. Literal pathspecs protect filenames containing Git pattern characters.
- Baton keeps ignored source plans out of commit hints, including custom hooks
  and moves into public directories. Git path classification is batched and
  falls back to the plain commit hint if classification fails.
- Baton's pending-handoff records are keyed by the plan's full path, so a
  handoff for one plan no longer overwrites the unfinished handoff of another
  plan with the same file name. Records written under the old name-only key
  are still read, and only for the plan they name.
- `runlist baton --done` no longer counts a `next_step` that changed only in
  whitespace as updated.
- Each pending-handoff record carries its own id, so a `--done` that read an
  older record never writes the plan or removes a newer baton's record saved
  in the same second. Records without an id are compared whole.

### Development

- Added compact task help and agent guidance for discovering common workflows.
- Added a cached Linux/x64 Docker builder and `npm run check:linux` for isolated
  desktop builds, bundled-engine tests and extracted Debian/AppImage checks.
- Defined when agents run Linux checks, inspect reports and reuse cached results.

### Changed

- Updated the desktop Docker and CI build toolchains from Rust 1.95.0 to
  1.99.1. The declared minimum Rust version remains 1.95.

- Updated all five CI workflow pins for `actions/checkout` from 6.0.2 to
  6.1.0, including upstream protections against unsafe fork pull-request checkouts.

- Updated all five CI workflow pins for `actions/setup-node` from 6.3.0 to
  6.5.0, including upstream cache dependency and security updates.

- Updated Cargo patches: `rustix` 1.1.6, `tauri-plugin` 2.7.2,
  `tauri-winres` 0.3.7, `tao` 0.37.2 and `wry` 0.57.1. These include upstream
  Linux display/window and macOS drag/drop, focus and memory fixes.

- Updated the native file-dialog backend `rfd` from 0.16.0 to 0.16.1 within
  the existing dependency range. The patch fixes GTK3 message descriptions with
  percent characters that could display incorrectly or crash the dialog.

- Updated the bundled desktop runtime to Node 26.13.0 LTS (Lithium), with all
  six archives pinned to official SHA-256 values. Linux packages declare the new
  libatomic runtime dependency; CI covers Node 26 while CLI Node 20 support stays.

- `runlist baton --done` takes `--next-step "…"` and `--current-state "…"` and
  writes them into the plan's frontmatter before confirming the handoff, so
  finishing a handoff no longer needs a hand edit. A next step equal to the one
  recorded when the prompt was saved is refused, `--current-state` alone never
  counts as done, values are one line, and `--dry-run` previews the write.
  The fields are written only to the plan at the path its handoff was saved
  for, with the verdict reached under the handoff record's and the plan's
  locks, so a refused call writes nothing. When that plan has moved, the write
  is refused with the waiting record listed: plain `runlist baton --done
  <new path>` (no fields) confirms a plan updated by other means when exactly
  one handoff with that file name waits on a path that is gone, reading the
  plan without locking it or the old path. Naming the gone path itself,
  `runlist baton --done <old path>`, clears that handoff's record, which is how
  an ambiguous match is resolved. A path named this way is matched to its own
  record before any root or file-name lookup, so it never reaches a plan of the
  same name elsewhere, and the clear is refused if the plan is back at that
  path when the clear rechecks under the record lock. Printed `--done` commands quote paths
  that need it.
- CLI settings inspection now includes effective document roots, index, archive
  directory and prompt location, with value sources and explicit edit limits.
- Added a beginner setup guide covering assistant requests, host activation,
  prompt Git choices, troubleshooting and optional desktop downloads.
- Setup skills preserve requested first-plan facts and prompt policy, and use
  the shell-selected CLI without treating duplicate installations as a blocker.
- The README opens with a "Handoffs in 3 steps" quick path (install the CLI and
  plugin and set up the project, say "baton" or type `/baton`, then `/pickup`),
  led by the terminal commands, with a PATH note and a statement of where it
  runs (Claude Code on your machine). Checkout review and `dotmd-cli` migration
  notes moved below it, and the Claude Code route now leads the list of
  assistants that can run setup. The beginner guide gained a handoff section.
- `/baton` has a user-facing description, runs `baton --done --next-step` only
  when baton reports `Handoff not done yet` (it fails when nothing is pending),
  treats other touched plans as ordinary `runlist set` edits, and keeps the
  subagent parent/child rules in a closing section. `/baton`, `/pickup`,
  `/plans`, `/docs` and `/prompts` keep short user-facing descriptions and carry
  their activation phrases in `when_to_use`, which Claude Code appends to the
  description it shows the model. The skill description drops "(formerly dotmd)".
- The baton template-editor note now says "the Runlist desktop app's Templates
  editor" so Claude Desktop users do not look for it in Claude Desktop.
- `runlist install claude` without the `claude` command prints the documented
  terminal commands (`claude plugin marketplace add reowens/runlist`,
  `claude plugin install runlist@runlist`) and where to install the Claude Code
  CLI, then the in-session `/plugin` forms. It names Claude Desktop's Code tab
  only as where runlist appears once the marketplace is registered.
- The hook wrappers' no-CLI hint says neither `runlist` nor `dotmd` was found on
  the PATH the app sees, shows that PATH (truncated), and suggests comparing it
  with `command -v runlist` / `echo $PATH` in a terminal, then fully quitting and
  reopening the app after fixing the shell profile. It prints with `printf`, so
  a backslash sequence in PATH no longer truncates the output.
- Setup reports informational advice (prompt tracking, a preserved example
  sample) under a separate `notes` list, so a clean `setup --yes` shows
  `Outstanding: 0`.
- Baton no longer prints `Generated index deferred` after a normal save; `--json`
  still carries `deferredGeneratedFiles`, and `--verbose` says it in plain words.
- The plan card points at `runlist show <file> --section "<heading>"` instead of
  advising offset/limit reads.
- Release completion ends after verified publication. Local desktop installation,
  first-launch approval and installed-app diagnostics are separate optional work.

## 0.99.2 — 2026-10-28

### Development

- Added separate native status/Templates accessibility cases that reach the
  dialogs before editing; Mac compilation passed, native execution remains pending.

### Changed

- Updated desktop Tauri to 2.12.5, tauri-build to 2.7.4, the Tauri CLI to
  2.12.4, and the linkedom test dependency to 0.18.14.
- Updated the bundled desktop Node runtime to security release 24.22.1.
- Updated desktop Rust dependencies: Tokio to 1.54.1 and UUID to 1.29.0.
- Agent guidance and prompt help now recommend listing prompt names before
  reading selected bodies, with `--limit` for `show --all` batches.
- Documented `show` outlines, section reads, phase progress and brief controls;
  refreshed desktop release documentation against the published 0.99.1 manifest.

## 0.99.1 — 2026-10-26

### Changed

- The Mac app is notarized only under the team that signs it (`7GSPYYN5X8`),
  with that team's App Store Connect API key: `notaryKey`, `notaryKeyId` and
  `notaryIssuer` in private `.runlist/release-config.json`, or
  `RUNLIST_NOTARY_KEY`, `RUNLIST_NOTARY_KEY_ID` and `RUNLIST_NOTARY_ISSUER`.
  The release refuses a key whose issuer is not the pinned one and refuses a
  notarytool Keychain profile, whose team cannot be checked; 0.95 to 0.98.3
  were notarized under another team through such a profile. The key needs no
  Keychain, so a release finishes with the Mac's screen locked. 0.99.0 has no
  Mac app; 0.99.1 is the next one.

## 0.99.0 — 2026-10-26

### Changed

- runlist consumes a prompt only inside an agent session (Claude Code, Codex,
  OpenCode, or a shell with `RUNLIST_SESSION_ID` set). In a plain terminal,
  `runlist use`, `runlist next` and `prompts use|resume|next` print the body
  and a closing line naming `runlist prompts use <path>`, and archive and claim
  nothing. `claude "$(runlist use)"` now starts a session that consumes the
  prompt itself, so a session that never starts no longer takes the prompt or
  its plan. `prompts show` and `--dry-run` are unchanged.

## 0.98.3 — 2026-10-23

### Changed

- Guarded local commits accept Git 2.56.0 on macOS, alongside 2.54.0 and
  2.55.0. Homebrew's current Git passes the full guarded-commit suite, so the
  test run and releases no longer need an older Git ahead of it on PATH.

## 0.98.2 — 2026-10-22

### Changed

- `rl prompts` shortens the collapsed child count to `[+N subagent]` (was
  `[+ N subagent prompts]`), so the list fits a narrow terminal.

## 0.98.1 — 2026-10-22

### Fixed

- `runlist show` caps each related field and the body links at 8 entries
  (4 when showing several files) with a `+N more` line, and cuts a long next
  step at 300 characters. A hub with dozens of related plans printed a card
  larger than its whole brief. `--card` and `--json` still list everything.

## 0.98.0 — 2026-10-22

### Added

- `runlist show` marks each phase heading with its own box tally, points `→`
  at the active phase, names a marker its boxes contradict, groups open boxes
  by phase, and ends with the `--section` call for the active phase.
- `runlist use <doc>` prints the brief for a doc over 500 lines or 60 KB;
  `--full` prints the whole body.

### Changed

- The agent workflow (plugin skill, Codex skill and the repository's
  canonical block) says to read a plan or long doc with `runlist show`, then
  one `--section` at a time, never whole.

## 0.97.0 — 2026-10-22

### Added

- `runlist show <file>` prints a document in a few KB: the card, then a heading
  outline and the open checklist boxes with file line numbers, then the other
  frontmatter fields by name. `--section "<heading>"` reads one section with
  every line numbered, cut at 500 lines / 60 KB with the command that continues
  it (`--from <line>`). `--all`, `--card`, `--frontmatter` and `--json` cover
  the rest. Any Markdown file in the repo works.

### Changed

- Session start prints only what the session should act on, and nothing in a
  clean repo: one line with the count of pending prompts (resume one only when
  the user asks) and of open flags, plus the conditional lines for a plan this
  session holds, an unfinished handoff, a repeated misuse and plans held by
  sessions that are gone. The command sheet, the plan status list, prompt
  names and flag texts are gone; the skill carries the verbs and `runlist set`
  names valid statuses. In a repo with 57 prompts and 202 flags this cut the
  output from 1.5 KB to 0.4 KB.
- The subagent primer (also sent on a working-directory change) is three
  lines: read plans with `runlist show` and `--section`, the three things not
  to do, and a pointer for child handoffs. 1.4 KB to 0.6 KB.
- Checklist counts ignore boxes inside code fences, everywhere they are
  reported, so a template's example checklist is no longer counted as work.

## 0.96.1 — 2026-10-21

### Added

- Explain CLI launcher and Node scope, project dependency, desktop source identity,
  and host integration copies in existing doctor/install/update views. Compare
  shared engine inputs independently of release labels.
- Add read-only `doctor --prompts` findings for explicit, inferred, missing,
  archived, ambiguous and invalid parent links.
- Link child handoffs to parent resumes, collapse them into inline queue counts,
  and offer editable resume/subagent draft outlines through Templates and baton.

### Changed

- Simplify the desktop workspace and document editor, remove heading bookmarks
  and routine instruction banners, and keep advanced controls under Details,
  File options and Settings.
- Make document navigation explicit with a destination-labeled back button,
  larger text, stronger contrast and layouts that adapt to narrow windows.

### Fixed

- Retain unreviewed flag and decision drafts across navigation and reload.
- Clear stale document and record search results on failure and offer a retry.
- Label document pins and preserve their prior state when local storage fails.
- Hide empty document reviews, clear routine success notices automatically, and
  keep errors visible. Keep Settings usable when optional services fail.

- Select installed-app test sources by matching version and engine fingerprint;
  discover local frozen candidates automatically and explain missing matches
  before starting the offline helper tests.
- Require a prepared lifecycle review before enabling status confirmation;
  inspect uncertain outcomes before retrying and follow committed outcomes without replay.
- Keep ordinary status changes in their current folders by default; archive still
  moves documents, and explicit repository filing policy remains available.
- Preserve custom document template names and parent metadata; validate combined
  template size and duplicate/invalid parent fields. Restore child discovery when
  peeking at an archived parent in the default layout.
- Serve the browser module graph consistently and share one prompt-family model.
- Support shared-library Homebrew Node in the native publication-helper fixture;
  supply a changelog heading for isolated local review candidates.

## 0.96.0 — 2026-10-19

### Added

- Add `runlist baton --subagent` for explicit `subagent-*` handoffs, with child-agent guidance and the existing `resume-*` parent default.
- Refuse conflicting or nested handoff prefixes and child replacement of parent-named prompts. Preserve legacy prompt names, plan ownership and consumption behavior.
- Guard competing parent and child plan handoffs against publishing both destinations.

## 0.95.6 — 2026-10-19

### Fixed

- Exclude dated receipt, state, verification, build and shaping-walk records, and explicitly recorded mechanics, from executable phase counts.
- Recognize the yellow square partial marker as in progress, including before phase headings.
- Count partial checklist rows as unfinished in document progress and phase checks, and invalidate cached counts from the previous parser.
- Report phase checklist conflicts at their source-file line, including frontmatter and CRLF documents.

## 0.95.5 — 2026-10-19

### Fixed

- Allow guarded repairs of unclaimed documents from plain terminals without an agent identity; live claims remain protected.

## 0.95.4 — 2026-10-19

### Fixed

- Honor lint file allowlists in reports and fixes; prepare all transformations before atomic publication with claim and content guards.
- Honor explicit doctor frontmatter-repair paths and publish prepared repairs atomically with source and claim guards.
- Exclude dated execution, acceptance and attempt receipts from delivery-phase counts.
- Preserve outer filing categories through nested hub indexes and cycles without promoting local track labels to competing homes.

## 0.95.3 — 2026-10-18

### Fixed

- Release automation clears inherited npm lifecycle policy and prefix settings before desktop dependency installation. Recovery with newer release tooling builds the immutable CLI tag in an isolated checkout rather than packaging newer application sources.
- Releases refresh and verify installed Claude, OpenCode and Codex integrations. A failed host update still allows desktop publication to finish, while retaining release intent for recovery.
- CLI self-updates run host installers from the updated package and verify fresh installation records. Codex checks distinguish the installed cache from its marketplace source.
- Release staging and rollback use canonical Git paths on Windows, avoiding false index mismatches for desktop files.

### Changed

- Bundle official Node 24.22.0 with verified checksums for all six runtime targets.
- Update Tauri CLI to 2.12.3, Tauri to 2.12.4, its build helper to 2.7.3, and dialog/opener/clipboard plugins to 2.8.3/2.7.2/2.5.0. Update Tokio to 1.53.3.
- Update Acorn to 8.19.0 and generate third-party notices from the installed version.

## 0.95.2 — 2026-10-18

### Fixed

- Product releases now synchronize desktop/package/Cargo versions and current release documentation, build and qualify the matching signed/notarized Mac installer, publish it and update an existing local app before declaring completion. Failed desktop steps retain the same release intent for resume.
- Desktop installation and `runlist update` upgrade older installed Mac apps with verified downloads, running-app protection and rollback, instead of silently leaving them on an older bundled engine. Current or newer apps are preserved.
- Notarization persists request IDs before waiting and reuses the same request on retry, refusing changed artifact bytes.


## 0.95.1 — 2026-10-18

### Fixed

- Git commit cancellation reports a stable error when the operating system refuses to stop the worker, preserving its receipt for inspection.
- Guarded Git integration tests report an unqualified toolchain once, with version diagnostics, while keeping refusal checks independent.
- Publication bridge tests use a native executable on Windows while retaining shell-free invocation, fixed arguments and private-output checks.
- Native helper fixtures normalize copied executable permissions so writable hosted tool caches do not fail the helper trust check.
- Filing home evidence has a stable source-path and line order across asynchronous scans, keeping CLI/GUI reports and pagination consistent.

### Development

- Routine CI runs one Linux source check. Compatibility and desktop qualification run on demand against an exact commit; desktop qualification requires successful source verification for that commit. Tag publication and external-provider qualification remain independent.
- Added local verification instructions in `VERIFYING.md`.

## 0.95.0 — 2026-10-16

### Added

- The `UserPromptSubmit` baton hint prints a repo's own `templates.prompt.baton` definition in place of the tool's steps, still naming the command form for the session; repos without one keep the tool text.
- `runlist baton --done [<plan>]`: when baton releases an in-session plan that has a `next_step`, it saves the prompt first and reports the handoff not done until `next_step` has changed since; `--done` confirms it, from any session when the plan is named, and session start names an unfinished one.
- `runlist use` on a prompt linked to a plan prints the plan's commits since the prompt was written and whether `next_step` changed, or the file's edit time for a plan git does not track.
- Desktop Product goal comparisons with reviewed Serves/Clear/Close/Fold actions, exact guarded goal and delivery snapshots, retained human recovery, draft protection and CLI archive/reference behavior.
- Read-only desktop Filing reports with shared subject-row/category/inheritance policy, on-demand bounded scans, plan and home-row pages, incomplete-scan explanations and guarded source-row navigation.

### Fixed

- The baton hint fires only on a request for a baton ("baton", "baton this", "do a baton", "baton and ..."), not on a question about one ("why does baton ...").
- Baton prints the saved prompt name as its last line, so a piped `| tail` still shows it.
- Session start lists the pending prompts by name and says to resume one only when the user asks, instead of telling the session to consume the oldest.
- The `/baton` command no longer forbids updating other plans; it says to bring the owning plan and every touched plan up to date after the prompt is saved.
- Yardstick archive previews for a plan already under the archive directory can heal its status without expecting a move result.

## 0.94.2 — 2026-10-14

### Fixed

- A plan named `runlist` or `*-runlist` that declares an `execution_mode` other than `coordination` or `roadmap` is no longer filed as a hub. The plan and hub listings, filing, hub membership and the roadmap nudge now read the declared field first, matching the coordination nudge; the file name stays the fallback only for plans that declare nothing.

## 0.94.1 — 2026-10-09

### Fixed

- Removed private consumer references, personal contact metadata and local operational details from public source and documentation.
- Repository and npm package inventories are checked before packing or publishing, with diagnostics that identify files without repeating private content.
- Desktop signing requires explicit release identity and team settings.

## 0.94.0 — 2026-10-09

### Added

- Optional owner-written Markdown yardstick: show the product goal beside a plan's delivery on pickup cards or with `yardstick show`, record explicit serves assessments, and fold/close through the existing atomic archive workflow with reasons and repaired replacement links. Goal revisions label earlier assessments for review; clear preserves execution status. Text/JSON, write previews and ownership checks are supported without a provider or model.

## 0.93.2 — 2026-10-09

### Fixed

- Update every saved Claude Runlist plugin scope explicitly, running project/local updates from their recorded folders. CLI updates and releases share scope selection and verify fresh installation records, catching stale or disappeared entries even after a successful command exit. `update --check` reports each scope; unsupported scopes and missing project locations are reported without falling back to another installation.

## 0.93.1 — 2026-10-08

### Fixed

- Retain explicit categories from first-cell hub index rows without status columns. Nested hubs inherit these mappings with cycle protection, and competing categories remain visible. Plan homes still require recognized status-bearing subject rows; category-only indexes do not file plans or their children.

## 0.93.0 — 2026-10-08

### Added

- Optional subject-row plan filing via `filing` config. Shared check/coverage reports count status-bearing first-cell plan rows, retain hub/line/category evidence, report missing/multiple/uncategorized homes, inherit explicit parent homes and hub categories, and preserve full evidence in scoped output. References remain references; incomplete scans suppress absence findings. The policy reports warnings and does not assign homes or rewrite rows.

### Documentation

- Clarify that older “runlist” organizing documents are hubs. Coordination, ordered and roadmap hubs are optional shapes of that document concept; ordering plans does not add another container. Align README, desktop, editor-contract, agent guidance and generated Markdown scaffolds, with stages/statuses described separately from document structure. Roadmaps can also contain direct plan children. Existing commands, metadata and historical release terminology are unchanged.

## 0.92.0 — 2026-10-08

### Added

- Repository-defined plan stages through `ships:` and ordered `taxonomy.milestones`, preserving legacy string vocabularies and supporting meanings. CLI stage filtering/grouping, stage coverage checks, Library stage filters/groups and saved views, and a draft-based plan Stage selector share the same unset/unknown/invalid rules. Stage saves retain revision, ownership, recovery and undo guards while protecting other metadata.

- Reviewed GUI creation for plans, docs and coordination hubs, using the CLI's built-in scaffolds and saved Markdown template overrides. Configured statuses/roots and record validation apply; exclusive writes, template/config guards and private operation receipts prevent overwrites and unsafe retries. Preview does not execute JavaScript template functions.
- ⌘/Ctrl+K document/heading/action navigation, streaming local content search, library content filters and locally saved library views. Search reads on demand with per-file/query bounds and reports partial or unavailable files; it retains metadata and snippets rather than document buffers.
- A checkout-wide Recovery view for disk and renderer drafts, conflicts, creation/status/record reviews and interrupted saves. Disk drafts survive renderer-storage loss and retain original pending operation IDs. Listing never retries a write; missing/corrupt work is preserved for inspection.

- A macOS Apple Silicon desktop application under `desktop/`, with the existing library and inline editor in the system WebView, a pinned bundled Node runtime, and private pipe transport through the shared checkout service. Native folder/configuration trust, scoped checkout handles, local human attribution, recent folders, menus, draft-preserving quit and socket-free single-instance ownership are included. `runlist desktop` opens an installed application; desktop builds and distribution remain separate from the npm CLI.
- Personal Developer ID signing and notarization scripts for versioned desktop app/DMG artifacts, explicit Apple acceptance checks, stapled ticket and Gatekeeper verification, pinned build dependencies and third-party notices.
- Windows/Linux desktop build paths with pinned Node runtimes, native clipboard and URL opening, platform menus and helper environments, Windows NSIS/offline WebView2 configuration, Linux Debian/AppImage configuration, and a separate desktop CI workflow. Linux ARM64 Debian/AppImage builds and extracted-engine offline checks now pass on Debian 13; Windows and native-window/fresh-host qualification remain open.
- A native record v1 schema for plans, flags, decisions, evidence, scoped aliases, typed relationships, option consequences, and ruling provenance. Nested data uses JSON in a literal frontmatter block, preserving the package's zero-runtime-dependency constraint.
- A native record parser and validator that retain original Markdown source and unknown metadata, reject duplicate keys and unsupported versions, and verify explicit task anchors, completed check coverage, and ruling invariants. Legacy creation and migration remain separate from native actions.
- A shared local narrative editing core with explicit authenticated actor/policy callbacks, exact source revision preconditions, claim protection, byte-preserving saves, durable operation retry/repair receipts, private drafts with their own revision checks, and compensating undo. Its API contract and crash/concurrency fixtures support the existing-plan app loop; native record domain writers remain separate.
- `runlist app [plan] [--port <port>]`: a working loopback-only plan editor for one local checkout. Authenticated human browser sessions edit the document inline with block insertion/type menus, interactive tasks, selected-text formatting, and draft undo/redo, retain Markdown fallbacks for complex blocks, review diffs, save through the shared core, recover drafts, review conflicts, inspect/settle interrupted operations, and undo saves. Related legacy flags show separately retained original/current evidence. Save does not commit Git or take agent claims; record creation and migration remain separate.

- Searchable document sections, persistent browser heading bookmarks, inline section insertion, and a template browser with previews, retained drafts, reviewed Markdown saves and conflict checks. Repository template overrides in `runlist.templates.json` are consumed by `runlist new`; JavaScript template sources remain inspectable.

- A document library for configured hubs, plans and other document types, with a dedicated main-area browser, category/pin/recent sidebar, explicit return from documents, and cached bounded header discovery, whole-library search, type/status/location/archive filters, 50-row pages, browser pins/recents and cross-page hub/related-document navigation. Trusted adapters can enable configured non-plan narrative editing while untyped/unsupported sources remain read only.

- Complete Light/Dark/System appearance across the local app, with semantic color roles, native dark form controls, remembered selection before first paint, live OS following and cross-tab preference sync.

- Dedicated Flags and Decisions homes for existing legacy and native records, with paged search, status/severity/source/hub filters, original/current flag evidence, triage history, scoped linked decisions, blocking work and recorded ruling provenance. Reviewed triage and source outcomes retain their request UUID across reloads and uncertain acknowledgements; retries do not duplicate the operation. Earlier decision outcomes and original source remain intact.
- `runlist decision <file> <id> --disposition <state> --note <reason> [--choice <answer>]` uses the same decision source preparation and editing core as the app, including exact revisions, claims, actor attribution, dry-run and JSON receipts. Agent contexts cannot record human rulings. Flag triage supports revision preconditions and idempotent operation IDs; selected answer arguments are redacted from telemetry.
- Native flag accept/reject/manual resolution/reopen and decision hold/ruling/withdrawal/reopen actions in the app and `runlist record <file> <action> --note <reason> [--option <option-id>]`. Managed changes preserve narrative bytes, unknown metadata, observed evidence and earlier history. Exact reviewed source, trusted actor authority, claims and operation receipts protect publication and retries. Duplicate native identities remain distinct and read only in record queues.
- Reviewed document lifecycle controls use the CLI engine for configured status validation, moves, reference repairs, history, hooks and index updates. Source/configuration/claim guards and a reviewed destination prevent stale publication. Private operation receipts distinguish committed, failed and uncertain outcomes; inspection and explicit acknowledgement never replay interrupted work. Browser pins and heading bookmarks follow moved files.
- Settings for persisted browser appearance, default document order, archive visibility and records view, with template editor access and a read-only view of effective checkout roots, exclusions, status semantics and persistence boundaries.

### Fixed

- Current README examples, baton help, Claude command skill references and source guidance use Runlist names. The canonical CLI dispatcher lives in `bin/runlist.mjs`, with `dotmd` retained as a compatible alias. New release intents use `runlist-release-intent.json` while recovery still reads legacy intents. Product-name checks cover current documentation, plugin command references and executable parity.
- Shared app operations reject renderer-supplied actor/checkout authority consistently across native and browser transports. Recovery discovery works when renderer storage cannot be read, and a new-document form cannot close after local preservation fails.

- AppImage packaging restores the pinned Node executable after linuxdeploy rewrites ELF library paths, then rebuilds the image. Linux installer checks compare the complete engine payload and exercise both package layouts without opening a window.

- Configuration trust and lifecycle root selection use component-aware containment for Windows separators, drives and UNC shares. Trust checks original import lookup paths as well as canonical files, rejecting symlink/junction aliases before Node resolution can hide or cache them. Lifecycle root status keys retain their configured slash format.
- Native desktop file access uses platform-specific no-follow/reparse-point guards and Rust's portable nonblocking instance lock. Only an occupied lock is treated as another instance; other errors surface. Preference writes close the temporary handle before replacement, and macOS-only reopen events are compiled only on macOS. The latest desktop dependencies require Rust 1.95 or newer; Windows/Linux host qualification remains pending.
- Windows desktop navigation accepts only the configured framework asset origin and keeps internal document links in the app. Helpers and lifecycle workers hide Windows consoles, lifecycle receipt storage tolerates unsupported directory syncing, and canonical checkout verification handles ordinary Windows path prefixes.
- Private editor storage now blocks drafts, source before-images and lifecycle receipts when Git is unavailable or discovery fails in a checkout, including nested roots and worktree `.git` files. Ignored/untracked checks remain mandatory on each write; genuine non-Git folders still work without Git.
- Decision scans index linked documents and open work instead of comparing unrelated records across the entire corpus, including thousands of decisions reusing an ID. Flag connection scans match literal source paths together while preserving overlapping paths and ID boundaries.
- Document view tabs now support arrow, Home and End keys with one active tab stop and associated panels. Editor blocks expose read-only textbox states and heading levels; document regions and template, Settings and lifecycle dialogs have accessible names. Headless DOM regressions cover these semantics; native screen-reader behavior remains a qualification check.
- Packaged helper memory uses a bounded V8 heap and smaller young generation, including lifecycle workers. Configuration trust uses JavaScript syntax parsing for literal dependencies and renews trust for dynamic loading. Checkout stdout diagnostics are isolated from private protocol frames. Desktop shutdown rejects new work and drains accepted operations; a broken response stream retires the helper before another request can consume a stale response.
- Local app memory retention: cached metadata and decision fragments no longer hold whole Markdown read buffers through substring references. Library discovery reads small chunks up to its existing header limit; record refreshes parse documents individually, cache flag connection paths, and load linked decision bodies on demand. A retained-memory regression and read-only measurement script cover repeated refreshes.

## 0.91.0 — 2026-10-08

### Added

- `runlist desktop install` installs the optional Mac Apple Silicon GUI from official Runlist GitHub Releases. Downloads require a matching SHA-256 digest, the Runlist developer signature and Apple approval. `--from` accepts a local signed DMG and retains the previous app as a rollback copy. Installation does not open the app; an existing app is kept unless `--from` is supplied.
- `runlist desktop` opens an installed native app, with `--app` for a custom path. Desktop help, launch and install do not load checkout configuration. `--dry-run` previews without network access, file changes or app launch. CLI and GUI versions are independent.

## 0.90.0 — 2026-10-04

### Added

- `runlist xref <file>`: one document's cross-references in one read: the documents that name it and whether it names them back, what it names, its decisions with any linked record that disagrees, the records elsewhere it cites, every code file it cites as live, renamed (with the new path) or removed, the commits since its last commit that touched a cited file, and its open flags. `--json` returns the card as data.
- `runlist xref --check [--flag]`: across the plans, open work (an unticked item, a blocker, `next_step`) naming a file git shows removed or renamed, and a decision open or held in one document and ruled or closed at a linked peer. `--flag` syncs the findings into `runlist flags` as check `xref`. The history walk is cached in the state directory against the commit it read up to.
- `agent-context` and `context --json --compact` support `--sections` and `--max-bytes`, with a 16,384-byte default UTF-8 budget. Collection counts remain visible; claims, the next prompt, and the first action survive budget reduction. An insufficient budget produces an explicit error.
- `journal --help-topics` summarizes opt-in top-level and per-command help calls with retained invocation, session, and version counts. Help entries omit authored arguments; the summary identifies legacy entries that predate help capture.
- `errors --by-family` groups validation findings, command errors, unknown commands, ownership and handoff conflicts, and unexpected exceptions. The raw chronological view and existing exit codes remain available.

### Changed

- Journal, error, and guard telemetry retain up to eight numbered backups for 30 days. Readers include retained history, and rotation checks read only the first entry instead of loading each log.

### Fixed

- A table or register row that links a register for something else is no longer paired with that register's row of the same id unless the register row links back, so two unrelated decisions sharing an id are not reported as disagreeing.
- Codex integration tests use Windows command shims and a discoverable shell so the cross-platform CI job checks the plugin without a Unix-only test environment.
- Filtered `check --flag` invocations are refused before synchronization or fixes. Missing roots, failed or skipped hooks, scan-floor failures, and failed flag additions cannot resolve unseen findings; synchronization requires explicit complete scan coverage.
- Failed `xref --check` invocations retain the count and first finding's file, line, and message in both telemetry logs. Dry-run xref checks do not write flag history.
- Document creation telemetry redacts authored bodies and decision question, answer, and title arguments.

## 0.89.3 — 2026-09-27

### Changed

- Rename the GitHub repository and Claude marketplace/plugin to `runlist`, and migrate generated OpenCode plugins to `runlist.js`. Existing `dotmd@dotmd` installations migrate through `runlist install claude` or `runlist update --plugin-only`.

## 0.89.2 — 2026-09-27

### Fixed

- Publish the CLI as the `runlist` npm package, with release and update commands targeting that package. Existing `dotmd-cli` installs and dependency declarations remain recognizable during migration.

## 0.89.1 — 2026-09-27

### Fixed

- New indexes, prompts, and HTML exports use runlist names. Existing index markers, prompt version stamps, and export directories remain usable; plugin descriptions and release guidance use the current CLI name.
- Codex integration tests use the package version being released and provide their own CLI on PATH, so the npm publish CI job passes across version bumps and clean runners.

## 0.89.0 — 2026-09-27

### Added

- `runlist install codex` installs the npm-packaged workflow skill and hooks through the personal Codex marketplace. `runlist update` refreshes an installed Codex integration.
- `guard: { promptReads: 'deny' }` opts into blocking direct reads of existing pending prompts while leaving archived prompts and `runlist prompts show` readable.

### Fixed

- The guard understands Codex patch and MCP read payloads. OpenCode checks recognized prompt reads before execution so strict mode can refuse them.

## 0.88.1 — 2026-09-27

### Fixed

- Rollback tests provide an explicit session identity, so they pass in CI environments without an agent host session.

## 0.88.0 — 2026-09-27

### Added

- `runlist baton --replace` refreshes exactly one pending handoff, preserving its old text under `docs/prompts/archived/` while releasing an owned plan in the same transaction. It supports plan and slug modes, reports both paths in JSON and dry-run output, and refuses ambiguous matches.
- Repositories can export `batonCommitCommand(message, paths)` to format baton's printed commit command as an argv array. The default remains `git commit -m ... -- <paths>`; arguments are shell-quoted and session prompt files stay out of the pathspec.

### Fixed

- A baton that files a plan now stamps the prompt's final `plan:` link inside the move transaction. A failed move rolls the prompt and plan back together.
- Lifecycle status transitions now forward companion updates and read-only guards, including when the status is already current, so a handoff cannot publish after its prerequisite document changes.

## 0.87.2 — 2026-09-27

### Fixed

- Failed `check` and `decisions --check` runs now record the count and first located finding in `runlist errors`, while retaining their full normal output and exit status.
- A duplicate `baton` now points to the existing pending handoff and gives the safe inspect, keep, or archive sequence. The skill and `/baton` command carry the same guidance.
- The Claude workflow and `/plans` command use the compact `runlist plans` view for initial orientation. The skill includes the complete `new decision` form and authored-draft behavior, reducing repeated help lookups.

## 0.87.1 — 2026-09-23

### Added

- **`runlist model`: one local model server behind summaries and lint's status inference.** runlist talks to a local server over HTTP, Ollama by default or any OpenAI-compatible server (`mlx_lm.server`, `llama-server`, LM Studio), instead of starting Python and reloading the model for every document. The server applies each model's own chat template. The model loads once, serves one request at a time and unloads after 5 idle minutes. runlist never starts the server or pulls a model on its own. `runlist model` shows the server, the model, the cap, free memory and what is loaded; `runlist model start [--force]`, `stop [--all]`, `use <name|auto>` and `cap <gb|auto>` switch it. Settings are per machine in `~/.runlist/model.json`; `RUNLIST_MODEL`, `RUNLIST_MODEL_CAP_GB` and `RUNLIST_MODEL_ENDPOINT` override them.
- **Memory guarded twice.** The cap, unless set, is a quarter of the machine's memory up to 12 GB, so an 8 GB laptop gets 2 GB, no candidate fits, and model features stay off there with one line saying why. Before a model loads, the memory free right now must hold it plus 1.5 GB with memory pressure normal; otherwise the command carries on without it. A model that grows past the cap once loaded is unloaded. A server on another machine skips both checks, which is how a small machine borrows a model.
- **`runlist model measure [name...]`** loads each pulled candidate in turn with the server reniced, summarises the corpus's 3 largest documents, and records peak memory, load time, time per summary and tokens per second in `~/.runlist/model-measurements.json`. A candidate (`gemma4:12b`, `qwen3.5:9b`, `qwen3.5:4b`, best first) is picked automatically only once measured on the machine that runs it.

- **`runlist errors [--limit N] [--repo name] [--json]`** prints the newest failed runlist commands, newest first, from the cross-repo error log (`~/.claude/logs/runlist-errors.log` and its one rollover). `--json` rows are `{ at, command, message, repo, exit }`; the command is the one logged with secrets redacted and the message is the error's one line.
- **`runlist decisions --json` says what each decision blocks.** Each row carries `blocks: [{ doc, line, kind, section, text }]`: what its record says it blocks or gates (`stated`), and every unticked checklist item (`item`) or frontmatter blocker (`blocker`) that names its id, alone or in a written range such as `A2 to A12`; in another document only where the id sits beside a link to the decision's document. Rows also carry `question`, read even from an incomplete record, and `docTitle`. The text list is unchanged.
- **`runlist show <file...> [--json]`** prints one document's card, read-only: title, status, summary, current state, next step, blockers, checklist counts, the plans and docs its frontmatter names (each with title and status, a missing one marked) and the other documents its body links to.
- **`runlist model status --json` leads with `running`, `name` and `memoryMb`:** whether the server is up, the model loaded now (else the one runlist would load), and what it holds in MiB, null when nothing is loaded. The rest of the reading is unchanged.

### Changed

- **A command that fails through its exit code is logged too.** `check` finding errors, a failed `update` step or an unknown `help` topic exited non-zero without an entry in the error log; each now appends one with the message `exited with status N`.
- The `uv` and `mlx-lm` path for summaries is gone; MLX models run through Ollama's MLX builds or `mlx_lm.server`.

### Fixed

- **Body-link validation accepts configured external roots.** `externalBodyLinkRoots` names paths whose existing files may be linked from documents, including sibling repositories and mounted directories. Links outside those roots still fail.
- **A reader that closes the pipe early no longer crashes runlist.** `runlist flags | head` exited 1 with an unhandled `EPIPE`; a closed pipe now ends the run with exit 0.
- **`runlist decisions` reads a table row that indexes a range of ids** (`| A2 to A12 | … |`) as one item whose id is the range; it was dropped, so the decisions in it went uncounted. A line naming any id in the range names it.
- **`runlist decisions` reads a bold `Decision:` field inside a heading record as part of that record,** not as a second item with no id.
- **`runlist decisions` reads a compound id whole.** `P4-D2`, `D1-R`, `D2-B` and `D1.2` were cut to their parent and reported as the parent used again; `D1.` at a sentence end is still `D1`. The `id` setting still overrides the grammar.
- **`runlist decisions` pairs two documents' records only when the link names the id beside it** (`` `other.md` Decisions, D1 `` or `D1 in [other](other.md)`), or sits on a register or table row. A record citing another document for something else no longer reads as a conflict with that document's same-numbered id.
- **`runlist decisions` lets a heading with a dated ruling govern the items under it** (`Decisions, ruled 2025-01-01`), as a shouted heading already did. A bare lowercase `open` in a heading still does not.

## 0.87.0 — 2026-09-22

### Added

- **`runlist decisions`** lists every open and held decision in the corpus, read from the documents rather than kept by hand: a status line, a blank line, then `ID  text` per decision. `runlist decisions <doc>` scopes it to one document, `runlist decisions <ID>` prints that record whole as written, `--all` includes every disposition, `--json` emits the rows, and `--check` lists every item it could not read (no id, no disposition), every pending record missing a part its disposition requires, an id used twice in one document, and a pending record whose linked register row says ruled or closed, exiting 1 when there is any. The default list names on stderr how many items it could not read.
  A decision is an item in a section whose heading names the section word among its first 4 words: a heading, bold lead, bullet or table row starting with an id. A register is a fenced block whose first line carries `register.statusLine`; its rows index the records they link, collapse with them in the list, and govern their disposition. A disposition is read from a `Disposition:` line or a row's shouted opening word, then a shouted word in the item, then the block, bold lead or shouted heading above it, then (with `prose: true`) any word in its prose. Two documents numbering a question the same both print, each tagged with its file. Every word is config in `export const decisions`: `section`, `types`, `paths`, `id`, `prose`, `vocabulary`, `patterns`, `requires`, `answers`, `register`, `listHeading`.

## 0.86.0 — 2026-09-22

### Added

- **Session start names plans claimed by a session that is gone.** A dead claim blocks `set`, `archive` and `baton` on its plan, and until now nothing said so unless someone ran `runlist doctor --claims`. `runlist hud` prints the dead claims (up to 3 by name, then a count) with `runlist doctor --claims --apply`, which releases them. `runlist hud --json` carries them as `deadClaims`. The subagent primer and the skill now name the claims verbs.

## 0.85.0 — 2026-09-22

### Added

- **`runlist flag add <file[:line]> "<what is wrong>"` and `runlist flags`.** A flag is a problem someone found that the person should know about on return. Any session, person or check adds one, with no model involved. It records the place, the text of the flagged line as it read, a severity (`problem`, `warn` or `info`), and who raised it: a session by host and id, a person, or a check (`--by check:<name>`). A repeat of an open flag on the same place is merged. `runlist flags` lists open flags, problems first and newest first, and says when the flagged line has moved, changed or gone. `runlist flag accept|reject|resolve <id> [--note]` records triage as events, so the log is append-only and nothing is overwritten. The log is `.runlist/flags.jsonl`, and `export const flags = { file }` moves it.
- **`runlist flag sync <check-name> [@findings.json | -]`** lets a check outside runlist feed the list: it takes everything the check reports now, as a JSON array of `{ file, line?, text, severity? }`, adds the new findings and resolves the check's flags it no longer reports. A finding is matched to its flag on file and text, so a problem reported at a new line after an edit stays one flag.
- **`runlist check --flag`** puts each error on the flags list, attributed to the check, and resolves the check's earlier flags it no longer reports. It runs on the whole repository only.
- **Session start shows open flags:** a count and the top 3, worded for awareness rather than as an instruction. `runlist hud --json` carries them as `flags`.

## 0.84.0 — 2026-09-22

### Added

- **`runlist new decision <plan> --question "…" @record.md`** adds a numbered entry to a plan's top-level decisions section: a `Disposition: OPEN.` line (or `HELD` with `--disposition held`) and the record as its body, with `## Decisions` created before `## Version History` when the plan has none. A decisions heading nested inside a workstream is left alone. The record and the question are required, and `updated:` is bumped in the same write. Ids are read only where a decision item starts (a heading, a list or bold lead, a table row, a register row), never from prose, where the same shape is as often a job code or a citation of another plan's decision.
  With `export const decisions = { register: { file, statusLine } }`, ids are one sequence across the corpus: the new id follows the highest the register or the plan uses, and the register block (the fenced block whose first line carries `statusLine`) gets the entry's row, the question plus the required `--answers`, linking the record. Both files are written in one locked set that refuses if either changed after it was read. The heading and prefix are `section` and `prefix` in the same block.
- **`runlist new hub <slug>`** makes a plan with a hub body: a coordination hub by default, a sprint hub with `--runlist a,b,c`, a roadmap with `--roadmap`.

### Fixed

- **An unknown type followed by a slug is refused.** `runlist new decison foo` used to create `decison.md` as a doc with `foo` as its whole body, because a first argument that is not a type is read as the name and the rest as an inline body. A single bare word in the body slot now stops with the list of types and the exact command for the doc it would have made. A name with a multi-word inline body, `@path`, or a path-shaped name is unchanged.

## 0.83.0 — 2026-09-22

### Changed

- **Every command that builds the index reuses what it already parsed.** Each document's frontmatter, links, checklist, summary and next step come only from its text, so they are now kept per file in `.runlist/parse-cache` and reused while the file's size, times and inode are unchanged. Everything that depends on config or the clock is still computed each run. A listing that does not validate no longer reads unchanged files at all. The cache is written only where the state directory already exists, is never an input (a damaged or other-version file is rebuilt), and `RUNLIST_NO_PARSE_CACHE=1` turns it off. Tests assert that uncached, cold and warm builds return identical documents, warnings and errors.
- **`plans`, `runlists`, `roadmaps` and the list presets skip validation they never print.** They show status, title, age and next step, and none of that comes from the validating passes. `--json` still runs them in full, because it emits each document's warnings and errors. Output is byte-identical on the same corpus.
- **Masking inline code before link extraction is one pass per line.** It used to copy the whole line again for every code span on it, and scanned from the first backtick run for every closer. A body with no `](` now skips the mask entirely. Output equivalence is covered by regression tests.
- **Plan listings stop computing canonical identity for plans with no ownership record.** Every plan's canonical identity listed each directory on its path, 3 times, to look for an ownership record that for most plans did not exist. The names in the ownership folder now rule those plans out first. Any record it cannot read, a symlinked plan, or a record found under the plan's real path still goes through the full check.

## 0.82.0 — 2026-09-22

### Added

- **`runlist refs` repairs document citations in code, where reference repair used to stop.** Archive and rename rewrite every reference inside the doc roots and nothing outside them, because every lifecycle sweep passes through a chokepoint that refuses anything but a `.md` file in a configured docs root. So a move left every source comment, docstring and string literal citing the pre-move path.

  `runlist refs <old> <new>` reports every citation by file and line, grouped with the counts first, and writes only on `--fix`. `runlist refs repair` walks every archived document and reports the citations still naming its previous path. That previous path comes from the archive directory mapping, which is the one move the tool leaves a readable trace of; a rename records none, so a renamed or hand-moved document is covered by the two-argument form.

  Three rules keep it from doing damage, each drawn from a measured risk. It matches the full repo-relative path only, never a bare basename, because a corpus cites document slugs as words in prose and matching one is how a rename corrupts an unrelated line. It replaces the path segment and nothing else, so a trailing `§` or `#` anchor, a backtick, a quote or a comma survives as written, and the replacement is spelled repo-relative, which is what a reader of a source comment can paste. A citation inside a string literal is reported in its own group and rewritten only with `--strings`, since one may be a value a test or a guard asserts on.

  `repair` reads each source file once and matches any document-shaped path in one pass, rather than sweeping the tree once per archived document. The match rule is identical either way, and a test asserts the two scans return the same hits.

  Four config keys, all additive: `codeRoots` (empty by default, and empty means nothing is scanned and output is unchanged), `codeExtensions` (an entry without a leading dot is an exact basename, which is how a file with no extension opts in), `codeExcludes` (vendored trees and generated output by default, where a rewrite is undone by the next codegen run) and `codeRefsUntouched` (files whose content is data keyed on document paths, reported and never written). A file that is not writable, or that resolves outside the repository, is refused by name.

### Changed

- **Archive and rename print what their doc repair could not reach.** After the count of documents they rewrote, both now print how many code-root citations still name the old path and the `runlist refs` command that fixes them, and both take `--fix-refs` to write those in the same run (`--strings` extends it to string literals). The code-root sweep runs after the move has committed rather than inside it: adding 500-plus files to the move's participant set would make the lock set and the rollback surface of every archive depend on files its correctness does not. With no `codeRoots` configured, their output is byte-identical to before.

## 0.81.0 — 2026-09-17

### Fixed

- **`runlist baton <plan>` no longer flips the status of a plan that is not in-session.** Baton's release is a claim release, but it applied to any plan it was handed: a prompt-refresh pass named a plan slug to re-save its handoff and silently got `awaiting-testing` → `active`, which it then had to notice and undo by hand. When the named plan is neither `in-session` nor owned by this session, baton now saves the prompt — still stamped with its `plan:` link, so the handoff loop still closes itself — and leaves the status alone, saying so. `--status` still states a transition deliberately, and a plan that is in-session or owned here releases exactly as before.

- **Commands are several times faster in large repos.** Three improvements in the shared index build:
  - The git-staleness check asked `git rev-list` for history matching every document path at once. Git matches each pathspec against each commit. Revision selection now uses the root pathspecs when the caller supplies them; the per-document dates, commits and warnings are unchanged, and a path whose latest commit falls outside the bounded window still reports "Git metadata is incomplete" rather than a stale date.
  - `Did you mean...` suggestions for unresolved references rebuilt the whole candidate list for every broken reference and then ran an exact edit distance against every basename and path in the index. The list is now built once per field type, and the distance walk stops as soon as it passes the 3-edit limit the suggester cares about. Suggestions are byte-identical.
  - `runlist prompts` built the full validating index, which reads every body in the repo, and then scanned the tree a second time to order the queue. It shares one frontmatter-only index instead, like `hud`.

  These changes reduce repeated parsing, history traversal and suggestion work.

## 0.80.0 — 2026-09-16

### Fixed

- **`runlist baton` (and `runlist new`) no longer hang on an open, silent stdin pipe.** Claude Code gives chained and backgrounded commands a stdin pipe that is never written or closed, so a bare `runlist baton` blocked until the tool call timed out (two minutes in one session). With no `@file`, `-` or `--message`, piped stdin is now read only if data arrives within 1.5 seconds; once data starts, it is read to the end. Redirected files (`< draft.md`) are read as before.

- **`runlist hud` fits its hook timeout in large repos.** It built the full index (every document body) to find pending prompts, which took 18 seconds in a repo of about 5,000 documents. Claude Code stops a SessionStart hook after 5 seconds, so those sessions never saw their pending prompts or the plan they own, including after compaction. `hud` now reads only the prompt directory's frontmatter and the ownership records (0.3 seconds on that repo). `hud --json` still builds the full index and reports validation errors.
- **`runlist new` with a draft that has its own `## ` headings no longer gets a repo's plan or doc template appended.** The built-in templates already used such a draft as the whole body; a repo that overrode `templates.plan` or `templates.doc` got the draft inside the template's first section with the template's outline after it, so a draft starting with `## Problem` produced two. Overrides now behave like the built-ins. A draft with no `## ` headings still fills the first section, and frontmatter in the draft still overrides the scaffold's.

### Added

- **The plugin gives the baton command when you ask for a handoff.** A new UserPromptSubmit hook (`runlist hud --prompt-submit`) runs when a message mentions baton, handoff, a resume prompt, or picking work up later. It tells the session which form to use: `runlist baton @<file>` when this session owns one plan (and names it), `runlist baton <plan-file> @<file>` when it owns several, and `runlist baton <slug> @<file>` when it owns none. The hook script checks for those words before starting Node, so other messages cost nothing, and it always exits 0, so an older CLI without the flag never turns a message into a hook error.
- **`runlist new --help` lists the repo's own types.** When run inside a runlist repo it ends with each creatable type, the folder it lands in, its starting status, its valid statuses, whether the repo overrides its template, and the roots `--root` accepts.

### Changed

- **`runlist new --help` opens with usage and what a draft does**: a draft with its own headings is the body, one without fills the first section, and a leading frontmatter block sets fields such as `status` and `next_step`.
- **Baton explains itself where agents look.** Sessions in a large repo ran `runlist baton --help`, often twice, before nearly every baton, because the usage line sat below line 20. `--help` now opens with the three forms (owned plan, named plan, slug-only) and what the resume should contain; the transaction details follow. A bare `runlist baton` lists the same three forms. `hud`, the main help and the canonical workflow block now write the form as `baton [<plan-or-slug>] @<draft-file>`.
- **The `/dotmd:baton` command triggers on the word "baton".** Its description now covers "baton this", "baton now" and "pick it up next time", so Claude invokes it rather than reading `--help`. It also tells the session to report the saved prompt name, and explains what to do when baton refuses because a handoff is already pending.

## 0.79.1 — 2026-09-16

### Fixed

- **`runlist doctor` and `runlist fix-membership` work on Node 20 again.** Both crashed with `guardByPath.values(...).map is not a function`: the membership repair used an iterator helper that only exists from Node 22, while the package supports Node 20. A new test scans the shipped sources for APIs newer than Node 20.
- **The OpenCode plugin now runs the CLI on Windows.** Node refuses to start a `.cmd` file without a shell, so on Windows the plugin never primed sessions with `hud` and never showed the prompt-read warning. It now uses a shell there; its arguments are fixed strings. Run `runlist update` to refresh the installed plugin.

## 0.79.0 — 2026-09-16

### Changed

- **The CLI now calls itself `runlist` everywhere.** Errors, warnings, hints, usage lines, `--help`, `hud`, `guard`, `init`, `doctor`, `update`, `install` and the npm postinstall notice all name `runlist` commands (for example `Run \`runlist --help\``, `No runlist config found`, `[runlist]`). Help text is now written that way in the source, so the display-time rewrite that produced it before is gone. Nothing was renamed: the package is still `dotmd-cli`, the repository is still `reowens/dotmd`, the Claude Code plugin is still `dotmd@dotmd` (so the skill `dotmd:dotmd` and commands `/dotmd:plans` etc. keep their names), and `dotmd` still runs the CLI alongside `runlist` and `rl`.
- **Global logs are written under new names: `runlist-misuse.log` and `runlist-errors.log`** (same directory, `~/.claude/logs`, or `RUNLIST_ERROR_LOG_DIR`; `DOTMD_ERROR_LOG_DIR` is still honored). Rotation backups follow (`runlist-misuse.log.1`, `runlist-errors.log.1`). The old `dotmd-misuse.log` is not renamed or deleted: `runlist misuse` and the `hud` repeat-offense recap read both files and merge them by time, so an older CLI still writing the old name stays visible.
- **Generated files carry a `runlist-generated:` banner.** The OpenCode plugin file (still `dotmd.js`) is written with it. Files stamped `dotmd-generated:` by 0.78.0 and earlier are still recognized as generated: `install opencode`, `update` and `install opencode --remove` refresh or remove them as before, their version is still read, and a same-version file with the old banner is restamped in place rather than duplicated. Retired `.claude/commands` teardown accepts either banner. The OpenCode plugin keeps setting both `RUNLIST_SESSION_*` and `DOTMD_SESSION_*` and still tries `runlist` before `dotmd`.
- **HTML export puts hash-named fallback pages under `__runlist/`.** `__dotmd/` stays reserved, so a document path inside an old export's fallback directory still gets a fallback name.
- **The canonical-workflow marker is `runlist:canonical-workflow`** in CLAUDE.md and the plugin skill. `check` still reads a block marked with the old `dotmd:canonical-workflow` spelling, as long as it opens and closes with the same spelling.
- **The plugin skill and commands teach `runlist` verbs** and allow `Bash(runlist:*)` and `Bash(rl:*)` in addition to `Bash(dotmd:*)`. README and CLAUDE.md use `runlist` for commands.
- **`doctor` also flags retired `runlist status` / `rl status` (and `pickup`/`release`/`finish`) mentions in docs**, not only the `dotmd` spelling.

Unchanged on purpose: `dotmd.config.*` files, `DOTMD_*` variables, the `.dotmd/` state directory and `.dotmd-` artifacts are still read; the `<!-- GENERATED:dotmd:start/end -->` index markers, the `dotmd_version` prompt key, the `dotmd.agent-context` schema name and the default `dotmd-export` directory keep their names, since existing files and scripts depend on them.

### Fixed

- **`npm test` no longer writes to the real `~/.claude/logs`.** A preloaded setup module points every test process at a temporary log directory.

## 0.78.0 — 2026-09-16

### Changed

- **`dotmd baton` refuses a second handoff instead of saving a `-2` copy.** When `resume-<name>.md` is already pending — or, in plan mode, any pending prompt links the same plan — baton saves nothing, leaves the plan's status alone, names the waiting prompt, and says to consume or archive it first. Previously it wrote `resume-<name>-2.md` beside the first, and the next session picked whichever sorted first.
- **A baton with no resume text says so in one line.** `Nothing saved: baton needs the resume you wrote, passed as @<file> or - (stdin).` replaces the multi-line usage block.
- **New plans are created `planned`, not `active`.** A plan being written down is not yet being worked; `dotmd use` starts it and `--status` still sets any other starting status. The status guard's refusal now names `runlist set` and `runlist new --status`.

### Added

- **`--no-claim` on `use`, `next`, `prompts use` and `prompts next`** consumes a baton prompt without starting the plan it links, for triage and cleanup passes. `use --no-claim <plan>` is refused rather than ignored.
- **The OpenCode plugin warns when a session opens a pending prompt directly.** OpenCode runs no Claude Code hooks, so reading `docs/prompts/*.md` with its read tool (or `cat` in its shell) printed a prompt without archiving it. The plugin now passes those calls to `dotmd guard` and appends its warning to the tool output. Archived prompts and unrelated calls are untouched, and no process is started for calls that name no prompt file. Run `dotmd update` to refresh the installed plugin.

## 0.77.3 — 2026-09-07

### Fixed

- **`dotmd install claude` repairs a plugin whose marketplace registration is gone, instead of skipping it as "already installed".** "Installed" now means the install record *and* its marketplace are both present in Claude's registries; a record alone is the state `claude plugin list` shows as "failed to load: Marketplace dotmd not found". `dotmd install` (status), `dotmd update --check` and `--json` name that state, and both `install claude` and `update` re-add the marketplace before touching the plugin. When Claude refuses the add, the output names the `extraKnownMarketplaces` declaration in `~/.claude/settings.json` whose source no longer matches — dotmd never edits that file.
- **`dotmd update` no longer stops at the first failed step.** A failing `claude plugin update` left the OpenCode integration stale without saying so. The hosts are independent, so every step now runs, a step whose prerequisite failed is skipped with a reason, and the failures are listed together with exit code 1.

## 0.77.2 — 2026-09-07

### Fixed

- **Codex sessions no longer fail closed on `use`, `set`, `baton` and `archive`.** Codex exports `CODEX_THREAD_ID` (and `CODEX_SESSION_ID`) to every tool shell — verified by printing the environment inside a real `codex exec` session — so dotmd now reads it as a per-session identity. Previously every Codex session hit "No authoritative session identity" because no Codex variable was in the recognized list.

## 0.77.1 — 2026-08-24

### Added

- **`rl` is a short, byte-compatible alias for the canonical `runlist` executable.** Shell completions register all three supported names (`runlist`, `rl`, and legacy `dotmd`), and release verification repairs or rejects any npm-managed global prefix missing the short alias.

## 0.77.0 — 2026-08-24

### Added

- **`runlist` is now the canonical executable, with `dotmd` retained as a byte-compatible alias.** New help, shell completions, config examples and machine-readable error codes use the new name. Repositories prefer `runlist.config.*` and `RUNLIST_*` environment variables while continuing to accept every supported legacy config and environment spelling through the compatibility window. The existing Claude Code plugin identity remains `dotmd` for now, but its hook wrapper prefers `runlist` and falls back to `dotmd`.
- **Existing local state migrates one way from `.dotmd/` to `.runlist/` on the first non-passive command.** Ownership leases, journals and terminal recovery evidence move without rekeying; new sidecar artifacts use `.runlist-*` while recovery readers accept both prefixes. Migration refuses live or unverifiable locks and nonterminal, missing or unreadable transaction manifests instead of guessing. HUD, guard, agent-context and dry-run commands never trigger the move.

### Changed

- **Release verification now requires both global executable names on every npm-managed Node prefix.** A current `dotmd` with a missing or stale `runlist` sibling is repaired and the release remains incomplete until both report the target version.

## 0.76.8 — 2026-08-24

### Fixed

- **Lifecycle moves now rewrite Markdown links whose labels are inline code.** The reference planner previously split prose around code spans before looking for links, so a common plan-hub link such as ``[`child.md`](child.md)`` was split across three fragments and its destination survived archive/rename unchanged. Rewriting now locates destinations against a same-length code mask and applies edits at offsets in the original line, preserving the code-formatted label while continuing to ignore links wholly inside code.
- **Double-backtick examples no longer hide later body links from validation.** Body-link extraction used a single-backtick regular expression that could pair the inner backticks of a double-backtick span and mask the remainder of a document. Extraction and lifecycle rewriting now share run-length-aware inline-code masking, including conservative multiline state, so they agree about which Markdown is prose without changing source offsets.

## 0.76.7 — 2026-08-24

### Added

- **`dotmd fix-membership` repairs the one mechanically safe direction of hub membership drift.** A live child plan with no `parent_plan:` may receive a back-reference only when exactly one live hub already names it in a non-one-way frontmatter `runlist:` or in the body execution order shared with `dotmd runlist next`. The command supports optional hub scope, `--dry-run`, and `--json`; writes child-relative forward-slash refs and `updated:` through the atomic multi-file mutation substrate; locks the authorizing hubs as read-only guards; and refuses ambiguous multi-hub ownership, existing parents, terminal/quiet documents, nested hubs, non-plans, one-way entries, and stale evidence. It never creates or edits hub prose.

### Changed

- **Mechanical membership repair now composes with `dotmd check --fix` and the existing preview-by-default `dotmd doctor` sweep.** Missing back-reference findings carry stable source metadata and are offered as `dotmd fix-membership`; orphan claims and wrong-parent conflicts remain explicitly manual. The parent-plan writer already used by `runlist add` is now shared, keeping path spelling, no-clobber behavior, timestamps, compare-and-swap checks, and rollback semantics identical across both mutation paths.

## 0.76.6 — 2026-08-24

### Added

- **Body-link validation now covers repo-local files, assets, and directories, not only `.md` documents.** The lightweight inline-link reader accepts ordinary and angle-bracket destinations, Markdown-escaped or percent-encoded spaces, optional titles, and query/fragment suffixes while continuing to ignore images, code, anchors, URI schemes, protocol-relative URLs, and root-relative site routes. Targets resolve only from the containing document, must remain inside the repository both lexically and after symlink resolution, and may be files or directories; frontmatter references retain their separate repo-root fallback contract.

### Fixed

- **Non-document link findings are never offered to document-reference auto-fix.** Body-link metadata now distinguishes document targets from files/assets and records the resolution reason. `fix-refs` is limited to missing document targets, preserves query/fragment and angle-bracket form, and refuses repository escapes; manual output directs file and asset findings back to the source document. Prompt target discovery and hub membership also ignore the newly visible non-document links. The full downstream source sweep found no missing repo-local targets and surfaced eight deliberate cross-repository paths for manual cleanup rather than validating machine-local files outside the checkout.

## 0.76.5 — 2026-08-24

### Changed

- **Unresolved frontmatter references are now errors on every non-terminal document.** The 0.76.4 compatibility window exposed references previously hidden by quiet statuses as warnings; after the measured downstream baseline was corrected to zero, this release completes the ratchet. `skipWarnings` remains an editorial-noise policy, broken body links remain warnings, and terminal historical documents remain explicitly skipped. A missing configured reference on a quiet live doc, journey, research record, or plan now makes `dotmd check` exit nonzero with the existing `ref-resolution` metadata.

## 0.76.4 — 2026-08-24

### Fixed

- **Quiet live statuses no longer disable factual link and reference checks.** Missing body-link targets are now reported as warnings for every non-terminal document, including statuses that suppress ordinary editorial noise. Missing frontmatter references on those quiet live statuses enter as compatibility warnings, preserving an exit-zero cleanup window before a later strictness ratchet; non-quiet live references remain errors. Terminal detection is also type-scoped when it comes from rich status declarations, so a terminal status name in one document type no longer hides validation for a live same-named status in another.

### Added

- **`dotmd check` now reports reference-validation coverage.** Text and JSON output distinguish records checked from terminal records deliberately skipped.

## 0.76.3 — 2026-08-24

### Fixed

- **Per-phase file manifests and status records were counted as independent phases.** The section walker carries the nearest H2 ancestor and excludes phase-shaped rows below `Files` headings. Compound report headings are excluded while ambiguous bare words remain eligible as real phases.

## 0.76.2 — 2026-08-24

### Fixed

- **Phase headings marked with dotmd's lightweight `✓` success glyph were not read as shipped.** dotmd prints U+2713 CHECK MARK in its own success output, but the phase reader recognized only `✅`, `☑`, and `✔`. A trailing `✓` therefore left a phase unmarked, while a leading `✓` prevented the heading from entering the phase set at all. The shipped-marker and leading-decoration vocabularies now both accept `✓`, including emoji-presentation form. A table-driven regression keeps every status glyph aligned across both paths and locks glyph priority over incidental prose.

## 0.76.1 — 2026-08-17

### Fixed

- **`dotmd new doc <name> @body.md` re-wrapped a document that already had a shape.** The plan templates have had a full-body shortcut for a while — a body that already authors `## Section` headings is a complete document, so it is emitted verbatim instead of being nested in the scaffold's single slot. The `doc` template never got it. Passing a written document produced a second `# Title` beneath the scaffold's, the placeholder line `> One-line summary of what this doc covers.` sitting above the author's own opening, the whole document buried under `## Overview`, and the skeleton's `## Version History` / `## Related Documentation` appended after a document that had already ended. Found by using it: writing this release's own reference doc required hand-deleting the wrapper afterwards. `doc` now uses the same shortcut as `plan`. Section-content input (no `## ` heading) still flows into the scaffold slot, which is what most `new doc` calls rely on. One deliberate consequence: an authored body with no summary blockquote now gets an honest `check` warning instead of a placeholder that silenced it while saying nothing.

## 0.76.0 — 2026-08-17

### Added

- **An unequipped OpenCode session now says so, instead of working quietly wrong.** 0.75.0 shipped the fix and the installer but put every nudge on a surface you have to go looking for — `doctor`, `install`, the npm postinstall line. None of them reach a session that is running *right now* under a process-scoped identity, and that mode is silent by construction: `use`, `set` and `baton` all work, they just share one identity across every session in the OpenCode process, so a second session can release the first one's plans. dotmd now writes one line to stderr on whatever verb the session reaches for first, naming `dotmd install opencode`. Once per session per repo (a marker under the gitignored `.dotmd/`), stderr so a `--json` caller's stdout stays parseable, skipped for `install`/`doctor`/`update` (which report it themselves) and for the `hud`/`guard` hooks (which fire on every tool call and must stay silent), and off under `DOTMD_NO_HINTS=1`. Once the integration *is* installed, a still-coarse session is one that predates it, so the line switches to "restart OpenCode" rather than sending you to fix what is already fixed. A warning, not an error: failing closed would undo the fallback that unblocked OpenCode in the first place.

## 0.75.0 — 2026-08-17

### Added

- **`dotmd install` — agent-host integration as a first-class verb.** The CLI on its own gives an agent no orientation and no session identity, and until now the only way to get either was knowledge that lived outside the tool: two slash commands in the README for Claude Code, and nothing at all for OpenCode. `dotmd install` reports what each host has and installs what it doesn't. `dotmd install claude` drives `claude plugin marketplace add` + `claude plugin install` — the FIRST install, which no dotmd command could do before (`dotmd update` deliberately skips the plugin step when nothing is installed, and the README's slash commands only work from inside a session). `dotmd install opencode` writes one auto-discovered plugin file into OpenCode's global config dir; OpenCode globs `{plugin,plugins}/*.{ts,js}` there, so no `opencode.json` edit is needed. Global rather than per-repo on purpose — dotmd retired per-repo generated scaffolding once already, and one file that `dotmd update` refreshes cannot drift the way a copy in every repo does. The generated file is version-stamped, and a `dotmd.js` without that stamp is treated as hand-authored: never overwritten, never removed, without `--force`.
- **An OpenCode plugin, giving OpenCode sessions per-session ownership and a session-start briefing.** OpenCode's `shell.env` hook is the only place a tool shell can learn the real session id, so the plugin sets `DOTMD_SESSION_ID` from it and records the OpenCode server process as the claim's owner — which also makes `dotmd doctor --claims` able to judge an OpenCode claim live or dead instead of `unverifiable` forever. It also runs `dotmd hud` into the system prompt at session start, the equivalent of Claude Code's SessionStart hook: OpenCode's Claude Code compatibility covers skills and the system prompt but **not** hooks, so before this an OpenCode user got the bare CLI with no primer, no guard and no skill. Identity rides the stable `shell.env` hook and priming rides `experimental.chat.system.transform`, so if OpenCode renames the experimental one the briefing stops and ownership keeps working.
- **`dotmd doctor --session` — what identity dotmd resolved, and from where.** Reports the id, the environment variable it came from, and whether that variable names *this* session or something coarser its siblings share (a host process, a terminal — sessions sharing an id can release each other's plans), plus whether the current host's integration is installed. This is the diagnostic whose absence let the OpenCode bug below go unnoticed: there was no way to ask what dotmd saw short of running a verb and watching it fail. `dotmd doctor` also appends a one-line nudge when the identity is degraded, and `npm i -g dotmd-cli` mentions the OpenCode integration when `opencode` is on PATH. None of these install anything — writing outside the repo stays behind the explicit verb.

### Fixed

- **Every OpenCode session failed closed on `dotmd use`.** The session-identity resolver looked for `OPENCODE_SESSION_ID` / `OPENCODE_SESSION`, and OpenCode sets neither — it sets no session-id variable at all. So a host the help text advertised as "recognized automatically" hit `No authoritative session identity` on a verb as ordinary as consuming a saved prompt, and the only way through was to set `DOTMD_SESSION_ID` by hand in every shell. The names were never verified against OpenCode, and nothing could have caught that: the test asserted dotmd honors `OPENCODE_SESSION_ID` when it is set, which stays true whether or not anything sets it. The resolver now falls back to `OPENCODE_PID` (namespaced as `opencode:<pid>`), which OpenCode's CLI middleware does set on the process every tool shell inherits, and records it as the claim's owning process so an OpenCode claim can be judged live or dead like a Claude Code one instead of reading `unverifiable` forever. It ranks below the session-scoped names and above `TERM_SESSION_ID`: one OpenCode process can host more than one session, but a terminal id is shared by every agent ever run in that window. For exact per-session identity, an OpenCode plugin can set `DOTMD_SESSION_ID` from its `shell.env` hook, which receives the real `sessionID`.
- **The candidate list was maintained twice.** `currentSessionId` (journal attribution) and `authoritativeSessionId` (plan ownership) each carried their own copy, and they had already drifted — the journal copy never learned the OpenCode names at all. Both now read one list in `util.mjs`.

## 0.74.6 — 2026-08-17

### Changed

- **The `docs/` planning tree is no longer tracked in git.** dotmd is developed by running it against a large private corpus, so its own plans, prompts and audits accumulate consumer detail as a matter of course — that is what makes them useful planning documents and what makes them unpublishable from a public repo. 104 files left the index and stayed on disk. `docs/` keeps its normal path, so `repoRoot` containment and every config default are untouched, and every dotmd verb still works. Nothing user-facing changes: the npm tarball never contained `docs/`. Chosen over a private nested repo (two repos to commit in for one change), over making the whole repo private (losing public source presence costs more than the history is worth for a published package), and over git-crypt (a fresh clone without the filter configured commits plaintext silently — the wrong failure mode for the thing whose job is not leaking).

### Added

- **A guard against private names reaching public test fixtures.** dotmd is developed by running it against a large private corpus, and this is a public repo — so measuring the tool produces real module names, and writing a fixture from what you just measured publishes them. A denylist of private names cannot live here, since publishing the list *is* the leak. `test/fixture-vocabulary.test.mjs` inverts that: it asserts every `module:`/`modules:` value in `test/` comes from a declared allowlist of neutral words, which is safe to publish precisely because those words carry no information — and unlike a denylist it catches a name nobody had yet identified as private, the first time anyone writes it. It runs on every `npm test`, so it gates releases with no external setup. `CLAUDE.md` states the rule it enforces: preserve the shape, replace the words; aggregates are evidence, anything identifying a single plan, module, product or repository is not.

### Fixed

- **`dotmd baton` produced saved prompts that `dotmd use` refused to open.** Baton stamps a `plan:` link on the prompt and parks the plan in the same call, but only `active` and `planned` are startable — so parking as `paused`, `awaiting`, `partial`, `blocked` or `queued-after` (four of which baton's own error message recommends) created a prompt that could never be consumed. Five of seven release statuses were broken. Nothing detected it: `check` and `doctor` were both silent, while the SessionStart hud kept telling every new session to run the one command guaranteed to fail. `dotmd use` now always delivers the body and archives the prompt, skipping only the claim, and prints why: `→ Not claimed: docs/plans/x.md is blocked — dotmd set active docs/plans/x.md to unpark it`. The unpark hint names a status the repo actually configures as startable rather than hardcoding `active`. Same change covers the other unclaimable cases — a plan another session holds, one already closed, a malformed or missing link — none of which is a reason to withhold a body the prompt exists to carry.
- **A release status that files the plan elsewhere left the prompt's link stale on arrival.** `paused` files a plan into `docs/plans/held/` (`lifecycle.filedStatuses`), but the prompt is created inside that same transaction and so recorded the pre-move path. `plan` is deliberately not a `referenceFields` entry, so the move's own reference rewrite never covered it and nothing validated it. Baton now repoints the link after the move.

## 0.74.4 — 2026-08-16

### Fixed

- **A status marked quiet by one type silenced that status name for every other
  type.** `skipWarnings` (and `quiet:`) are declared per type, but the derived
  `lifecycle.skipWarningsFor` was a flat union of status *names* with no type
  qualifier — so a config declaring `journey.active: { skipWarnings: true }`
  suppressed surface, summary, deprecation and reference warnings on every
  `active` **plan** in the repo. Statuses are type-scoped everywhere else
  (`typeStatuses`, `isValidStatus`), and now the suppression that reads them is
  too: a type that declares rich statuses answers for its own statuses, including
  answering "not quiet" for a name another type marked quiet. A type that
  declares none, an untyped doc, and an explicit repo-wide
  `lifecycle.skipWarningsFor` all keep reading the flat set, so array-form
  configs are unchanged. Expect previously-hidden warnings to appear on the
  affected statuses — in one repo this took a `check` from 13 warnings to 192,
  nearly all of them auto-fixable with `dotmd doctor --frontmatter-fix`.
  `dotmd statuses` reports `skipWarnings` per type for the same reason.

## 0.74.5 — 2026-08-16

### Fixed

- **A link whose text was a code span was invisible to every body-link reader.**
  `extractBodyLinks` deleted inline code before matching links, so the commonest
  idiom in a plan hub — ``[`plan.md`](plan.md)`` — collapsed to `[](plan.md)` and
  failed the regex for having empty text. One real hub reported **1 link out of
  hundreds**. Since that list is what validates body links, none of those links
  were ever checked for breakage either; fixing it surfaced 7 long-dead links in
  a single repo. Inline code is now masked to same-length filler instead of
  deleted, so a link inside code (`` `[fake](x.md)` ``) still doesn't count.
- **A hub's descriptive prose was read as a membership claim.** A body section
  was parsed as a link *list* — every `.md` link in it is a ranked child — purely
  because its heading matched a name like `Runlist`. Sections written as tables
  then ranked each row's commentary: a row about plan A whose prose said "A
  spawned B and C" claimed B and C for the hub, and warned them for not naming it
  as parent. Now the shape decides, not the heading: a table row contributes its
  first link, and a list line contributes its first link, so an item's commentary
  is no longer a claim. This removed 11 false membership warnings in one repo.
- **A plan that declared its `execution_mode` was still nudged to change it.**
  The `*-runlist` slug heuristic skipped only `coordination` and `roadmap`, so a
  plan that had explicitly answered — `implementation` — was told to relabel
  itself a coordination hub. The field is canonical and the slug is only a
  fallback for hubs predating it, so any explicit `execution_mode` now ends the
  nudge. It misfired on exactly one population: plans *about* runlists, whose
  slug contains the word while the document is ordinary work.

## 0.74.3 — 2026-08-13

### Fixed

- **`dotmd new` ignored `--root` as soon as the name contained a slash.** A
  directory prefix switched resolution to repo-relative and discarded the root
  the flag had just chosen — so `dotmd new doc prospects/kim --root docs` died
  with "outside every configured root", and the one flag that error advertises
  could not fix it. `--root` now applies to a nested name (`docs/prospects/kim.md`),
  while a prefix that is already a full repo path stays where it points rather
  than nesting under the root twice. Without `--root`, a prefix pointing outside
  every root is still an error — which root is genuinely ambiguous — but the
  message names the flag, shows where it would land, and lists the roots.
- **A type with no root of its own landed in whichever root was listed first.**
  For a project listing `docs/plans` before `docs`, that put every `doc` in the
  plans root. When one configured root contains the others it is structurally
  the catch-all, so it wins now; projects with a single root, or with flat
  sibling roots and no container among them, are unaffected.
- **The `Root:` line named the root resolution started from**, not the one the
  file landed in — reporting `Root: plans` while writing `docs/prospects/`.

## 0.74.2 — 2026-08-13

### Added

- **A plan claim can now tell you whether its owner still exists.** Claims record
  the process that owns the *session* (`CLAUDE_PID`, or `DOTMD_SESSION_PID` to set
  it explicitly) rather than the `dotmd` process, which exits within the second
  and so could never say anything about whether the session outlived it. That
  makes the liveness check dotmd already uses for transaction owners apply to
  claims: `set`, `archive`, `baton`, and `rename` now reclaim a plan whose owning
  process is **provably** gone, instead of refusing forever. Provably is the same
  bar a forced hook-delivery takeover uses — a probe that came back `ESRCH` on
  this host, or a pid whose process start-identity no longer matches. A reused
  pid reads live, another machine's claim reads unverifiable, and a record
  written before this release has no owner to probe; all three keep refusing and
  leave the takeover to an explicit `--force`.
- **`dotmd doctor --claims`** — the counterpart to `--transactions`, for the
  wedge that hits one plan rather than the whole repo. Reports every claim with
  its age, session, and owner liveness. `--apply` releases the ones whose process
  is provably gone (their plans return to `active`). Claims dotmd cannot judge
  are never released by `--apply` alone — "I can't see the owner" is not evidence
  the owner left — and need `--older-than 24h`, which is you supplying the
  judgement dotmd doesn't have, as a policy rather than a guess.

  Existing records pre-date the owner field, so they all read `unverifiable`:
  clearing a repo wedged before this release is a one-time
  `dotmd doctor --claims --apply --older-than 24h`.

### Fixed

- **`doctor --claims --apply` could not run from a shell with no session identity
  of its own.** It released through `dotmd set active`, which demands an
  *authoritative* session id — so the command that exists to unwedge a repo whose
  sessions are gone refused to work from a bare login shell, a cron job, or a
  container, which is exactly where you reach for it. Releasing a claim stamps
  the id in as provenance and takes nothing, so the repair now supplies its own
  operator identity when the shell has none.
- **`@-` discarded a body that was already on stdin.** `@path` reads a file and
  `-` reads stdin, so `@-` is the natural composition of the two spellings dotmd
  documents — and it took the `@` branch, hunted for a file literally named `-`,
  and died with `Body file not found: -` while a valid heredoc sat unread. It
  happened three times in one repo's session history, each time on a `dotmd
  baton` whose resume draft was piped in and then thrown away. `@-` now means
  stdin. A file genuinely named `-` is spelled `./-`, per the usual convention,
  and still reads as a file.
- **`doctor --claims --apply` could not clear a claim whose plan had been
  deleted.** The release routes through `dotmd set active`, which needs a file to
  write the status into, so an orphaned record failed with `File not found` and
  survived every sweep — two of fourteen claims in the repo this feature was
  built for. Those records also poison the path they name: the record key is a
  hash of it, so a plan later created there was born owned by a session long
  gone. Such a claim is now released from its own record (re-checking under the
  lock that the plan really is missing, since that is the whole justification for
  skipping the status write), and the report says `released (plan no longer
  exists)` rather than promising a plan that is `active again`.
- **"Plan is busy in another session" was a dead end.** The refusal printed an
  opaque session UUID and stopped — no indication of how long the claim had been
  held, and no mention of `--force`, which every command that hits it accepts.
  Since nothing expires a session claim, an owner three days dead looked exactly
  like a colleague mid-edit. A survey of real sessions in a busy repo found 16 of
  these against 7 plans, every owner long gone, and not one recovered: agents
  re-ran the same command with the plan addressed differently (path, then slug),
  reading "busy" as "you named the plan wrong". The message now carries the claim
  age and the recovery verb:

  ```
  Plan is busy in another session: docs/plans/guard-estate-audit.md
    held by session 8a6d80ee-… since 2026-08-10T00:11:41.322Z (3d ago)
    If that session is gone, re-run this command with --force to take the plan over.
  ```

  `rename` gets its own recovery line, because a rename carries the claim to the
  new path rather than ending it and so has no `--force` of its own — it names
  `dotmd set <status> <plan> --force` instead.

## 0.74.1 — 2026-08-12

### Fixed

- **A forced takeover could end up owning a plan the file no longer calls
  in-session.** An `adopt`-shaped claim (`dotmd use --force` on a plan that is
  already `in-session`, or adopting an unowned legacy one) renders no new plan
  content, so its mutation set held only the ownership record — it neither
  locked nor compare-and-swapped the plan file its decision came from. A
  concurrent `dotmd set active` landing in that window won the status write while
  the claim still took ownership, leaving a record owning a plan whose
  frontmatter said `active`. The claim now carries the plan file as a read-only
  **guard**, so it is refused if the plan changed after the claim was prepared.
  This was the cause of the `pickup-ownership` race test failing intermittently
  on CI (3 of the last 8 runs on `main`, across four different Node legs): the
  test was right and the product was racy, not the other way round.
- `mutateFileSet` and `moveFileAtomic` accept `guards` — read-only participants
  that take part in locking and in the same compare-and-swap as `updates` but are
  never written. They express "this mutation is only valid while that file still
  says what I read", which a no-op update would fake at the cost of rewriting
  bytes and reporting the file as changed. A guard conflict is detected before
  anything is created, so it leaves the tree byte-identical — not even an empty
  directory behind — and, in the move path, before the transaction manifest
  exists, so it can never leave a transaction to recover from.

## 0.74.0 — 2026-08-12

### Added

- **Membership drift is now checked in both directions.** A hub's list of
  children and the plans that claim it via `parent_plan:` are two halves of one
  relationship, and either half can go stale alone. dotmd already warned when a
  `runlist:` child lacked the back-ref; these are the two arrows it didn't cover.
  - A plan sets `parent_plan: <hub>` and the hub references it **nowhere** — no
    reference field, no body link → warning on the **hub**. A membership only
    one side records is invisible to every hub view (fold, rollup, next-pickup),
    since all of them read the hub's half.
  - A hub's **body order** (`## Ranked queue` / `## Order of operations` — the
    list `dotmd runlist next` walks) ranks a plan that carries no `parent_plan:`
    at all → warning on the **child**, the file that needs the edit. This is the
    existing `runlist:` back-pointer finding extended to the body-order hubs it
    couldn't see; children already covered there are skipped, so one missing
    back-ref is never reported twice.
- Membership is deliberately **not** inferred from an ordinary body table. Rowing
  a plan somewhere in a hub's body says "related", not "this hub owns you" — the
  same pointer-row principle the status guard uses.
- A ranked plan whose `parent_plan:` names a **different** hub is deliberately
  silent. Measured against a real estate: an aggregator hub ranking plans owned
  by other programs is legitimate and common, and demanding exclusivity would
  fire on every such row with no fix that doesn't break the other hub's claim.
  Only the unambiguous half — a ranked plan claiming no parent at all — warns.

## 0.73.0 — 2026-08-12

### Added

- **Hub status drift is now a check.** A runlist / coordination / roadmap hub
  rows its children in a table and prints each child's status by hand, and
  nothing kept that word honest: the child goes `archived`, the hub still says
  `active`, and every later reader plans against a status that stopped being
  true. `dotmd check` now reads the status beside each row's link and compares it
  with the plan's real status. Everything it needs was already owned by dotmd —
  the vocabulary comes from `types.<type>.statuses` resolved against the
  *child's* own type, the link goes through `resolveRefPath`, the status comes
  from the index, and a child under the archive dir counts as archived whatever
  its frontmatter says.
- `dotmd sync-status [<hub>...] [--adopt] [--dry-run] [--json]` rewrites the rows
  that drifted. Case is preserved (`Active` stays capitalized) and nothing else
  in the cell is touched — the prose beside the status is why the row exists.
  `dotmd check --fix` and `dotmd doctor` rewrite status tokens too; only
  `--adopt` **adds** `<!--s-->…<!--/s-->` markers, because wrapping a word is a
  content edit to prose the user wrote.
- Detection is positional and needs no adoption pass: strip HTML comments, take
  the cell's leading token, match the vocabulary. Measured against 472 already-
  marked rows in a real estate, that agrees with the marked span 96% of the time
  and picks a wrong token zero times — every miss leaves a leading word outside
  the vocabulary, so it declines rather than rewriting confidently. A
  `<!--s-->active<!--/s-->` marker pins the remaining 4% (a status sitting behind
  a bolded headline).
- Drift **warns** when the token was inferred and **errors** when it sits in a
  marker, instead of adding a config knob: `dotmd check` exits 0 on warnings and
  1 on errors, so a positional match nudges while a marked span — the author
  declaring dotmd owns that word — fails the check. No repo that never asked for
  this starts failing builds over an inference.
- A row with no readable status is split three ways, not lumped together: a
  table with **no status column** is a pointer row and stays silent; a row under
  a `Status`/`State` column whose cell holds no readable status **warns** (that
  row opts out of the invariant invisibly, and it is where real drift hides); a
  readable token is compared. Collapsing those floods correct hubs with false
  positives.

## 0.72.1 — 2026-08-12

### Added

- `dotmd init` now leaves a committable file in each type subdirectory: a sample
  `docs/plans/example-plan.md` (status `planned`, and it says how to delete
  itself) and `docs/prompts/.gitkeep`. Git cannot track an empty directory, so
  both scaffolded dirs previously existed only on the machine that ran init and
  vanished for the next clone. Only ever written into a genuinely empty dir —
  re-running init over a real estate never seeds a sample, and deleting the
  sample sticks.
- `dotmd init` adds `<docs>/prompts/*.md` to `.gitignore` alongside `.dotmd/`.
  The live saved-prompt queue is session-local by design and the workflow docs
  said never to commit it, but nothing enforced that — a plain `git add -A` from
  any session swept the queue into the repo. The single `*` stops at the
  directory on purpose: `prompts/archived/` is the committed historical record
  and stays tracked.

### Fixed

- `dotmd use` claims a resume prompt's linked plan when the `plan:` link is
  written doc-relative (`../plans/x.md` from `docs/prompts/`), not only when it
  is repo-root-relative. `plan` is not a `referenceFields` entry, so nothing
  validates or rewrites it — `dotmd check` reported a clean estate while
  consumption died with "Linked plan is missing" against a plan that was plainly
  there, stranding the handoff. The link now resolves through `resolveRefPath`,
  the same resolver validation uses, which accepts both forms.
- `dotmd init` renders the document index against what it just scaffolded
  instead of shipping a "no docs yet" placeholder that the sample plan
  immediately contradicted. A fresh init is now warning-free on first `check`.

## 0.72.0 — 2026-08-12

### Added

- `minDocs` config key (and `dotmd check --min-docs <n>`) puts a floor under the
  scan surface. Every other check asks "is this doc wrong?"; none could ask "did
  we look at anything?" — so a broken root or an over-eager exclude reported zero
  errors, output byte-identical to a clean estate. Off unless configured, and
  skipped for path-scoped checks, which are deliberate subsets. Deliberately an
  error rather than a warning: a warning exits 0, which is the outcome the floor
  exists to prevent.

### Changed

- `dotmd grep` / `query --body` excerpts hide HTML comments, which render as
  nothing but were shown raw. Matching still runs against the raw line, so a term
  that only occurs inside a comment is never lost — the raw line is shown when
  stripping would hide the match.
- Repo-level check errors (those with no owning document) no longer render as
  `undefined: <message>`.

## 0.71.4 — 2026-08-05

### Fixed

- Moving a document now updates links that spell its name in a different case
  (`[x](CASING.MD)` for `casing.md`), where the filesystem folds case — macOS
  and Windows. `realpath` resolves symlinks but not case, so the rewriter's
  exact compare never matched those links, while validation (which resolves
  with `existsSync`) considered them perfectly valid: `dotmd check` called such
  a link fine, the move silently left it pointing at the old path, and only then
  did check call it broken. The tie-break is the inode rather than a guess about
  the filesystem — same device and inode means the two spellings are one file,
  which is only true where the filesystem itself folds case. A case-sensitive
  filesystem is unaffected: `Foo.md` and `foo.md` are separate inodes and stay
  separate, and two documents that differ only by case are never guessed
  between. Verified by running the suite on a case-sensitive APFS volume.

### Changed

- The reference rewrite that runs on every move got ~6× faster, which takes a
  status change in a 2,000-doc repo from 3.8s to 2.6s. Two changes, both
  measured against a real corpus and both asserted to produce a byte-identical
  rewrite set:
  - Resolving one reference cost two `realpath` walks, and the
    repository-relative spelling usually does not exist — so it climbed the tree
    doing a `realpath` per ancestor. Over a corpus-wide sweep that was tens of
    thousands of syscalls across a few hundred distinct paths. Resolution is now
    memoized on the identity set, so the memo is scoped to one sweep and cannot
    outlive a mutation.
  - A document that never names the moved file cannot reference it, so the
    fence-aware CommonMark walk is skipped for those — in practice ~99% of the
    corpus. The check mirrors the resolver: case-folded, with the same backslash
    escapes unwound, and aware of every name a symlinked document answers to. A
    repo that symlinks docs at all falls back to the full walk.

## 0.71.3 — 2026-08-05

### Fixed

- A move (`dotmd set`, `archive`, `rename`) no longer loses a race with ordinary
  Git activity and wedges the repo behind it. Three defects compounded, all
  reproduced against a 3,900-doc repo with a concurrent `git status` loop:
  - **Locking flushed once per lock.** Acquiring a lock cost a full directory
    flush (~6 ms on APFS), and a reference sweep locks every doc in the repo — 66
    seconds of lock cycle for 3,871 docs, all of it sitting between the move's
    Git index snapshot and its publication. Mutual exclusion comes from `mkdir`
    being atomic, which needs no flush, so the set is flushed once. Same lock
    cycle now takes 2.4 s, and the whole `set` went 39–53 s → 3.7 s.
  - **The index CAS compared against a stale snapshot.** It was captured before
    the content phase, so anything that rewrote `.git/index` meanwhile — a bare
    `git status` rewrites it to refresh its stat cache — failed the move. Staging
    now re-bases on the generation current at staging time (nothing of ours has
    reached the index yet, so our staging belongs on top of the peer's, exactly
    what `git mv` produces), and a publication that provably lost the race is
    retried on a fresh generation. A refused `git add` is still not retried.
  - **A clean rollback was recorded as a failed one.** When staging failed before
    `.git/index` was replaced there was nothing of ours to restore, but the
    index differing from our snapshot was read as a failed rollback — as was a
    peer's `.git/index.lock` during scratch-state cleanup. Either retained the
    transaction as `failed-manual`, and a retained transaction refuses **every**
    later mutation in the repo until `dotmd doctor --transactions --apply` clears
    it. Both are now recognized for what they are: the move fails, the rollback
    completes, the peer's staging is preserved untouched, and re-running works.

## 0.71.2 — 2026-08-05

### Fixed

- `dotmd archive` works again in a repo that gitignores its docs root while
  force-tracking the docs inside it (`docs/` in `.gitignore` plus `git add -f`).
  Staging the destination used a bare `git add`, which applies ignore rules to
  the new path even though the content came from a tracked file; that failed the
  transaction and rolled the whole move back, so the plan never moved and every
  later archive hit the same wall. `git mv` permits exactly this relocation —
  ignore patterns govern new *untracked* paths, not the relocation of content
  git already tracks — so the destination is now force-staged when the source
  was tracked. An untracked source stays subject to the ignore and is still
  moved without being forced into the index.
- The release's global-CLI sync no longer misidentifies a second Node prefix.
  `npm version` exports its resolved config as `npm_config_*`, and a child npm
  lets those inherited values override its own npmrc — so asking a sibling npm
  for its global prefix returned the release shell's prefix. With Homebrew
  alongside NVM, the second copy looked unmanaged, was skipped as
  "tool-managed", and then failed the release as stale; `npm run release:resume`
  inherited the same variables and could not recover it either. Sibling npm
  spawns now run with those variables stripped.

## 0.71.1 — 2026-08-05

### Changed

- The plugin skill and `/prompts` command teach `dotmd prompts show --all`. The
  skill previously described triage only as `dotmd prompts show <file>`, one file
  at a time — which is what sent sessions to `Read` per file in the first place.
- The skill documents `dotmd doctor --transactions` under a "when mutations
  refuse repo-wide" heading, so a wedged repo has a route out from the agent side
  rather than only from the error text.
- `@/tmp/baton.md` and `@/tmp/my-draft.md` join the recognized body placeholders,
  matching the example paths the `/baton` command and the placeholder error
  themselves print. A real file at either path still wins.

## 0.71.0 — 2026-08-05

### Fixed

- A transaction that could not acquire its path locks during recovery is no
  longer marked `failed-manual`. Recovery runs at the top of every move and
  sweeps every manifest in the repo, so contention on an unrelated transaction —
  typically a second session recovering the same one — was being recorded as
  damage. Because a `failed-manual` manifest makes *every* later mutation refuse,
  one transient 2s lock timeout could brick `set`, `archive`, `use`, `baton`, and
  `rename` repo-wide, and the error named a file the failing command never
  touched. Lock contention now defers the transaction, which stays recoverable.
- `dotmd baton <slug> @draft` (and other unsubstituted placeholders such as
  `@<draft-file>` or a copied `@/tmp/draft.md`) now says the argument is a
  placeholder and shows the three real body-input forms, instead of failing with
  a bare `Body file not found: draft`. The wrap-up nudge and the `baton`
  signature no longer render the placeholder as a runnable path — that nudge was
  the copy source for the failures. A real file by one of those names still wins.
- `npm pack --json` is read in both the npm 10 (array) and npm 11 (object)
  shapes, so the packaging test no longer fails — and no longer blocks releases —
  on newer npm.

### Added

- `dotmd doctor --transactions` reports pending mutation transactions: status,
  owner liveness, and each participant's current generation. `--apply` clears the
  transactions whose canonical files already agree on one generation, touching no
  document content; anything ambiguous is reported for manual review. Previously
  a wedged transaction had no CLI surface at all — the only guidance was to
  hand-restore generations and delete the manifest. The repair message now points
  here.
- `dotmd prompts show` accepts several prompts, plus `--all` (the whole pending
  queue) and `--limit N`. Triaging a backlog previously had no bulk affordance,
  so sessions fell back to `Read` file by file — 149 guard events, including
  single sessions sweeping 25-28 prompts. The `read-prompt` guard now names
  `--all`. Single-prompt output is unchanged.

## 0.70.4 — 2026-07-29

### Fixed

- Publishing a mutation on Windows now retries a rename that fails with
  `EPERM`/`EBUSY`/`EACCES` because another process holds the file open — an
  editor, an antivirus scanner, the search indexer, or a concurrent `git`. The
  path lock only serializes other dotmd processes, so these holders could
  previously abort a mutation that had acquired the lock correctly. The retry
  covers the document publish, the transactional-move source backup and target
  publish, exclusive creation, the transaction manifest, the staged `.git/index`
  publish, and `dotmd.config.mjs` rewrites. POSIX behaviour is unchanged: a
  rename there never fails this way, so the codes still surface immediately.
- The Git literal-pathspec regression test no longer uses a fixture filename
  that cannot exist on NTFS, which had failed every Windows CI run since 0.70.1.

## 0.70.3 — 2026-07-14

### Fixed

- Consuming a saved prompt no longer scans and locks the entire managed corpus
  to rewrite inbound references to that session-local, gitignored prompt.

## 0.70.2 — 2026-07-14

### Fixed

- `dotmd use` now tolerates an accidentally duplicated `dotmd use` command
  prefix before the document path.

## 0.70.1 — 2026-07-14

### Fixed

- Basic read and lookup commands no longer perform the bounded 10,000-commit
  Git/frontmatter drift scan on every index build. `check` and `doctor` retain
  that validation, while explicit Git filters and `touch --git` continue to
  request metadata directly.
- `doctor --apply` now includes long-frontmatter repair, and preview closeout
  counts match the fixers while manual actions include the validation reason.
- Singular metadata migrations, including populated block-form values, are
  classified as fixable only when `lint --fix` can perform the migration.
- `touch --git` accepts multiple explicit files and date synchronization now
  converges across consecutive and multi-file metadata-only commits by ignoring
  commits that changed only the top-level `updated:` line.
- Bounded Git metadata scans count only relevant history, skip statuses excluded
  from staleness checks, and retain enough per-file history to resolve metadata-
  only commits without another full history walk.

## 0.70.0 — 2026-07-14

### Added

- **Atomic lifecycle and multi-file mutation contracts.** Managed writes use
  bounded locks, snapshot conflict detection, atomic replacement, durable
  ownership, transactional moves, and recoverable completion for index and hook
  side effects.
- **Agent-context v1 and centralized command schema.** Passive machine context
  is versioned, bounded, type-aware, and configuration-derived, while command
  grammar now drives validation, help, and completion ownership from one source.
- **Cross-platform CI.** The full suite now runs on Ubuntu Node 20/22/24, macOS
  Node 22, and Windows Node 22.

### Changed

- Git-derived document dates are scoped and bounded with explicit degradation
  metadata instead of silently dropping all history after an oversized scan.
- Human and machine path output uses stable repository-relative identities
  across supported operating systems.
- README is a concise onboarding and concepts guide; complete command syntax
  remains generated by `dotmd help all`.

### Fixed

- Dry-run and passive context paths suppress repository, journal, hook, and
  generated-index writes.
- Guard input handling is bounded and redacted, with fail-closed behavior only
  where the command contract requires it.
- `dotmd use <file>.md` now resolves shell-expanded basenames from a nested
  current directory directly and uses a non-validating prompt lookup, avoiding
  a full Git/history/validation scan before starting the plan.

### Removed

- **Removed the unsupported Notion import/export/sync integration.** The shipped implementation targeted a retired SDK contract and had no API-level compatibility coverage, so the command, config surface, completion entries, package keyword, implementation, and optional dependencies have been removed rather than advertised as functional. Restoration requires data-source API mocks, stable `notion_id` identity, YAML-safe serialization, an explicit conflict policy, partial-failure reporting, and a live workspace smoke test.

## 0.69.0 — 2026-07-09

### Added

- **Prompt consumption now claims its linked plan.** Baton stamps the resume
  prompt with the plan reference, and `dotmd use` atomically consumes the prompt
  and claims a startable target for the receiving session.

### Fixed

- Baton no longer adopts another session's sole in-session plan.
- `lint --fix` removes empty deprecated singular keys cleanly.
- Post-version automation refreshes and verifies the Claude Code plugin.

## 0.68.0 — 2026-06-29

### Added

- **Baton-less session exit nudge.** Releasing an in-session plan without a
  saved handoff now points agents to `dotmd baton`, closing the last unguarded
  step in the resume loop.

## 0.67.0 — 2026-06-29

### Added

- **Roadmaps above runlists.** `dotmd roadmap` and `dotmd roadmaps` recursively
  roll up progress across child runlists, expose each child's next pickup, and
  support cross-runlist `roadmap next` selection.
- `dotmd new plan <name> --roadmap` scaffolds a roadmap hub.

### Fixed

- Roadmap hubs are classified separately from coordination runlists and held
  out of actionable plan counts.

## 0.66.0 — 2026-06-29

### Added

- **Canonical workflow drift guard.** `dotmd check` and `dotmd doctor --project`
  compare the marked workflow contract in `CLAUDE.md` and the plugin skill so
  the two agent-facing surfaces cannot silently diverge.

## 0.65.1 — 2026-06-29

### Fixed

- Runlist next-pickup selection skips parked children as well as archived ones.
  Parked work remains visible and does not count as complete.

## 0.65.0 — 2026-06-29

### Added

- **Runlist mutation verbs.** `runlist add`, `remove`, and `reorder` keep the
  hub array, child `parent_plan` references, and body order list synchronized.
- Existing plans can be attached by path or slug, while bare slugs scaffold a
  planned child stub.

### Changed

- Runlist hubs are held out of headline leaf-plan counts, with a discoverability
  footer when status filters hide them.

## 0.64.3 — 2026-06-29

### Fixed

- Frontmatter mutation preserves CRLF files, rejects Windows-sensitive guard
  edge cases correctly, and has direct coverage across mutation paths.

## 0.64.2 — 2026-06-28

### Added

- `dotmd update` is surfaced in onboarding and command help.
- Brownfield config generation emits the detected modules taxonomy.

## 0.64.1 — 2026-06-28

### Added

- `dotmd new plan --lite` and `--audit` provide minimal and findings-oriented
  plan body variants without replacing the default full plan template.

## 0.64.0 — 2026-06-28

### Added

- `dotmd new plan --runlist` scaffolds a sprint hub and ordered child plans.
- `dotmd new plan --coordination` scaffolds a prose-first coordination hub.

### Fixed

- Dispatcher flag ownership, plugin release packaging, archive semantics,
  moved-file reference repair, onboarding guidance, and completion/help drift
  were hardened together.

## 0.63.0 — 2026-06-28

### Added

- Coordination hubs can derive pickup order from linked ranked-queue body rows.

### Fixed

- Status and archive moves repair inbound repository-relative frontmatter
  references consistently.

## 0.62.0 — 2026-06-28

### Added

- **Runlist-aware dashboards.** `plans`, `briefing`, and `health` fold sprint
  children, separate coordination hubs from leaf counts, and expose next pickup.
- `dotmd runlists` adds a dedicated coordination dashboard with sorting and
  shared hub labels.

## 0.61.0 — 2026-06-11

### Added

- **`dotmd baton` — the one-command handoff.** Saves the resume prompt
  (`resume-<plan-slug>`, collision-safe `-2`, `-3`, …), releases the plan with a
  single status flip (`in-session → active` by default; `--status`/`--note` to
  override), and prints the exact `git commit` for the plan's frontmatter change
  — prompt explicitly kept out of the pathspec. Resolves *this session's* plan
  via the journal, falling back to the only in-session plan. Body via `@path`,
  stdin, or `--message`; refuses to mutate anything until the body is secured.
  The plugin's `/baton` command is now a thin wrapper around it instead of a
  three-step choreography (real-world sessions kept expanding those steps into
  repo triage).
- **Baton slug mode — "save a resume prompt" works with no plan claimed.**
  `dotmd baton <slug> @draft` saves `resume-<slug>` and touches nothing else:
  no status changes, no commit hint, no plan required. Bare words that resolve
  to a plan still engage plan mode; path-looking args still die on typos so a
  mistyped plan path can never silently become a prompt name. `--status`/
  `--note` are ignored with a warning in slug mode.
- **`dotmd prompts show <file>` (alias `peek`)** — read-only peek at a saved
  prompt without consuming it. The sanctioned triage path; the guard's
  cat/read-prompt warnings now point at it instead of nudging `dotmd use`
  (which, run on a prompt you just saved, destroyed the handoff).
- **`dotmd hud --json` exposes `.owned`** — the journal-attributed in-session
  plan for this session (`{ path, title, via }`, null when unattributable).
  The help text previously documented this field but it never existed.
- **`dotmd doctor --project` workflow-drift checks** — flags docs without a
  frontmatter block (every status verb dies on those mid-handoff) and a plan
  status vocab missing `in-session`/`active` (breaks `dotmd use`/`baton`).

### Fixed

- **SessionStart hook announces queued handoffs again.** The 0.50.0 "primer
  only" scrub also suppressed pending prompts, which broke the last link of
  the handoff loop: batons saved resume prompts that no next session was ever
  told about, so pickup only happened when an agent spontaneously ran
  `briefing`. `dotmd hud` now prints two *instruction* lines when they apply —
  `N pending prompts — start by running dotmd use …` (names the oldest;
  output stays O(1) in queue size) and `in-session (yours): <plan>` when the
  journal attributes an in-session plan to this sid (the post-compaction
  resume case; the single-in-session fallback deliberately does NOT print, as
  that plan likely belongs to another live session). Passive state (error
  counts, journal chatter) stays suppressed as designed.
- **Guard false positives that poisoned legitimate commits.** `commit-prompt`
  now evaluates per shell segment and ignores prose strings: a prompt path in a
  sibling command (`dotmd check docs/prompts/x.md; git commit -- docs/plans/y.md`)
  or inside a quoted commit message no longer denies the commit. `cat-prompt`
  strips heredoc bodies, so the canonical `cat <<'EOF' | dotmd new prompt …`
  flow is no longer scolded when the draft mentions a prompt path.
- **~2s of dead latency on every guarded tool call.** The guard's stdin
  fallback timer was never unref'd, so the hook process lingered the full 2s
  after answering. Now exits as soon as the verdict is written (~40ms).
- **PreToolUse fast path in the plugin hook wrapper.** Payloads that can't
  possibly match a guard rule (no `.md`, or no `prompts/`/`status` token) get
  the no-opinion reply straight from `sh` (~5ms) without booting Node.
- **Frontmatter length caps taught upfront; over-cap warnings are
  self-resolving.** `dotmd new plan` now states the field contract at creation
  (current_state = 2-4 sentences / cap 1500; next_step = 1-2 sentences / cap
  800; detail in the body), and the cap warnings prescribe the one mechanical
  fix (`dotmd doctor --frontmatter-fix`) while explicitly forbidding the
  hand-trim / re-check spiral sessions kept falling into.
- **`updateFrontmatter` error names the remedy.** "has no frontmatter block"
  now appends the `dotmd bulk-tag …` retrofit command — sessions hitting it
  mid-closeout previously just retried other verbs.

## 0.50.2 — 2026-05-30

### Fixed

- **`/baton` no longer nudges agents to commit ignored resume prompts.** The
  generated handoff command now calls out `docs/prompts/` as local session
  state that is often gitignored, so agents save the prompt for the next
  `dotmd hud` pickup without trying to force it into git.

## 0.50.1 — 2026-05-29

### Fixed

- **`dotmd doctor` fix-prescriptions now say `--apply`.** Since 0.37.0, bare
  `dotmd doctor` previews by default and writes nothing. But the `dotmd check`
  summary footer (`src/render.mjs`) and the generated `.claude/commands` agent
  briefing (`src/claude-commands.mjs`) still told agents to run bare
  `dotmd doctor` to "auto-fix" — so following the prescription changed nothing
  and looped. Both now prescribe `dotmd doctor --apply` and note that bare
  `doctor` previews only. (Agent-UX meta-pattern sweep M1+M2 — a recurrence of
  the A1 "Run X where running X doesn't fix it" footgun.)
- **Runlist back-pointer warning honors the `>` one-way prefix.** A `runlist:`
  entry prefixed with `>` (e.g. `- "> child.md"`) now opts that child out of the
  `parent_plan:` back-pointer requirement, mirroring the per-ref escape hatch
  the bidirectional reciprocity check already honors. Lets a hub order a child
  it doesn't own without nagging the child to add a back-link. (Sweep M5.)

## 0.50.0 — 2026-05-29

### Changed

- **`dotmd hud` (SessionStart hook) emits only the command primer.** The hook no
  longer prints operational state (held / prompts / stuck / `errors: N`), the
  slash-command refresh notice, or the journal sections (previous-self / fleet /
  recent-rejections) — those nudged agents into phantom follow-up work (e.g.
  `errors: 1 (run dotmd check)`). It now purely teaches the verb set.
  `dotmd hud --json` still exposes the full structured shape, and the
  slash-command self-heal still runs silently.
- **Generated live index sections are status-only by default.** README/docs
  indexes no longer mirror volatile `current_state` text for live docs, which
  avoids recurring stale generated-block review noise. Set
  `index.snapshot: 'state'` to keep the previous `Status Snapshot` table for
  live sections; archived highlights still show historical snapshots.
- **Prompt shelving is now prompt holding.** `dotmd prompts hold <prompt>` is
  the canonical "saved but not next" verb. It writes `status: held` and moves
  the file under `docs/prompts/held/`; `dotmd prompts unhold <prompt>` moves it
  back to `docs/prompts/`. The old `shelve` / `unshelve` spellings remain as
  compatibility aliases and write the canonical `held` status.
- **Filed statuses now live under the document type folder.** A filed plan
  status moves into `docs/plans/<bucket>/` and filed prompts move into
  `docs/prompts/<bucket>/`, rather than using a root-level bucket. The default
  `paused` plan status now files to `docs/plans/held/`, matching the prompt
  hold primitive.

### Fixed

- **Top-level `dotmd use <prompt-slug>` now resolves prompt slugs reliably.**
  `dotmd use resume-foo` and `dotmd use resume-foo.md` now share the same
  basename / substring resolver as `dotmd prompts use`, then consume and
  archive the prompt atomically.
- **Prompt consumption now reports and respects the actual archived path.**
  `dotmd use` / `dotmd prompts use` no longer prints `Consumed:` with the
  stale pre-move path after archiving. Prompt consumption also refuses files
  physically under an `archived/` directory even when their frontmatter drifted
  back to `status: pending`, so archived prompts cannot leak their body again.
  Lifecycle commands now share the same archive-path predicate for archive,
  status, set, and bulk archive flows.

## 0.49.3 — 2026-05-29

### Fixed

- **`dotmd new` rejects auto-piped/heredoc bodies on templates that do not
  accept body input.** The fail-fast guard already caught explicit inline,
  `--body`, `@path`, and `-` body sources, but bare piped stdin was only probed
  for body-accepting templates. In projects with a custom `templates.plan` that
  drops `ctx.bodyInput`, `dotmd new plan foo <<EOF` could still scaffold the
  placeholder plan and lose the body. Piped stdin is now probed for every
  template so non-body templates reject it instead of silently discarding it.

## 0.49.2 — 2026-05-29

### Changed

- **`dotmd ship` stages `CHANGELOG.md`.** Release changelog edits are now
  included in the ship allowlist, matching README and CLAUDE release-doc
  handling.

### Fixed

- **`dotmd new` preserves inline bodies that start with frontmatter.** A quoted
  positional body beginning with `---` was being mistaken for a dash-prefixed
  flag and dropped before scaffold/frontmatter merge. Those bodies now flow
  through the same merge path as `@path` and stdin input, so fields like
  `current_state` and `next_step` land in frontmatter and the scoped body is
  preserved.

## 0.49.1 — 2026-05-28

### Changed

- **Journal and error logs rotate on dotmd version change.** The active
  `.dotmd/journal.jsonl` and global `dotmd-errors.log` now start fresh when
  the installed dotmd version changes, with the previous log preserved as `.1`
  for up to 30 days. Stale backups are pruned lazily on write. This keeps
  `hud`, repeat-failure hints, and post-upgrade analysis focused on
  current-version behavior instead of stale pre-upgrade failures.

## 0.49.0 — 2026-05-28

Agent-usability release from issues #14 and #15. Focus: make the command
surface easier for short-lived coding agents to discover, script, and recover
from.

### Added

- **`dotmd finish` aliases `dotmd release`.** Existing agent docs and closeout loops that say `finish` now route to the same implementation as `release` / `unpickup`.
- **`dotmd agent-context` and `dotmd context --json --compact`.** Both emit bounded JSON for agents instead of the larger full-context shape.
- **`dotmd self-check`.** Alias for `dotmd doctor --project`, intended for quick project/version skew diagnostics.
- **`dotmd prompts list` highlights the next prompt.** Pending prompts sort with the next item first and mark it as `[NEXT]`.

### Changed

- **Top-level help surfaces prompt and lifecycle commands.** Initial help now includes `prompts`; `help all` lists `pickup`, `release`, and `unpickup`.
- **Text `hud` shows compact actionable state.** When there is something to act on, `hud` prints one bounded state line for held plans, pending prompts, stuck leases, and validation errors.
- **Unknown flags fail non-zero on agent-facing commands.** Typos such as `dotmd plans --zzznotaflag` now fail instead of being silently ignored.
- **`check` / `doctor` output separates fixable and manual work.** The text output gives clearer remediation guidance for agent loops.
- **Glossary diagnostics warn on config drift.** A missing configured glossary section now points at likely recovery paths.

### Fixed

- **Dead same-host pid leases are reclaimable.** `release --stale`, `hud`, and pickup scrub now treat a lease held by another session with a dead same-host pid as stuck even if it is younger than the 4-hour age threshold. Same-session reattach still ignores the old command pid, so an agent does not immediately clear its own fresh lease.
- **Runlist body links can act as transient runlists.** `dotmd runlist <hub>` now understands markdown links in ordered body sections when no `runlist:` frontmatter exists.
- **`--takeover` keeps takeover history.** Explicit takeover bypasses the opportunistic dead-pid scrub so `takenOverFrom` is still recorded.

### Tests

1068 passing at release.

## 0.39.5 — 2026-05-26

Sprint 3 of agent-DX work from issue #10. Three findings — `dotmd doctor --frontmatter-fix` (#7), deterministic archive-collision paths (#6), and `dotmd archive --closeout-template` (#5). One behavior change: archive collisions now use a numeric suffix instead of a UTC timestamp; the rest is opt-in.

### Added

- **`dotmd doctor --frontmatter-fix`. (Issue #10 finding #7.)** `dotmd check` flags `current_state >500` / `next_step >300` warnings but offered no auto-fix — the only path was hand-editing every plan. This sub-mode truncates the offending field at the nearest sentence boundary under the target (300 / 200) and moves the overflow into a `## Current State` / `## Next Step` body section (placed above the first H2 if absent, appended otherwise). Plans only; uses a folded YAML block scalar (`key: >`) so the rewrite is safe regardless of colons / quotes / leading dashes in the value. Writes by default; honors `--dry-run`.
- **`dotmd archive --closeout-template`. (Issue #10 finding #5.)** CLAUDE.md says the closeout workflow is "write a `## Closeout` section, then archive" — but the CLI offered no scaffold, just a post-hoc warning. The new opt-in flag injects a small bullet skeleton (Outcomes / Key commits / Deferrals) into the plan body before the archive move. Idempotent: if `## Closeout` is already present, the flag is a no-op. Placed just before `## Version History` if present (so the closeout reads as content, not appendix), else at end of body. Honors `--dry-run`.

### Changed

- **Archive-collision paths are now deterministic. (Issue #10 finding #6.)** Re-archiving a file with the same basename used to produce `foo-20260526T224855Z.md` — non-deterministic, hard to cross-reference. Now: `foo.md`, `foo-2.md`, `foo-3.md`, … — readable, sortable, predictable. Especially helpful for `dotmd prompts use` where agents commonly reuse slugs like `resume-<plan>`. Affects both `dotmd archive` (plans) and `dotmd prompts use` (prompts), since both flow through `uniqueArchiveTarget` in `src/lifecycle.mjs`.

### Tests

10 new + 1 rewritten (5 frontmatter-fix in `test/doctor.test.mjs`, 5 closeout-template in `test/lifecycle.test.mjs`, the archive-collision test rewritten for the new shape and extended with a third collision). 935 → 945 passing.

## 0.39.4 — 2026-05-26

Sprint 2 of agent-DX work from issue #10. Three pure-additive findings — `dotmd help statuses` aggregator (#10), `prompts list --verbose` target ref (#8), and pickup error affordance + archive dry-run completeness (#1 + #11). No behavior change for callers who don't opt in.

### Added

- **`dotmd help statuses` — single-source-of-truth status reference. (Issue #10 finding #10.)** Original report: "to piece together the full plan-status vocab I had to read `dotmd new --help`, `dotmd plans --help`, and the body of `dotmd plans list --help`." Now one help topic prints the full vocabulary for every doc type (plan / doc / prompt), each status's unstuck-action one-liner, and the canonical transition commands. Cross-referenced from `status --help` and `plans --help`; surfaced under Setup in `dotmd --help`. Pure docs surface — no behavior change.
- **`dotmd prompts list --verbose` appends the target plan ref. (Issue #10 finding #8.)** Reported friction: `prompts list` showed slugs and statuses but not where each prompt pointed. Agents had to either `cat` the file or run `prompts use <slug>` (destructive — archives) just to see the target. Verbose mode now renders `→ docs/plans/<target>.md` per row. Target resolution order: (1) frontmatter `related_plans[0]`, (2) frontmatter `parent_plan`, (3) first body markdown link to a `.md` file (resolved relative to the prompt's location). All three sources are already in the index (`refFields`, `bodyLinks`) — no extra disk reads. Falls through to `(no target plan)` when none match.
- **`dotmd pickup` rejection includes the recovery command. (Issue #10 finding #1.)** Picking up a plan in `partial` / `paused` / `awaiting` / `blocked` / `queued-after` used to die with just `"Cannot pick up a plan with status 'X'. Must be active or planned."` — no path forward except editing YAML by hand. Now appends `Recover with: dotmd status <file> active && dotmd pickup <file>`, reusing the exact repo-relative path the agent passed in. Deferred the `--from <status>` flag pending real-world demand — the hint is the cheaper fix.

### Fixed

- **`archive --dry-run` previews lease release + onArchive hook fire. (Issue #10 finding #11.)** Previously the dry-run block listed frontmatter update, file move, index regen, and ref-update count — but silently omitted two side effects that the real run performs: releasing the in-session lease (if held) and firing the `onArchive` hook (if configured). Both now appear as `[dry-run] Would release in-session lease: <path>` and `[dry-run] Would fire hook: onArchive` when applicable.
- **`prompts {next,use} --dry-run` previews the body. (Issue #10 finding #11.)** The previous dry-run announced the intent (`Would emit body and archive: …`) but never showed *what* body would be emitted, defeating the point of preview. Body now renders to stderr inside a fenced preview block with byte / line counts. Stdout stays empty in dry-run mode so existing piping contracts (`$(dotmd prompts use foo)` etc.) aren't surprised by dry-run output.

### Tests

7 new across `test/integration.test.mjs` (2 — help statuses, unknown-topic error), `test/prompts.test.mjs` (4 — verbose target from related_plans, verbose target from body link, verbose orphan marker, dry-run body preview), `test/lifecycle.test.mjs` (2 — pickup recovery hint, archive dry-run hook preview). 927 → 935 passing.

## 0.39.3 — 2026-05-26

Sprint 1 of agent-DX work from issue #10. Three additive findings — `--no-index` (#3), `--show-files` (#9), and the `blocked_by` / prompt-body docs (#2 + #4). No behavior change for callers who don't opt in.

### Added

- **`--no-index` flag on every lifecycle verb. (Issue #10 finding #3.)** Concurrent-session repos hit a path-limited-commit problem: `dotmd archive` / `dotmd status` / `dotmd pickup` / `dotmd release` / `dotmd prompts use` / `dotmd prompts archive` / `dotmd bulk archive` all regenerate `docs/plans/README.md` in place. When other agents have uncommitted edits to the index, `git add <plan> <index>` pulls in their lines too. Reframed from the original "incremental regen" proposal: tracing the scenario showed that whether you patch incrementally or regen fully, the working tree still contains every agent's filesystem state — patching alone doesn't fix co-mingling. The actual fix is letting the caller skip the regen and refresh later (commit hook or separate `dotmd index`). With `--no-index`, each affected verb emits a one-line stderr notice (`(index not regenerated — run \`dotmd index\` to refresh)`) and leaves `README.md` byte-identical. Bonus: `runBulkArchive` now always defers index regen internally and runs ONE regen at the end (going from N regens to 1 on a bulk of N plans); `--no-index` skips even that final one.
- **`--show-files` flag on lifecycle/mutation verbs (archive, status, pickup, release, bulk archive, prompts use/archive, new). (Issue #10 finding #9.)** Agents doing path-limited commits had to guess which files each verb modified. Now appends a trailing `files: a b c …` line to stderr — repo-relative, deduped, sorted, space-separated, parseable. Default off so existing output stays stable. The footer respects `--no-index`: if the index regen was skipped, the index path is NOT in the footer.
- **`blocked_by:` accepted as an alias for `blockers:`. (Issue #10 finding #2.)** Agents reaching for the JIRA/Linear-style name now get the same indexed field; both names populate `doc.blockers` via `mergeUniqueStrings` (de-duped if both set). `dotmd unblocks --help` documents the frontmatter shape and names both aliases. Validation now checks the YAML-list shape for either.

### Docs

- **CLAUDE.md prompt section calls out all four body-input modes. (Issue #10 finding #4.)** The previous example only showed heredoc, leading the issue's reporting agent to conclude `dotmd new prompt` body input was "awkward" — when really `-` / `@path` / `--message` / inline all work for every body-accepting type. The expanded example demos all four with a note that heredoc is brittle for content with backticks.

### Internal

- `runArchive` now returns `{ touched }` so `runBulkArchive` can collect and emit a single `--show-files` footer at the end (matches the deferred-index-regen pattern).
- `updateRefsAfterMove` returns `{ count, paths }` instead of a bare count — needed so the `--show-files` footer can name the ref-updated files, not just count them.

### Tests

11 new across `test/lifecycle.test.mjs` (4 for --no-index, 5 for --show-files) and `test/index.test.mjs` (2 for blocked_by alias). 916 → 927 passing.

## 0.39.2 — 2026-05-26

### Fixed

- **`dotmd new <type>` for config overrides of built-in types: smart-inherit + honest error message.** A project that overrides `templates.plan` (or `templates.doc` / `templates.prompt`) in `dotmd.config.mjs` previously hit a contradictory error when piping body via `-` / `@path` / `--message`: `\`plan\` template does not accept body input … Templates that accept body input: doc, plan, prompt.` The hint computed from `BUILTIN_TEMPLATES` listed `plan` as accepting body even though the override was the one being rejected — agents had no way to self-fix without spelunking the config. Two changes: (a) `resolveTemplate` now shallow-merges the built-in under the override so missing fields (`description`, `dir`, `targetRoot`, `defaultStatus`, `frontmatter`, `body`, `acceptsBody`, `requiresBody`) inherit cleanly. Pure-metadata overrides (e.g., a project-branded `description` only) just work. (b) When an override supplies its own `body` fn without declaring `acceptsBody`/`requiresBody`, dotmd detects whether the fn references `bodyInput` — if so, body-acceptance is inherited from the built-in (body-aware overrides "just work"); if not, the inherited acceptance is stripped so the fail-fast guard still fires on silent body-discard. The error message itself is rewritten to compute the "accepting" list from the resolved template set (no more self-contradiction) and, when the offending name is a built-in override, calls that out by name with a concrete two-step fix — `acceptsBody: true` + `\${ctx?.bodyInput?.trim() ?? ''}` interpolation — and names the `dotmd.config.mjs` path the agent has to edit. 3 new tests; 916 passing.

## 0.38.0 — 2026-05-26

Agent workflow improvements: lease warnings, a shelved prompt status, and an opt-in command journal. All changes are additive.

### Added

- **`dotmd check` warns when an `in-session` plan has no live lease.** Missing and stale leases now produce distinct warnings with commands to release or re-queue the plan.
- **`shelved` prompt status: pending lifecycle gets a "saved but not next" bucket.** Shelved prompts are hidden from the pending dashboard and next-prompt selection. `dotmd prompts shelve <file-or-slug>` and `unshelve` change the status without moving files.
- **`dotmd journal` + opt-in `.dotmd/journal.jsonl`. (F17a — P2 agent observability.)** dotmd's primary user is Claude (per memory), but there was no usage signal: failed invocations (wrong arity, typoed argv), retries, cross-session activity. Every dotmd UX decision was informed by guesswork or one-shot audit snapshots. F17a is the foundation: every CLI invocation now appends one JSONL line — `{ts, sid, pid, argv, exit, ms, v, err?}` — to `.dotmd/journal.jsonl` when enabled via `DOTMD_JOURNAL=1` (env) or `journal: true` (config). Default-off keeps the surface clean for non-agent users. New `dotmd journal` reader supports `--tail N` (default 20), `--errors`, `--session <id>`, `--since <iso>`, `--by-command` (group + median ms + error rate), `--json` (raw array dump). Atomic concurrent writes via `appendFileSync` with `O_APPEND` (entries are well under `PIPE_BUF`). Lazy rotation to `.dotmd/journal.jsonl.1` at >5MB or oldest entry >30 days. F17b (hud reads journal) and F17c (`die()` self-correcting hints) are downstream — held for ~1 week of real journal data to shape the render.

### Tests

19 new regression tests: 4 in `test/validate.test.mjs` (F11 lease scenarios — no-lease, fresh, stale, non-in-session regression), 6 in `test/prompts.test.mjs` (F14 — list inclusion, `next` skip, empty-queue, shelve/unshelve, hud suppression), 9 in `test/journal.test.mjs` (F17a — opt-in default, env enable, config enable, concurrent atomicity, rotation, reader `--tail`/`--errors`/disabled-state). Total: 886 → 905.

## 0.37.0 — 2026-05-26

Safety and output improvements: doctor reports by default and repeated auto-fixable warnings are grouped into bulk-fix hints.

### Changed

- **`dotmd doctor` previews by default; `--apply` (alias `--yes`) writes. (F4 — P2 safety.)** The auto-fix pass (refs, lint, dates, index regen, Claude command refresh) used to mutate on first invocation — the audit found this surface was too low for a multi-step batch operation on a 1k+ doc repo (three files were rewritten before the auditor noticed and reverted). Now: bare `dotmd doctor` runs the same pipeline as a dry-run preview and prints a banner naming the flag — `dotmd doctor [preview — run with --apply to write]`. When mutation is desired, `--apply` (or `--yes`) flips back to write mode and the banner reads `[applying changes]`. If both `--apply` and `--dry-run` are passed, `--dry-run` wins (explicit safety prevails over explicit intent). Sub-modes — `--statuses`, `--migrate-template`, `--migrate-prompts` — keep their existing "write unless `--dry-run`" contracts because they're explicit one-shots the user opted into. **This is a behavior break for any scripted callers of plain `dotmd doctor`** — add `--apply` to scripts to preserve the old behavior. Mirrors `dotmd archive`'s safe pattern.

### Added

- **`dotmd check` collapses high-frequency auto-fixable warnings into one-line bulk-fix hints.** Categories with three or more findings name the applicable bulk repair command; smaller groups retain individual paths. Categories shipped:
  - `updated-behind-git` → `dotmd touch --git`
  - singular `module:` deprecation (F18) → `dotmd lint --fix`
  - singular `surface:` deprecation (F18) → `dotmd lint --fix`
  Structural warnings (missing title, broken body links, ref reciprocity, etc.) always pass through per-doc — location matters for those. `dotmd check --no-collapse` opts every warning back to per-doc rendering. `dotmd check --json` is unchanged regardless of collapse — JSON consumers see the full per-doc warning list and the collapse is purely a text-render concern. `dotmd doctor`'s step-6 remaining-issues view inherits the collapse for free.

### Tests

Added 15 regression tests across `test/check-collapse.test.mjs` (5 unit + 6 CLI) and `test/doctor.test.mjs` (4 F4 cases). Total: 871 → 886.

## 0.36.3 — 2026-05-26

Singular `module:` and `surface:` fields are deprecated in favor of `modules:` and `surfaces:` arrays. Readers continue to merge both forms for compatibility.

### Deprecated

- **Singular `module:` / `surface:` frontmatter keys.** Every singular use now emits a `dotmd check` warning with the exact migration target inlined: `\`module:\` (singular) is deprecated — use \`modules: ["foo"]\`. Run \`dotmd lint --fix\` to migrate.` When both singular and plural are set, the target shows the merged deduped list. Suppressed for archived/terminal docs (same noise-control rule as F2). The reader still merges singular into plural transparently — existing corpora keep working. Removing the reader-side merge is reserved for a future major bump.

### Changed

- **`dotmd lint --fix` now migrates ALL singular `module:` / `surface:` use, not just comma-containing values.** The 0.34.0 lint pass only rewrote `surface: a, b` (multi-value strings); single-value singular keys stayed. F18 generalizes the migration: any singular use becomes a plural array, merging with any existing plural list and deduping. Internal fix type renamed `split-to-array` → `singular-to-plural` and now covers both `module`/`modules` and `surface`/`surfaces`.
- **F3-era divergence-only warning is subsumed.** The previous "Both `module` and `modules` set with different values" warning was a noise-control compromise that only fired on divergence. F18 replaces it with a universal singular-use warning, so the message is consistent regardless of whether plural is also set.
- **`modules`-required error no longer advertises the singular form.** The "Accepts singular `module:` or plural `modules:` list" hint in the `dotmd check` error message is gone — error messages shouldn't document a deprecated path.

### Tests

8 new regression tests across `test/validate.test.mjs` (5) and `test/lint.test.mjs` (3); 4 F3-era tests updated to assert the new universal-warning behavior. Total: 863 → 871.

## 0.36.2 — 2026-05-26

Output and diagnostic improvements with no schema changes or breaking behavior.

### Added

- **`dotmd query` and `dotmd plans` show "N of M (use --all)" when truncated.** Previously the text renderer dropped the `_totalBeforeLimit` value that the JSON output already exposed, so a query returning 20 of 125 docs printed `results: 20` with no hint that more existed. Now: `results: 20 of 125 (use --all to see all)`. The same fix lifts the existing "N more plans" footer out of `dotmd plans`' triage-only branch — it now renders for `--sort status` and `--group module/surface/owner` views too. (Audit findings F7, F9.)
- **Config-load warning when a rich-status definition has contradictory flags.** A status configured with both `skipStale: true` and `staleDays: 60` silently dropped the number — the boolean won. Same for `skipWarnings: true` paired with `requiresModule: true` (the module requirement could never fire). `normalizeRichStatuses` now emits a `warn()` at load time naming the type, status, and conflicting fields. Catches dead config that would otherwise stay invisible. (Audit finding F8.)
- **`config.context.staleTailLimit` (default 8).** Caps stale slug lists in `dotmd context` and `dotmd hud`, then points to `dotmd stale` for the full list.

### Fixed

- **`dotmd glossary` differentiates "section not found" from "section found but no entries."** The diagnostic explains whether to add the heading or supply a recognizable glossary table. `dotmd glossary --list` uses the same distinction.

### Tests

Added 16 regression tests across `test/glossary.test.mjs` (4), `test/query.test.mjs` (6), `test/render.test.mjs` (4), `test/config.test.mjs` (3) — totals went 847 → 863.

## 0.36.1 — 2026-05-26

Two small polish items from the agent-UX audit's A2/A3 deferred list.

### Added

- **`Did you mean: …?` on `dotmd status <file> <unknown-status>`.** Same `suggestCandidates` helper that powers ref-resolution and module-name hints, now wired into the status validator. A typo like `dotmd status foo.md planed` (one letter off `planned`) now ends with `Did you mean: planned?` instead of leaving the agent to scan the full `Valid: …` list. Falls back silently when nothing in the per-type/per-root status set is close (no `Did you mean: (none)`). Closes the A3 follow-up listed in `docs/agent-ux-audit.md` Deferred.

### Fixed

- **`dotmd new plan <name> "<full-body>"` no longer leaves a duplicate empty scaffold below the inserted body.** When the inline/`@path`/`-`/`--message` body input already authors `## Section` headings (i.e. the agent wrote a complete plan body start-to-finish), the plan template now short-circuits the scaffold ladder and emits only the title + the user's body. Previously, the body got slotted into `## Problem` while the scaffold's later `## Goals`, `## Non-Goals`, `## Phases`, etc. still rendered empty below, leaving a confusing duplicated outline. Single-section bodies (no `## ` heading) still land under `## Problem` as before — the contract widens, doesn't change. Closes the A2 polish item from `docs/agent-ux-audit.md` Deferred (discovered while drafting the A4 plan itself).

## 0.36.0 — 2026-05-26

Two read-only commands for organizing and inspecting document collections, without a schema change or migration.

### Added

- **`dotmd modules` — module dashboard.** One row per module discovered in plan frontmatter, with dynamic status columns (only statuses with ≥1 plan render — auto-handles default and custom vocabularies). Sort modes: `total` (default), `stale`, `age`, `nextstep`, and `cleanup` — the last is a triage rank `(stale × avgAge) / max(total, 1)` for "which module is rotting hardest right now?" Defaults to `--type plan`; `--type doc` works but column set may look different. `--limit 20` (default) / `--all`. `--json` includes `_totalUnique` so callers can detect multi-module double-counting (a plan with `modules: [a, b]` counts in both rows — intentional). `(none)` is a literal row for unmoduled plans. Falls back to a stacked render when the table doesn't fit the terminal width.
- **`dotmd module <name>` — per-module deep view.** Plans grouped by status, ordered by `config.statusOrder`, stale flag inline. `--sort status` (default) / `updated` / `age`. Unknown module name exits with `Module 'foo' not found. Did you mean: …?` (substring-first, Levenshtein ≤3 fallback). `--json` for tooling.
- **`dotmd stale --group module`** documented (existing `query --group` mechanism, now called out in `dotmd stale --help` as the canonical triage view).

The dashboard composes existing primitives (`modules: []`, `isStale`, `daysSinceUpdate`, `hasNextStep`, `statusOrder`, `lifecycle.skipStaleFor`, `lifecycle.terminalStatuses`) — no new config knobs. Workflow: `dotmd modules --sort cleanup` → walk the top row → `dotmd module <name>` → triage/archive → next.

## 0.35.0 — 2026-05-26

One agent-UX fix from the audit doc (`docs/agent-ux-audit.md` § A4). Additive — no breaking change, no config migration.

### Added

- **Per-ref `>` prefix marks a single ref as one-way.** `referenceFields.bidirectional` is per-field, all-or-nothing — so a `related_docs: docs/audit-doc.md` pointing at a parent audit always tripped the `does not reference back` warning, and the only escape hatch (moving the whole field to `unidirectional`) gave up legitimate sibling-cross-ref reciprocity checks. The opt-out now lives on the ref itself: prefix the value with `>` in frontmatter and `dotmd check` skips reciprocity for that one entry while keeping the field bidirectional everywhere else. The prefix is stripped before path resolution, so refs still resolve. Works on any ref field (bidirectional or unidirectional). Example:
  ```yaml
  related_docs:
    - docs/sibling-design.md            # bidirectional (default for the field)
    - "> docs/audit-example-project.md" # one-way upstream — no back-ref expected
  ```
  Retired 7 false-positive warnings in this repo's own corpus (leaf plans/docs referencing parent audit docs and archived siblings). (Audit finding A4.)

## 0.34.0 — 2026-05-25

Three agent-UX fixes bundled from the audit doc (`docs/agent-ux-audit.md` § A1–A3). Each one shaves a tool round-trip off a routine flow — the cost-of-friction multiplier on an agent is much higher than on a human at a terminal, so defaults and error messages designed for tool-using consumers matter disproportionately. One breaking change in `dotmd index`'s default (call-out below).

### Changed (breaking)

- **`dotmd index` writes by default.** Previously, `dotmd index` (no flag) printed the regenerated block to stdout and required `--write` to actually update the configured index file — so `dotmd check`'s `Generated index block is stale. Run \`dotmd index\`` error pointed at a command that didn't fix the error. Now the default writes (the call site that always wanted the write), and the new `--print` flag preserves the old stdout-only behavior for debugging or scripting. The stale-index error message is now self-consistent. **Migration:** any script that was parsing `dotmd index`'s stdout should switch to `dotmd index --print`. `--write` is no longer documented but is accepted as a silent no-op so existing scripts that pass it explicitly keep working. (Audit finding A1.)

### Added

- **`dotmd new plan <name> "<body>"` accepts a body argument.** Mirrors the `doc` and `prompt` shape — the inline/`--message`/`-`/`@path` body input now lands under the plan's `## Problem` section instead of being rejected with an error pointing at "set `acceptsBody: true` on your custom plan template" (which didn't apply, because the built-in plan template was the one rejecting body input). All built-in templates (`doc`, `plan`, `prompt`) now consume body input; custom templates that opt out still get the fail-fast error. (Audit finding A2.)

- **`Did you mean: ...?` suggestions on unresolved refs, glossary misses, and unknown `--module` values.** Three sites that previously left the agent guessing now name plausible candidates from the index:
  - `dotmd check` ref-resolution errors (`related_plans entry \`foo.md\` does not resolve to an existing file.`) now append up to three close candidates, filtered by inferred ref-field type — a `related_plans` typo suggests plans, `related_docs` suggests docs.
  - `dotmd glossary <term>` no-match output (`No glossary match for "Widgit".`) now appends close glossary-term candidates.
  - `dotmd query --module <name>` (and the `plans` / `prompts` presets) now appends a `No module \`<name>\` in index. Did you mean: ...?` line when the value doesn't exist anywhere in the index. Combination misses where the module exists are not flagged.
  Ranking is substring-first, Levenshtein distance ≤3 second, top 3, deduped. No close match → no suggestion line (no `Did you mean: (none)`). Helper lives at `src/util.mjs:suggestCandidates`. (Audit finding A3.)

## 0.33.0 — 2026-05-25

Two paired additions that close the agent-side session-handoff loop. `/baton` is the canonical wrap-up verb (status-update the in-flight plan, save a lean handoff prompt, release the lease) — replacing the prose-only "Resume prompts" section in CLAUDE.md that agents followed inconsistently. `.claude/commands/*.md` self-heal on dotmd upgrade so any future tweak to baton's wording (or to `plans.md` / `docs.md`) propagates to every project on the next session, not on whenever the user remembers to run `dotmd doctor`.

### Added

- **`/baton` slash command — one verb wraps the session-handoff flow.** Scaffolded into `.claude/commands/baton.md` alongside the existing `plans.md` and `docs.md` templates. Body is ~13 lines: (1) update the in-flight plan's `current_state` / `next_step` and transition status with `dotmd status` or `dotmd archive`; (2) save ONE lean handoff prompt via `dotmd new prompt resume-<plan-slug>` (~10-20 lines per the prompt-leanness convention); (3) `dotmd release` the lease. Leans on Claude's judgment for the prompt's shape rather than prescribing a 50-line template. Adds zero CLI surface — composes existing verbs (`plans`, `status`, `archive`, `new`, `release`, `hud`) all already in `KNOWN_COMMANDS`, so the regression test that asserts every `dotmd <verb>` reference in generated templates resolves continues to cover the new file automatically. (See `docs/plans/baton-slash-command.md`.)

- **`.claude/commands/*.md` self-heal on `dotmd` upgrade.** Before this, `scaffoldClaudeCommands` already wrote banner-versioned files (`<!-- dotmd-generated: X -->`) and refused to touch files without a banner (user-managed) — but the only refresh triggers were `dotmd init` (one-time) and `dotmd doctor` (manual). After a `dotmd-cli` upgrade, every project's slash-command bodies stayed frozen at the installed version's wording until the user remembered to run `doctor`. Now `runHud` — already wired as a SessionStart hook — calls `refreshStaleSlashCommands` after building the HUD, silently regens any file whose banner is older than the current `pkg.version`, and surfaces a single dim line: `↻ slash commands refreshed (vX → vY): foo.md, bar.md`. Wrapped in try/catch so a broken scaffolder can never kill the hook (would block every session). Skipped in `--json` mode to keep the structured shape stable for programmatic callers. Files without the banner remain user-managed and are still ignored — the existing `skipped` rule is the documented escape hatch. The `.claude/settings.json` hook line itself never changes shape; the static `"command": "dotmd hud"` keeps working across all future dotmd versions because the binary upgrade carries the new behavior. (See `docs/plans/slash-commands-self-heal.md`.)

## 0.32.1 — 2026-05-24

Three correctness fixes for repositories with multiple document roots and customized configurations. No API changes.

### Fixed

- **`dotmd graph` and lifecycle ref-rewrite resolve repo-relative refs correctly.** Graph, archive and rename now use the shared `resolveRefPath` resolver before falling back to document-relative resolution, avoiding doubled roots and missed reference rewrites.

- **`Unknown surface`, `body link does not resolve`, and ref-field "does not resolve" validators honor `skipWarningsFor` and `terminalStatuses`.** Quiet statuses suppress the relevant warnings; terminal records may retain references to documents that no longer exist.

- **Conflicting singular/plural metadata warns only when values diverge.** A singular `module` or `surface` already present in its plural array is consistent and does not warn. Compatibility merging is unchanged.

## 0.32.0 — 2026-05-24

Closes the four remaining gmax-audit enhancements (B, D, E, A) — design choices that the 0.31.4 bug-fix sweep deliberately deferred. Headlined by the new `dotmd bulk-tag` command, which closes the brownfield onboarding gap that 0.31.4's "Untagged" surfacing exposed but didn't solve.

### Added

- **`dotmd bulk-tag` — tag pre-existing untagged markdown in one shot.** `dotmd init` on a brownfield repo already counted pre-existing `.md` files (`scanExistingDocs` in `src/init.mjs`) but did nothing with them — the user had to hand-write `type:` + `status:` frontmatter on every file before they showed up in `dotmd list`, `query`, or `briefing`. The audit called this out as the bounce-risk: "init counts them, then leaves the user to do N edit-saves by hand." The new `dotmd bulk-tag` command scans the docs tree, picks up files missing `type:` or `status:` (or with no frontmatter block at all), infers the type from the file's subdir (`docs/plans/foo.md` → `type: plan`, `docs/prompts/bar.md` → `type: prompt`, anything else → `type: doc`), and writes the minimal frontmatter. Already-tagged files and archived files are skipped. Existing frontmatter fields are preserved verbatim — bulk-tag only fills in what's missing. Defaults lean conservative (`draft`/`planned`/`pending`) so the active list doesn't get polluted without consent; override per-run with `--type` / `--status`. Standard `--dry-run` and `--json` support. Sibling helper `writeFrontmatter()` in `src/lifecycle.mjs` handles the "no `---` block exists yet" branch that `updateFrontmatter()` throws on. (gmax audit enhancement A.)

- **`dotmd init` hints at `dotmd bulk-tag` when untagged files are detected.** Closes the loop: `scanExistingDocs` now tracks an aggregate `untaggedCount` (files with no frontmatter + files whose block is missing `type:` or `status:`). When > 0, init emits a single yellow `hint` line pointing at `dotmd bulk-tag --dry-run`. Init's job stays discovery — the per-file detail lives in bulk-tag's own output. Quiet on clean repos so re-running init doesn't nag. (gmax audit enhancement A — init wiring.)

- **`dotmd init` prints a paste-ready SessionStart hook snippet when unwired.** Init already called `dotmd hud` "the ideal SessionStart hook" but stopped short of helping the user wire it. Now, when `.claude/` exists and detection finds no `dotmd hud` SessionStart hook in either the project's `settings.json` / `settings.local.json` or the user-global `~/.claude/settings.json`, init prints a paste-ready JSON snippet plus a merge note so existing settings files don't get blown away. When the hook is already wired, prints a quiet `exists` line naming the settings file that wired it. Detection-only — no file mutation. The `~/.claude/settings.json` fallback exists because Claude Code merges user-global hooks into every project: if `dotmd hud` is wired globally, every project picks it up and a per-project snippet becomes noise. (gmax audit enhancement E.)

- **Body-scraped `current_state` values render with an `(auto)` prefix.** For non-terminal docs without explicit `current_state:` in frontmatter, the index layer scrapes a status snapshot from the body (via `extractStatusSnapshot`). That scrape happened silently — readers couldn't tell whether `Active: Phase 2 underway` was canonical frontmatter or a best-effort string lifted from a body bullet, and therefore couldn't tell that adding `current_state:` to frontmatter would override it. Index now tracks origin (`currentStateOrigin: 'frontmatter' | 'body' | null`) and render layers (`formatSnapshot`, verbose list, `dotmd query`) prefix `(auto) ` when origin is `body`. The data field stays unprefixed so JSON consumers see the raw value plus the new `currentStateOrigin` field. (gmax audit enhancement D.)

- **`dotmd init` shows a copy-pasteable command alongside the `!docs/` gitignore hint.** The existing 0.31.4 notice told the user to add `!docs/` to `.gitignore` but made them edit the file by hand. Adds one extra line — `echo '!docs/' >> .gitignore` — so the fix is a paste away. Pure additive; the prescriptive hint and warning text stay put. (gmax audit enhancement B.)

## 0.31.4 — 2026-05-24

Six fixes from the gmax-repo audit — a different shape than the dotmd self-audit because gmax is a brownfield repo with pre-existing markdown that `dotmd init` had to ingest. Findings ordered by severity, not commit order.

### Fixed

- **`dotmd list` surfaces untagged docs.** Every status section filtered by `d.status === ...`, so docs without a `status:` in frontmatter (or no frontmatter at all) were silently dropped. On a freshly-init'd repo with N pre-existing markdown files, `dotmd list` printed just "Index" — looked like the tool didn't see them. Both `_renderCompactList` and `_renderVerboseList` now append an "Untagged (N) — missing \`status:\` in frontmatter" section listing the paths so users can find and tag them. (gmax audit #1.)

- **`dotmd hud` surfaces validation errors.** Documented as "silent when clean" but stayed silent even when there were N validation errors. A SessionStart hook firing hud therefore left the agent with no signal that `check` was failing. `buildHud` now runs `buildIndex(config)` and includes an `errors` count in its return shape; `runHud` renders a red `✗ N validation errors  (run: dotmd check)` line when > 0. Both text and `--json` output include the new field. (gmax audit #5.)

- **Terminal-status snapshots no longer claim stale "in progress" body text.** Body-scraped `currentState` was clobbering archive docs with claims like `Archived: FIXED (uncommitted)` or `Archived: In progress` — diagnostic snapshots from when the doc was live, now misleading on docs explicitly tagged terminal. For statuses in `lifecycle.terminalStatuses` (archived/reference/deprecated by default), the body-scrape AND the "No current_state set" fallback are both dropped at the index layer when frontmatter has no explicit `current_state:`. Explicit frontmatter still wins. Render layer aligned: terminal docs without currentState render as bare-status (`Reference`, not `Reference: No current_state set` or `Reference: <stale body claim>`). Verbose-list and `dotmd query` got null guards so they don't print `: null` for terminal docs. (gmax audit #3, #4, D.)

- **`dotmd new doc <name> "body"` accepts body and lands it in Overview.** Pre-fix the doc template rejected body input with advice to set `acceptsBody: true` on a custom template — but init scaffolds no custom doc template, so the fix advice was a dead-end. `doc` now declares `acceptsBody: true` and consumes `ctx.bodyInput` in its body fn, placing inline / `--message` / `@path` / stdin body under the `## Overview` heading. Plan stays rejecting (highly structured, no obvious slot). (gmax audit #7.)

- **`dotmd init` warns when `docs/` is gitignored.** Pre-fix, init silently scaffolded `docs/` into repos where `docs/` was already in `.gitignore`, so every doc dotmd managed was untracked. The user only found out via `git ls-files docs/`. Init now runs `git check-ignore -q docs/` after the .gitignore write-or-skip block and emits a yellow notice with the concrete remediation hint (`!docs/`) when the dir is ignored. Only runs inside git repos. (gmax audit #2.)

## 0.31.3 — 2026-05-23

Closes the self-dogfood audit started in 0.31.1. Four remaining findings shipped; all eleven audit findings are now resolved.

### Fixed

- **Fresh `dotmd init` scaffolds `.claude/commands/*` on first run.** The dispatcher resolved config BEFORE `runInit` ran, so on a brand-new repo (no `dotmd.config.mjs` yet) it passed `null` to `runInit`. `runInit`'s slash-command block was gated on `if (config)` and silently skipped — `.claude/commands/*` only appeared on a second `dotmd init`, after the starter config already existed. `runInit` is now async and re-resolves the config from disk after the file-write phase, so STARTER_CONFIG (just written this run) or any pre-existing config is picked up uniformly. The dispatcher's `config.configFound ? config : null` ternary is gone. Dry-run path also now correctly previews the `.claude/commands/*` lines that were silently missing before. (Audit finding #11.)

- **`pickup`'s `Related:` resolver finds same-dir sibling refs.** `readRelatedSummary` in `src/pickup-card.mjs` used `resolveDocPath`, which only tries repo-root and docsRoots-relative paths — never doc-relative. So a bare-basename ref like `sibling.md` written in `docs/plans/foo.md`'s `related_plans:` always rendered `(missing)`, even though `graph` and `validate` resolved the same ref fine via `resolveRefPath` (doc-relative first, then repo-relative). Two resolvers, two semantics, one silently wrong from inside a doc. Now matches graph/validate semantics: `resolveRefPath(refStr, docDir, repoRoot) ?? resolveDocPath(refStr, config)` so doc-relative wins, with docsRoots-relative kept as a final fallback for legacy refs. (Audit finding #9.)

- **`dotmd doctor` numbered steps are contiguous `1–6`.** Pre-fix, step 5's heading (Claude Code commands) was conditional on having `updated`/`created` results to print, so output went `1, 2, 3, 4, 6` whenever there was nothing to refresh — and looked like a numbering bug. Step 4 (Regenerate index) had the same shape of bug, conditional on `config.indexPath` (would silently produce `1, 2, 3, 5, 6` on configs without an index). Both headings now always print, with a status body line (`No index path configured (skip).` / `Nothing to refresh.`) so the body still says something useful when there's nothing to do. (Audit finding #10.)

- **`dotmd briefing` Errors count now hints at `dotmd check`.** `Errors: 1` with no detail forced the user to know to run `dotmd check` separately to see what or where. The line now renders `Errors: 1 (run \`dotmd check\` to see)` (dimmed) when the count is non-zero. The zero-error case stays terse — no point hinting at empty output. (Audit finding #8.)

## 0.31.2 — 2026-05-23

This release is the back half of the self-dogfood audit started in 0.31.1. Six discrete fixes; all surfaced by running every dotmd command against the dotmd repo and tracking down the first thing that went wrong.

### Fixed

- **Out-of-box `referenceFields` defaults.** Fresh `dotmd init` scaffolded a config with no `referenceFields`, so `graph`, `deps`, `unblocks`, and `pickup`'s `Related:` resolver were dead on arrival on every new repo even though the built-in `plan` and `doc` templates were already writing `related_plans:`, `related_docs:`, and `parent_plan:`. `DEFAULTS.referenceFields` in `src/config.mjs` now ships with `bidirectional: ['related_plans', 'related_docs']` and `unidirectional: ['parent_plan']`, so every config that omits `referenceFields` inherits the matching defaults (including all v0.31.1-and-earlier configs once they upgrade). `STARTER_CONFIG` writes the same block explicitly so users see the wiring in their own config file. (Audit finding #2.)

- **Freshly-created prompts pass `dotmd check` cleanly.** `dotmd new prompt` (and `dotmd prompts new`) produced a file that immediately failed `check` with one error and two warnings: missing `updated:`, missing `title`, missing `summary`. The canonical "save a prompt for the next session" flow consistently put new files into an error state. Two changes: the prompt template now writes `updated: ${d}` alongside `created:` (matching plan and doc templates), and the validator exempts `type: prompt` from the title and summary warnings because prompts are intentionally body-only one-shot artifacts — the slug names them, the body IS the payload. (Audit finding #3.)

- **`dotmd new` regenerates the index after writing.** A `dotmd new` of any type wrote the file and stopped, leaving `docs/docs.md`'s generated block stale and causing the next `dotmd check` to error on a failure the user couldn't have caused. `runNew` now regenerates the index block after the write (mirroring what `archive` and `status` already did on archive crossings). Wrapped in try/catch so an index failure can't undo a successful create. (Audit finding #4, primary.)

- **Every status, lifecycle, and rename mutation regenerates the index.** The drift surface was broader than `new`. Pre-fix, only archive-crossing transitions regen'd the index. A pure `active → planned` left the per-status sections out of date; `pickup` / `release` / `finish` didn't regen at all (so `## In-session` was always wrong); `rename` left the index links pointing at the old basename. Introduces a `regenIndex(config)` helper in `src/lifecycle.mjs`, called from every doc-set or status mutation. `new` and `rename` import the same helper. (Audit finding #4, broader.)

- **Generated `.claude/commands/plans.md` references real commands only.** The slash-command template had listed `dotmd next` since its initial introduction in March 2026. The command never existed in the dispatcher — agents reading the slash command doc hit `Unknown command: next. Did you mean dotmd new?`. Replaced with `dotmd actionable` (the existing preset filtering to `status: active,ready` AND `has-next-step` — exactly the original "ready plans, what to promote" intent). To prevent the next phantom-command bug, extracted `KNOWN_COMMANDS` from `bin/dotmd.mjs` into `src/commands.mjs` and added a regression test that parses every backtick `dotmd <verb>` from both generated templates and asserts each verb resolves. (Audit finding #6.)

- **`dotmd init` respects `--dry-run` and reports every slash-command outcome.** Two bugs hiding each other. `runInit` took no `dryRun` param and ignored the global `--dry-run` flag entirely — `dotmd init -n` actually wrote the config, docs/, gitignore line, and `.claude/commands/*`. `scaffoldClaudeCommands` had the same gap. Both now accept `{ dryRun }`, every write is gated, every output line is prefixed `[dry-run]` when previewing. Separately, the init report loop only handled the `created` and `current` slash-command outcomes — `updated` (regen from older banner) was silently dropped even though the regen really happened, and `skipped` (user-managed file, no banner) was also unreported. Now all four outcomes print with unified verbs (`create` / `update` / `exists` / `skip`). (Audit finding #7.)

## 0.31.1 — 2026-05-23

### Fixed

- **`dotmd archive` (and `prompts use`, `prompts archive`, `rename`, `status` → archived/unarchived) no longer fails on uncommitted files.** All of these went through `gitMv`, which shelled out to `git mv` unconditionally. On a file that had never been `git add`-ed — the common case of scaffolding a doc and archiving it in the same session — `git mv` errors with `fatal: not under version control`, and the user has no recourse since the file is genuinely a doc, just not yet staged. `dotmd prompts use` was especially affected because the canonical "queue a prompt for the next session" workflow creates a prompt that is consumed before any commit happens.

  `gitMv` now checks `git ls-files --error-unmatch` first. Tracked sources still use `git mv` (preserving rename history). Untracked sources — and sources in directories that aren't git repos at all — fall back to `fs.renameSync`. Behavior is otherwise identical; return shape is unchanged. Tests in `test/git.test.mjs` cover the tracked path, the untracked path, and the no-repo path.

- **`dotmd stats`, `dotmd coverage`, `dotmd check`'s module-required validator, and `dotmd export` (markdown + html) now read the canonical `surfaces:` / `modules:` plural arrays.** The default plan template writes the plural list form, and `src/index.mjs` merges any singular `surface:` / `module:` value into the plural array so plural is the source of truth. But four readers still consulted only the singular field, so a plan with `surfaces: [cli]` and `modules: [init, doctor]` showed up as "missing surface" / "missing module" in coverage and stats, and was rejected by the module-required validator for active/ready/planned/blocked docs. `dotmd list --json` made the gap visible — `"surface": null` and `"surfaces": ["cli"]` side by side, with downstream readers consulting the null.

  After the fix, plural-only and singular-only and mixed forms all count identically. `dotmd graph --json` now emits both `module`/`surface` and `modules`/`surfaces` for forward compat. Regression tests cover plural-only docs in `test/stats.test.mjs` and `test/render.test.mjs`.

## 0.31.0 — 2026-05-23

### Removed (BREAKING)

- **`dotmd handoff` command removed.** It overlapped with `dotmd prompts` — both surfaces answered "leave a note for a future session" but with different storage (gitignored sidecar vs. tracked prompt file), different consumption semantics (atomic unlink vs. status transition), and parallel CLIs. Real-world usage stayed on prompts; handoff sat unused. Running `dotmd handoff` now errors with a pointer to `dotmd prompts new`.

- **`.dotmd/handoffs/` sidecar mechanism removed.** Pickup no longer reads or unlinks sidecars; the directory is now ignored. The `listQueuedHandoffs`, `hasHandoff`, `consumeHandoff`, `appendHandoff`, and `handoffPath` helpers (and `src/handoff.mjs` itself) are gone.

- **`/handoff` slash command no longer scaffolded.** `dotmd init` and `dotmd doctor` only install `plans.md` and `docs.md` under `.claude/commands/`. Existing `.claude/commands/handoff.md` files are left untouched (user-managed or stale-marker).

- **`dotmd hud` dropped the "N handoffs queued" line.** Output now has at most three lines (held leases / pending prompts / stale leases) instead of four. `--json` output no longer contains `queued`.

- **`dotmd pickup --json` dropped `handoffConsumed`.** Picking up a plan never reads a sidecar anymore, so the flag has no meaning.

### Migration

If you have queued sidecars under `.dotmd/handoffs/`, they will be silently ignored by 0.31.0. To convert one to a prompt before upgrading (or by hand after):

```bash
# Replace <name> and <body-path> with the sidecar's plan slug and file.
dotmd prompts new <name> @<.dotmd/handoffs/path/to/sidecar.md>
rm <.dotmd/handoffs/path/to/sidecar.md>
```

Or just delete `.dotmd/handoffs/` if the queued state is no longer needed.

## 0.30.0 — 2026-05-23

### Added

- **`dotmd init` now scaffolds and detects `docs/plans/` and `docs/prompts/`.** Previously `init` only created `docs/` and `docs/docs.md` — the canonical subdirs for the built-in `plan` and `prompt` templates were left for the user to discover via the first failing `dotmd new plan`. Now `init` creates them up-front, and the scan reports per-subdir counts split into dotmd-tracked (frontmatter-bearing) vs. plain-markdown files so files without frontmatter aren't invisible.

- **`dotmd init` warns about root-level `plans/` and `prompts/` siblings.** When `./plans/` or `./prompts/` exist at the repo root with `.md` content, `init` skips scaffolding the matching `docs/<sub>/` (avoiding a parallel-tree footgun) and prints a `notice` block with two concrete remediations: a `mv` command to move the files under `docs/`, or the `export const root = ['plans', 'prompts']` snippet for a flat layout. Empty root-level siblings are ignored.

## 0.29.2 — 2026-05-21

### Fixed

- **`dotmd new` no longer silently discards body input on non-body templates ([#9](https://github.com/reowens/dotmd/issues/9)).** The CLI accepted `-` (stdin), `@path`, `--message`, and inline body args for any template, but only the built-in `prompt` template's `body(t, ctx)` actually consumed `ctx.bodyInput`. `plan`, `doc`, and any user template that didn't reference `ctx.bodyInput` silently threw the input away. `dotmd new plan my-plan - <<EOF ... EOF` produced a plan with the canned template and no trace of the heredoc.

  Now: when body input is passed to a template that doesn't declare `acceptsBody: true` (or the existing `requiresBody: true`), `dotmd new` errors immediately, naming the input source (stdin / `--message` / `@path` / inline) and listing the built-in templates that accept body. The fast-fail surface makes the silent-discard footgun structurally impossible.

  Custom user templates that consume `ctx.bodyInput` should set `acceptsBody: true` to opt in. Built-in `prompt` now declares both `acceptsBody` and `requiresBody` for symmetry.

## 0.29.1 — 2026-05-21

### Added

- **`dotmd check` flags archive drift ([#8](https://github.com/reowens/dotmd/issues/8)).** A doc with an archive-flagged `status:` (default: `archived`) whose path is a direct child of a configured root — or a direct child of `<root>/plans/` or `<root>/prompts/` under a single-root config — now errors. Without this check, the file was invisible to default `dotmd plans` / `dotmd prompts` views (both filters exclude archive paths), so the user saw N files on disk but only M < N in the index with no signal about the gap.

  Error message names both the wrong location and the expected one, plus the exact `dotmd archive <path>` command to relocate. Nested non-archive subdirs (e.g. `docs/plans/audit/catalog-audit.md`) are exempt — that's an intentional clustering pattern the check shouldn't punish.

  The "live type-conventional dirs" set is built from each configured root plus the built-in template dirs (`plans`, `prompts`) joined to each root. Custom `templates.<type>.dir` values from your config extend the set, so user-added types are covered too.

### Migration

- Run `dotmd check` after upgrading. For each new drift error, run the `dotmd archive <path>` command in the error message — it relocates the file under `<root>/<archiveDir>/` atomically. If the destination already exists (a true duplicate), pick the version you want to keep and resolve by hand.

## 0.29.0 — 2026-05-21

### Changed (potentially breaking)

- **Type-scoped status validation is now strict.** When a doc declares a known `type:` (e.g., `prompt`, `plan`, `doc`), its `status:` must come from that type's `types.<type>.statuses` vocabulary. Previously the validator fell through to the global union of all types' statuses, which meant `type: prompt, status: active` silently passed because `active` was valid for plans. The whole point of type-scoped vocabularies was nullified by the lenient fallthrough.

  After upgrade, `dotmd check` will newly-error on type-status mismatches. Common causes:

  1. **Missing `archived` in `types.<doc|research>.statuses`.** If you use custom `types` config and `dotmd archive` on docs or research, `status: archived` may not be in the type's vocab. Fix: add `'archived': { context: 'counted', archive: true, terminal: true, quiet: true }` to each affected type.
  2. **Mis-typed documents.** A reference doc with `type: plan` and `status: current` was previously accepted (because `current` is valid for `type: doc`). Fix the `type` to match the document's actual nature.
  3. **Invented statuses.** Statuses that aren't in any vocabulary (e.g., `ready-to-archive`) previously slipped through if they coincidentally appeared in another type. Fix: migrate to a valid status with `dotmd migrate status <bad> <good> <file>`.

  Untyped docs (no `type:` field) and docs with an unknown type still use the global validStatuses, unchanged. Only docs whose type IS configured get strict scoping.

  Error message now names the type: `Unknown status 'active'; valid for type 'prompt': pending, claimed, archived` (was: `Unknown status 'active'; valid: <union of all types>`).

- **`dotmd hud` prompt filter is now config-driven.** Previously hud hardcoded `status === 'pending'` as the "actionable prompt" filter. It now derives the actionable set from `types.prompt.context.expanded` in your config, falling back to `['pending']` when no prompt type is configured. This means custom prompt vocabularies (e.g., adding `urgent: { context: 'expanded' }`) just work — those statuses surface in hud alongside `pending` without a code change.

  Default config behavior is unchanged: `types.prompt.context.expanded = ['pending']` in the defaults, so default-config consumers see the same hud output as before.

  Internal rename: `findPendingPrompts` → `findActionablePrompts`. Public `actionablePromptStatuses(config)` helper exported from `src/hud.mjs` for downstream tooling.

### Migration

- Run `dotmd check` after upgrading. Each new error names the type and lists the valid statuses for that type. Two common fixes:
  - **Per-file migration:** `dotmd migrate status <wrong> <right> <file>` rewrites just the named doc, leaving others alone.
  - **Whole-bucket rename** (if many files share the same mis-status): `dotmd migrate status <wrong> <right>` without file args.
- If your custom `types.doc.statuses` or `types.research.statuses` is missing `archived`, add it (see Common cause #1 above). The lenient validation previously hid this config gap.

## 0.28.0 — 2026-05-21

### Changed

- **Unknown statuses are now validation errors, not warnings.** `dotmd check` previously emitted a warning when a doc's `status:` wasn't in the configured vocabulary, which let typos and stale values drift through `--errors-only` filters and CI gates. They now surface as errors, fail `check`, and are picked up by `dotmd doctor` and `--errors-only`. Use `dotmd statuses add <name>` (or edit your config) if the status is legitimate; use `dotmd migrate status <old> <new>` to bulk-rename a typo.

### Fixed

- **Inline YAML flow arrays now parse.** Frontmatter values like `surfaces: []` or `tags: [a, b, c]` (the YAML flow-style shorthand) were previously read as the string `"[]"` / `"[a, b, c]"`, breaking taxonomy lookups and reference-field checks. They now parse to actual arrays, matching the block-form behaviour (`tags:\n  - a\n  - b`). No migration needed; affected docs start validating correctly on next run.

## 0.27.1 — 2026-05-20

### Fixed

- **`dotmd hud` missed pending prompts when `prompts/` was a root itself ([#6](https://github.com/reowens/dotmd/issues/6)).** `findPendingPrompts` joined every `config.docsRoots` entry with `'prompts'`, which produced nonexistent paths (e.g. `docs/prompts/prompts`) when a consumer's `dotmd.config.mjs` listed `docs/prompts` directly as a root. HUD now detects roots whose basename is already `prompts` and scans them in place, so `dotmd hud --json` surfaces `type: prompt, status: pending` files under either layout.

## 0.27.0 — 2026-05-13

### Added

- **`dotmd prompts <subcommand>` namespace.** `list` (default), `next` (claim + print the oldest pending prompt), `use <file>` (claim a specific prompt), `archive <file>`, `new <name> [body]`. Pairs with the prompt type added in 0.23.
- **HUD prompt awareness.** `dotmd hud` now reports pending prompts alongside held leases and queued handoffs, so saved prompts surface at session start without a separate query.

## 0.26.0 — 2026-05-13

### Added

- **YAML multiline scalar parser** (`|`, `>`, with chomping indicators) — frontmatter bodies can now hold multi-line values without inline-escaping.
- **`doc` template lint rules + auto Version History.** Doc-template heading drift is now caught by lint, and `dotmd new doc` seeds the Version History section automatically.

## 0.25.0 — 2026-05-13

### Changed

- **Enriched `doc` template.** New docs scaffold with a build-up shape (Overview → Version History → Related Documentation) plus richer frontmatter (modules, surfaces, domain, audience, related_plans, related_docs).
- **Dropped the unused `research` default type.** `research` never carried its weight as a distinct vocabulary — analyses, audits, and investigations fit better under `doc`. Existing docs with `type: research` keep working (rendered, exported, queryable), but the type isn't in the default config anymore. Add it back via `types.research` if you want it.

## 0.24.1 — 2026-05-13

### Added

- **Positional substring filter for `dotmd plans`.** `dotmd plans auth payments` filters to plans whose title or path contains both words — same matcher as `bulk archive` file args.

## 0.24.0 — 2026-05-13

### Added

- **Tighter `dotmd plans` / `dotmd prompts` defaults** — both now hide archived by default; pass `--include-archived` to see them.
- **Prompts migrator.** Bulk-promote inline session reminders to `type: prompt` docs.

## 0.23.0 — 2026-05-13

### Breaking changes

- **`dotmd new` is now type-first.** Signature changed from `dotmd new <name> --template <t>` to `dotmd new <type> <name> [body]`. The legacy `--template` flag was removed; the legacy templates `adr`, `rfc`, `audit`, and `design` were dropped (they all expanded to `type: doc` with cosmetic shape differences and saw little real use). `<type>` is optional and defaults to `doc`, so `dotmd new my-doc` still works.
  - **Migration:** `dotmd new my-plan --template plan` → `dotmd new plan my-plan`. `dotmd new my-decision --template adr` → `dotmd new doc my-decision` (then write the ADR shape yourself, or add a custom `adr` template in config).
- **`prompt` type added to defaults.** Statuses `pending`, `claimed`, `archived`. `dotmd new prompt <name>` requires a body (inline, `--message`, `-` for stdin, or `@path`).
- **`--list-templates` renamed to `--list-types`** (the old name still works as an alias).

## 0.22.1 — 2026-05-13

### Fixed

- `dotmd doctor --migrate-template` now catches `## Out of Scope` (capital S) in addition to lowercase `## Out of scope` when retrofitting legacy plans.

## 0.22.0 — 2026-05-13

### Added

- **`dotmd doctor --migrate-template`** — retrofits old plans into the 0.19 build-up shape, mapping legacy headings to the new section structure.

## 0.21.0 — 2026-05-13

### Added

- **Plan-shape lint rules.** `dotmd lint` now enforces template discipline on `type: plan` docs — Problem / Phases / Closeout headings, phase-status markers, Version History block. Pairs with the `--migrate-template` doctor mode added in 0.22.

## 0.20.0 — 2026-05-13

### Changed

- **Pickup card.** `dotmd pickup` now prints a pointer card (frontmatter + first ~150 lines + section index) instead of the full plan body. ~150× token reduction on large plans; pass `--full` to restore the previous behaviour.

## 0.19.0 — 2026-05-13

### Added

- **Build-up plan template.** New plans scaffold with Problem → Phases (with status markers) → Closeout shape and a Version History block. Designed to make plan-state visible from the headings alone.
- **ISO timestamps everywhere.** `created` and `updated` frontmatter fields now carry full ISO-8601 timestamps (date + time + offset), not just dates. Existing date-only values still parse — `touch`, `archive`, and friends migrate them on next write.

## 0.18.0 — 2026-05-13

### Added

- **`dotmd handoff <plan> [body]`.** Writes a resume-prompt sidecar at `.dotmd/handoffs/<plan-path>`, releases the lease, and flips the plan back to its prior status. Next `dotmd pickup` of that plan prints the handoff instead of the body and atomically consumes the sidecar (single-claim).
- **`dotmd hud`.** Three-line session-start triage — held leases, queued handoffs, stuck leases. Silent when clean. Designed as a zero-pollution replacement for `dotmd briefing` in the Claude Code `SessionStart` hook.
- **`dotmd release`** added as the recommended name for `dotmd unpickup` (both still work).

## 0.17.1 — 2026-05-09

### Fixed

- **README `SessionEnd` hook recipe was using the wrong shape.** The 0.17.0 docs showed the unwrapped form (`{ "SessionEnd": [{ "type": "command", … }] }`), which Claude Code silently ignores. The correct schema requires the wrapped form: `{ "hooks": { "SessionEnd": [{ "hooks": [{ "type": "command", … }] }] } }` — confirmed against the official `claude-code-settings.json` schema. README updated; users who copied the old recipe should update theirs. Also note: `Bash(dotmd:*)` must be present in `permissions.allow` or the hook command is blocked.

## 0.17.0 — 2026-05-09

### Added

- **Session leases.** `dotmd pickup` now writes a per-session lease at `<repoRoot>/.dotmd/in-session.json` recording who holds each `in-session` plan (session id, pid, host, prior status, timestamp). Session id is sourced from `$CLAUDE_CODE_SESSION_ID` (set by Claude Code) with fallbacks to `$CLAUDE_SESSION_ID`, `$TERM_SESSION_ID`, and a `shell:<user>@<host>` last resort. The lease enables silent re-attach across `/clear` and auto-compaction (same-session pickup of a plan you already hold no longer errors), distinguishes live conflicts from stale leases, and gives the next agent a clear takeover path. Lease writes are atomic (sibling temp + rename) and serialised by an advisory lockfile with a 5s stale-lock timeout.
- **`dotmd unpickup [<file>]`.** Releases in-session leases and flips frontmatter back to the recorded prior status. With no args, releases every lease owned by the current session — the form intended for a Claude Code `SessionEnd` hook. Flags: `--to <status>` (override target), `--all` (release every lease), `--stale` (release leases stale under the then-current lease rule), `--force` (override cross-session refusal), `--json`, `--dry-run`. Manual-edit fallback: if the plan's status is `in-session` but no lease exists, `--to <status>` flips it anyway with a warning. Calls a new `hooks.onUnpickup` config callback on each release.
- **`dotmd pickup --takeover`.** Force-claim a plan held by another session (typical use: the prior holder crashed or the lease is stale). Records `takenOverFrom: { session, pid, pickedUpAt }` on the new lease for an audit trail.
- **`dotmd briefing` surfaces stuck leases.** When `findStaleLeases` returns non-empty, the briefing prints a stuck in-session hint with the stale count and release command.
- **Correction:** 0.17.0 documented dead-pid reclamation too broadly. Current behavior as of 0.49.0 is dead same-host pid or age over 4 hours; historical 0.17.x builds primarily used age-based staleness.
- **`dotmd init` ensures `.dotmd/` is gitignored.** Creates `.gitignore` if missing, appends `.dotmd/` if absent, and is idempotent on re-run.
- **README "Session leases & unpickup" section** documenting the lease semantics, the session-id resolution order, the `SessionEnd` hook recipe for `~/.claude/settings.json`, and the takeover workflow.

### Changed

- `dotmd pickup` no longer hard-rejects a plan whose status is already `in-session`. It defers the decision to the lease layer: same session → silent re-attach (prints body, no frontmatter rewrite); different session, live pid → refuses with `Held by <host>/<session> …`; different session, stale by the then-current lease rule → suggests `--takeover`.
- `dotmd finish` / `dotmd archive` / `dotmd rename` auto-release (or migrate) the corresponding lease so the common closeout paths don't leave orphan state.

### Tests

- 552 → 598 (+46): 29 unit tests in `test/lease.test.mjs` covering env-precedence resolution, atomic writes, lock recovery, all `acquireLease` outcomes, stale detection, and key migration; 17 integration tests in `test/lifecycle.test.mjs` covering pickup re-attach / cross-session refusal / takeover, every `unpickup` mode, auto-release on archive/rename, and the `init` gitignore behaviour.

## 0.16.1 — 2026-05-09

### Changed

- **Default `paused` plan-status is now loud, not quiet.** Previously configured as `quiet: true` (skipStale + skipWarnings); now configured with `staleDays: 3` and no quiet sugar. The original definition treated `paused` as "intentionally set aside" — interchangeable with `queued-after` — but real usage shows `paused` means "started, stopped mid-work, needs near-term review." That deserves stale pressure, not silence. Projects with custom `types.plan.statuses` overrides are unaffected.
  - Lifecycle-flag effect: `paused` is no longer in `skipStaleFor` / `skipWarningsFor` defaults; it is now in `staleDays` with a 3-day threshold. Still NOT terminal — it stays in active-work scope.
  - README and CLAUDE.md tables updated; rich-form example in `dotmd.config.example.mjs` reflects the new default.
  - If you relied on the old quiet behavior, add an explicit `paused: { quiet: true }` override to your project's `types.plan.statuses` (or run `dotmd statuses set paused --type plan --quiet`).

## 0.16.0 — 2026-05-09

### Breaking changes

- **Default plan vocabulary overhaul.** The built-in `types.plan.statuses` now reads `in-session, active, planned, blocked, partial, paused, awaiting, queued-after, archived` (was `in-session, active, planned, blocked, done, archived`). Every stop-status maps to a distinct unstuck-action — `blocked = monitor`, `partial = spawn successors`, `paused = re-evaluate`, `awaiting = ask`, `queued-after = check predecessor`. See README §"What each plan status means" for the full table.
  - **`done` was removed from the defaults.** It saw effectively zero real-world use (plans went `in-session`/`active` → `archived` directly). To finish a plan, run `dotmd archive <plan-file>`. To keep the previous behavior, add `done` back via `types.plan.statuses` in your config.
  - **`research` was renamed to `scoping`** in the global typeless-fallback `statuses.order` / `staleDays` / `presets.stale` / `context.counted` / health pipeline / `dotmd init` auto-detected order. The name `research` now means only `type: research` everywhere — no more axis collision in queries and briefings.
- Projects with custom `types` overrides (e.g. anything that defines its own `types.plan.statuses` in `dotmd.config.mjs`) are unaffected — defaults only apply when the project doesn't override.

### Migration

- If your docs use `status: done`, either run `dotmd archive <file>` for each one or `dotmd migrate status done archived` to bulk-rewrite, then drop `done` from your config.
- If your docs use `status: research` (typeless), run `dotmd migrate status research scoping`.
- See the new `dotmd statuses` CLI (in this release) for managing per-project status taxonomy without hand-editing config.

### Added

- `quiet` flag on rich-form status definitions — sugar for `skipStale: true, skipWarnings: true`. Use it for visible-but-quiet statuses (`partial`, `paused`, `queued-after`) where you want no nagging but still want them in active-work scope. An explicit `skipStale: false` or `skipWarnings: false` overrides the sugar.
- `dotmd status --help` now lists every default plan status with its unstuck-action.
- `dotmd migrate <field> <old> <new> [files...]` now accepts optional file args. With no files passed it preserves the whole-bucket rename behavior; with files passed it only rewrites the listed docs. This is the affordance for splitting one overloaded status into several distinct ones (e.g. some `backlog` plans → `paused`, others → `partial`). File args match the same way as `bulk archive`: exact path first, then substring fallback against full path or basename. Unmatched file args fail loudly so a typo can't silently skip work.
- `dotmd doctor --statuses` — read-only diagnostic that flags overloaded status buckets. For each status with at least 10 docs, it scores `current_state` + `next_step` text against cue keywords (`partial` / `paused` / `awaiting` / `queued-after` / `blocked`); when two or more cue groups each claim ≥15% of the bucket, it prints a split suggestion (e.g. "47 plans → 22 partial / 15 paused / 6 queued-after / 4 kept"). Never writes; always ends with "Heuristic — verify before migrating." `--json` produces a machine-readable shape for tooling.
- `dotmd statuses` — manage per-project status taxonomy from the CLI instead of hand-editing the 7-flag rich-form object in `dotmd.config.mjs`. Subcommands: `list` (table view, also `--json`), `add <name> --type <t> [--like <existing>] [flags...]` (clones from `--like` then overlays user flags), `set <name> --type <t> <flags...>` (edit individual flags), `remove <name> --type <t>` (refuses if any docs use the status, lists offenders, suggests `dotmd migrate`), and `migrate <type>` (one-shot conversion of array-form `statuses: [...]` to rich-form `statuses: {...}`, pulling in peer `staleDays` / `context` / `taxonomy.moduleRequiredFor`). All write commands print a flag diff and prompt for confirmation (skip with `--yes`, preview with `--dry-run`). Writes are atomic: edits land in a sibling temp file, are validated by re-import + a clean `resolveConfig()` pass, then renamed into place — a syntax error or new warning leaves the original untouched.
- **Lifecycle-override safety check.** Configs that define both rich-form `types` and an explicit `export const lifecycle = {...}` silently ignore per-status flags at runtime (the explicit lifecycle export wins over the derived one). `dotmd statuses` write commands detect this and refuse to write unless `--ignore-lifecycle-override` is passed, with a message recommending you delete the explicit `lifecycle` block.
- The rich-form example block in `dotmd.config.example.mjs` no longer shows an explicit `lifecycle` export — new projects starting from the example won't inherit the override trap. The array-form example block keeps its `lifecycle` export (still required there).

### Fixed

- Stats and coverage scope filters no longer conflate `skipWarnings` with `terminal`. A status configured `skipWarnings: true, terminal: false` (e.g. a quiet-but-visible `partial`) now correctly appears in active-work scope. Previously the scope filter was `!terminal && !skipWarnings`, which silently excluded any quiet status from briefings; it is now `!terminal` only. If a project relied on `skipWarnings: true` as a stats-exclusion lever, add `terminal: true` to preserve the old behavior.
