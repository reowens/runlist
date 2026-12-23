# Verifying Runlist

Use local checks while developing. Run commands sequentially, and choose checks
for the changed behavior before running the full suite. A passed check applies
to the recorded source and toolchain; an unrun platform remains unqualified.

## Development check selection

- Start with focused local tests for the changed behavior while coding.
- After a coherent change to desktop code, shared engine behavior, bundled assets,
  desktop dependencies, runtime pins or Linux packaging, run `npm run check:linux`
  once after focused checks pass on a Linux/x64 host with Docker. Documentation,
  test-only and agent-integration metadata changes use their relevant local checks.
- The agent runs the command and inspects `run.json`, `validation.log` and
  `artifacts/linux-packages.json` in the printed output directory. Fix failures
  within the approved work and report the result, relevant skips and artifact
  locations without asking the user to inspect them.
- Reuse the existing image and caches, run sequentially, and do not repeat a passed
  run on unchanged inputs without a new failure or unresolved concern.
- Use the existing native workers for Mac/Windows builds, signing and native
  behavior. Linux Docker results qualify only the checks they actually execute.

See [local Linux desktop checks](#local-linux-desktop-checks-with-docker) for the
container's inputs, resource limits and output files. This development policy adds
no release acceptance step.

## Local source checks

Record the source and tools with `git rev-parse HEAD`, `node --version`,
`npm --version` and `git --version`. Uncommitted changes require retaining their
diff alongside the result; a commit SHA alone does not identify those inputs.

For example, after changing release fixtures:

```sh
node --import ./test/setup-env.mjs --test --test-concurrency=1 test/publication-release.test.mjs
```

Then run the publication privacy check and full source suite:

```sh
npm run check:public
npm test
```

`npm test` uses four test-file workers. On a constrained host, the same suite can
run with one worker instead:

```sh
node --import ./test/setup-env.mjs --test --test-concurrency=1 test/*.test.mjs
```

The privacy check reports whether the local private vocabulary key is available.
Generic checks alone do not establish a private vocabulary pass. Tagged npm
publication requires the key and runs its own privacy check and full source suite.
It does not depend on desktop or external-provider qualification.

## Git commit integration

The ordinary source suite can exercise platform-independent behavior while
unsupported Git commit integration cases are visibly skipped. Skips do not qualify
Git writes on that host. On a supported platform/architecture with an unqualified
Git version, one prerequisite fails and dependent integration cases are skipped.
On other platforms, qualification is skipped unless explicitly required.
For explicit Mac Git commit qualification, first run:

```sh
node scripts/check-git-commit-toolchain.mjs
```

If it passes, run the integration suite with qualification required:

```sh
RUNLIST_REQUIRE_GIT_COMMIT_QUALIFICATION=1 node --import ./test/setup-env.mjs --test --test-concurrency=1 test/app-git-commits.test.mjs
```

The preflight prints a single diagnostic and refuses an unqualified toolchain.
`macos-latest` selects a runner image; it does not pin Git. Manual Mac CLI
compatibility runs this preflight before the full suite. A maintainer must select an already
qualified Git installation or complete a separate qualification before adding a
new platform/version to the production matrix. Do not broaden the matrix merely
to make a runner pass.

## Hosted source and compatibility checks

Routine pushes to `main` and pull requests run one Linux/Node26 source job.
Superseded routine runs are cancelled. Manual runs are not cancelled by that rule.
The source workflow also accepts manual dispatch using GitHub's branch/tag
selection, for example:

```sh
gh workflow run ci.yml --ref candidate-branch
```

Record the resulting run URL and tested SHA. A PR run can test a synthetic merge
commit and is not a desktop source prerequisite.

CLI compatibility is manual and platform-selectable. Each
platform runs Node 26 LTS, and Linux also runs Node 22, the CLI's minimum. The
default selection is `windows`; `linux` and `macos` run their own platform, and
`all` runs all 4 combinations. Select a full lowercase 40-character commit SHA, for example:

```sh
source_sha=$(git rev-parse HEAD)
gh workflow run compatibility.yml --ref main -f source_sha="$source_sha" -f platform=windows
```

The workflow must first be available on GitHub's default branch, and the selected
commit must be pushed. Until the selected Windows jobs pass, the fixture repair
has local coverage only and Windows execution remains unverified.

Each job verifies its checked-out SHA and records tool versions. macOS requires
the qualified Git preflight and required integration mode. Other hosts can still
report unsupported Git integration skips; passing the CLI suite does not expand
the Git write support matrix. A missing or failed manual run remains unqualified.

## Local Linux desktop checks with Docker

On a Linux/x64 host with an accessible native Docker daemon, run as your regular
user (the runner also uses `flock` from util-linux). With a rootless daemon the
host also needs a subordinate uid range for your user in `/etc/subuid` and
`setfacl` from the acl package:

```sh
npm run check:linux
```

The runner freezes tracked and nonignored source files, rejects nonpublic content
and changes during capture, and records the base commit, working-tree status and
per-file hashes in `.runlist/docker/runs/<run>/run.json`. Working changes are
retained as `source.patch` and copies of nonignored new files under `untracked/`.
It never mounts the live
checkout, Git metadata, credentials or private planning corpus into the container.
Only the Dockerfile, container script and runtime lock enter the image context.

The Ubuntu 22.04/x64 image pins its base digest, Rust 1.100.1 and the desktop's
checksum-pinned Node 26 LTS runtime, read directly from `desktop/runtime-lock.json`.
Linux build images install `libatomic1`, and Debian packages declare that runtime
dependency. Extracted-package checks also verify the bundled Node linker dependencies.
Ubuntu package repositories and Tauri's downloaded packaging tools are not
snapshot-pinned, so this is a repeatable build environment, not a byte-reproducible
installer claim.

For the next Ubuntu baseline qualification, build on 24.04 LTS and compare the
Debian package dependencies and native library symbol requirements with the
22.04 builds. Exercise both candidate installers on clean 22.04 and 24.04 x64
hosts before deciding whether to raise the documented Linux build baseline.
Ubuntu 22.04 standard security maintenance runs through May 2027.
[Ubuntu lifecycle](https://ubuntu.com/about/release-cycle)

The container runs without root as your UID/GID, with 4 CPUs, 8 GiB memory,
2 Cargo jobs and no display. Under a rootless daemon that container user is a
subordinate uid on the host (container uid `n` is the `n`th uid of your range), so
the runner grants that uid access to `artifacts/`, the cache key folder and the
writable cache folders with ACL entries, including default entries that keep new
files writable by it and readable by you, and lets it read the source snapshot, so a
umask of 077 does not block it. Tools in the container create some folders with an
explicit mode, which cuts the ACL mask to read-only, and copy others without their
ACL. After each run, passed or failed, the runner starts 1 short container with the
same image, user and limits, only `artifacts/` and every cache key folder mounted
(this run's key and every other key, including keys no run uses any more) and no
network, which as the owner of those folders gives an ACL-less folder its parent's
default entries and raises each folder's mask, so you can write and delete every
folder under every cache key and `artifacts/`. It holds only this run's cache lock,
since raising a mask in a key another run is using is harmless. A key folder the
container cannot enter is skipped with 1 line in `permissions.log` and does not
fail the repair. The repair's result is `permissionsRepaired` in `run.json` (with
`permissionsError` on failure); a failed repair exits nonzero and leaves `passed`
as the validation run left it. A rootful daemon gets no
permission change. The validation container runs the existing desktop JavaScript
tests, Rust library tests, installer build, bundled-engine checks and extracted
Debian/AppImage checks. Downloads need network access; the
complete build is not an offline job.
Each Docker build/run has a 30-minute deadline. Failure stops the sequence, records
the result and removes the container. It does not install or launch Runlist.

Logs stay beside `run.json`; successful installers and the package report are in
`artifacts/`. Download and compiler caches persist under `.runlist/docker/cache/`,
separated by the image-input hash. New source does not rebuild the toolchain
image. A nonblocking `flock` prevents concurrent containers from sharing writable
caches and releases automatically when the Docker command exits. The ordinary
CLI suite remains a separate `npm test` command.

These checks cover Linux builds and headless packaged behavior. Native window,
macOS signing/notarization and Windows build checks stay on their existing native
workers. This command is optional and adds no release acceptance step.

## Desktop qualification

Desktop packaging is explicitly selected, rather than running on every source
change. Choose `macos` (the default), `windows`, `linux` or `all`:

```sh
source_sha=$(git rev-parse HEAD)
gh workflow run desktop.yml --ref main -f source_sha="$source_sha" -f platform=macos
```

Before native jobs start, the workflow verifies that the selected commit exists
and has a successful `CI` push/manual run or `Publish` push run with exactly that
SHA. It inspects up to 100 successful runs for that SHA in each workflow, records
the source-verification URL, and refuses missing evidence. It excludes PR runs
because they can test a synthetic merge. If evidence is missing, run CI on a
branch/tag pointing to the selected commit, wait for success, then retry desktop
qualification. CI must support manual dispatch at that branch/tag.

Native jobs verify the checkout again, then run desktop source, native library,
build and prepared-helper/frontend checks. They reuse the recorded source-suite
pass rather than running the root suite again. Linux also tests extracted
installers. Mac/Windows prepared-resource checks alone do not prove installation,
upgrades or native-window behavior. These jobs do not sign, notarize or publish.
The packaged Git helper checks safe refusal when its Git version is unqualified;
desktop packaging can pass without qualifying writable Git on that toolchain.

For selected local desktop work, use the pinned Rust toolchain and the host build
dependencies documented in `.github/workflows/desktop.yml`.
After a source-suite pass for the same source, run:

```sh
npm ci --prefix desktop
npm --prefix desktop test
npm --prefix desktop run prepare:bundle
cargo +1.100.1 test --locked --manifest-path desktop/src-tauri/Cargo.toml --lib
npm --prefix desktop run build -- --ci
npm --prefix desktop run test:bundle
```

Select Rust 1.100.1 for the build command too (the workflow uses a toolchain
override). On Linux, additionally run
`npm --prefix desktop run test:linux-packages`. Keep the source SHA/diff, tool
versions, command output and artifact hashes with the qualification result.
Building does not establish support for an otherwise unqualified platform.

External gmax provider qualification stays separate and opt-in. Its workflow
requires an exact artifact URL and SHA256; see
[provider qualification](desktop/PROVIDER-QUALIFICATION.md). It does not start a
model, daemon or indexer and does not establish live-search readiness.
