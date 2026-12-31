#!/usr/bin/env bash
#
# Post-release: push, cut the GitHub release, wait for the publish workflow to
# finish, wait for the registry to actually serve the new version, then install
# it globally. Invoked by the `postversion` npm lifecycle script after
# `npm version` has bumped + committed + tagged.
#
# Why this isn't a one-liner anymore: the old inline version did
#   sleep 5 && gh run watch $(gh run list --workflow=publish.yml --limit 1 ...)
# which has two races:
#   1. `--limit 1` grabs the *latest* run. The tag-push-triggered workflow takes
#      a few seconds to register, so within 5s the latest run is often the
#      PREVIOUS release's run — already completed 'success'. `gh run watch`
#      returns instantly and we sail past without ever watching our publish.
#   2. `npm publish` succeeding in CI doesn't mean the registry serves the
#      version to *us* immediately, so the follow-up `npm install` hit ETARGET.
# This script fixes both: it finds the run for THIS commit's SHA (polling until
# it appears) and polls the registry until the exact version resolves.
set -euo pipefail

release_failed() {
  echo "✗ release incomplete. Do not bump again; resume this version with:" >&2
  echo "    npm run release:resume" >&2
}
trap release_failed ERR

VERSION="${npm_package_version:-$(node -p "require('./package.json').version")}"
PACKAGE="$(node -p "require('./package.json').name")"
TAG="v${VERSION}"
node scripts/release-intent.mjs verify "${VERSION}"
SHA="$(git rev-list -n 1 "${TAG}" 2>/dev/null || true)"
if [ -z "${SHA}" ]; then
  echo "✗ local tag ${TAG} does not exist; run this through \`npm version\` first." >&2
  exit 1
fi
HEAD_SHA="$(git rev-parse HEAD)"
BRANCH="$(git branch --show-current)"
if [ "${BRANCH}" != "main" ] || ! git merge-base --is-ancestor "${SHA}" "${HEAD_SHA}"; then
  echo "✗ refusing release: ${TAG} must be contained by main." >&2
  echo "  branch=${BRANCH:-detached} tag=${SHA} head=${HEAD_SHA}" >&2
  exit 1
fi

git fetch --quiet origin main
PUSH_REFS=("refs/tags/${TAG}:refs/tags/${TAG}")
if git merge-base --is-ancestor "${SHA}" FETCH_HEAD; then
  echo "→ pushing ${TAG}; remote main already contains ${SHA:0:8}"
elif git merge-base --is-ancestor FETCH_HEAD "${SHA}"; then
  echo "→ pushing ${TAG} and advancing main to ${SHA:0:8}"
  PUSH_REFS+=("${SHA}:refs/heads/main")
else
  echo "✗ remote main and ${TAG} have diverged. Remote main must contain the release commit before resuming." >&2
  exit 1
fi

PUSHED=""
for attempt in 1 2 3; do
  if git push --atomic origin "${PUSH_REFS[@]}"; then
    PUSHED=1
    break
  fi
  echo "⚠ push attempt ${attempt}/3 failed; retrying in 3s" >&2
  sleep 3
done
if [ -z "${PUSHED}" ]; then
  echo "✗ release not pushed after 3 attempts." >&2
  echo "  Resume the same release without bumping again:" >&2
  echo "    npm run release:resume" >&2
  echo "  If origin/main advanced, fetch it and check that it contains ${TAG}; keep ${TAG} unchanged." >&2
  exit 1
fi

REMOTE_MAIN=""
read -r REMOTE_MAIN _ < <(git ls-remote origin refs/heads/main)
REMOTE_TAG=""
while IFS=$'\t' read -r remote_sha remote_ref; do
  if [ "${remote_ref}" = "refs/tags/${TAG}^{}" ]; then
    REMOTE_TAG="${remote_sha}"
  elif [ -z "${REMOTE_TAG}" ] && [ "${remote_ref}" = "refs/tags/${TAG}" ]; then
    REMOTE_TAG="${remote_sha}"
  fi
done < <(git ls-remote origin "refs/tags/${TAG}" "refs/tags/${TAG}^{}")
git fetch --quiet origin main
if ! git merge-base --is-ancestor "${SHA}" FETCH_HEAD || [ "${REMOTE_TAG}" != "${SHA}" ]; then
  echo "✗ remote main does not contain ${SHA}, or the release tag differs." >&2
  echo "  origin/main=${REMOTE_MAIN:-missing} ${TAG}=${REMOTE_TAG:-missing}" >&2
  exit 1
fi

if gh release view "${TAG}" >/dev/null 2>&1; then
  echo "→ GitHub release ${TAG} already exists (resume mode)"
else
  echo "→ creating GitHub release ${TAG}"
  gh release create "${TAG}" --generate-notes --title "${TAG}"
fi

# Find the publish.yml run for THIS commit (not just the latest run). The
# push-triggered workflow can take several seconds to register, so poll.
echo "→ locating publish run for ${SHA:0:8} (up to ~160s)"
RID=""
for _ in $(seq 1 40); do
  RID="$(gh run list --workflow=publish.yml --limit 20 \
    --json databaseId,headSha,headBranch \
    --jq "[.[] | select(.headSha==\"${SHA}\" and .headBranch==\"${TAG}\")][0].databaseId" 2>/dev/null || true)"
  if [ -n "${RID}" ] && [ "${RID}" != "null" ]; then
    break
  fi
  RID=""
  sleep 4
done
if [ -z "${RID}" ]; then
  echo "✗ no publish run found for ${SHA} after waiting." >&2
  echo "  The tag is pushed, so CI is likely still spinning up — check:" >&2
  echo "    gh run list --workflow=publish.yml" >&2
  echo "  Then resume this version with: npm run release:resume" >&2
  exit 1
fi

# `gh run watch` also exits non-zero when one of its own status requests fails
# (0.108.4: a single HTTP 404 from the jobs endpoint, 16 seconds into a run that
# went on to pass). Only a run GitHub reports as completed has a result, so a
# watch that ends on a run still in progress is watched again.
watch_publish_run() {
  local attempt
  for attempt in 1 2 3 4 5; do
    gh run watch "${RID}" --exit-status && return 0
    [ "$(gh run view "${RID}" --json status --jq .status 2>/dev/null)" = "completed" ] && return 1
    echo "⚠ lost the watch on publish run ${RID} while it is still running; watching again" >&2
    sleep 5
  done
  return 1
}

echo "→ watching publish run ${RID}"
if ! watch_publish_run; then
  echo "⚠ publish run ${RID} failed; rerunning failed jobs once" >&2
  gh run rerun "${RID}" --failed
  # The rerun registers a few seconds later; watching at once sees the failed attempt.
  for _ in $(seq 1 30); do
    [ "$(gh run view "${RID}" --json status --jq .status 2>/dev/null)" != "completed" ] && break
    sleep 2
  done
  gh run watch "${RID}" --exit-status
fi

# CI's `npm publish` succeeding doesn't guarantee the registry serves the
# version to us yet. Poll until the exact version resolves before installing.
# --prefer-online skips npm's local metadata cache, which otherwise keeps
# answering with the pre-publish packument for minutes.
REGISTRY_WAIT_SECONDS="${RUNLIST_REGISTRY_WAIT_SECONDS:-900}"
registry_serves() {
  npm view --prefer-online "${PACKAGE}@${VERSION}" version >/dev/null 2>&1
}
echo "→ waiting for registry to serve ${PACKAGE}@${VERSION} (up to ${REGISTRY_WAIT_SECONDS}s)"
REGISTRY_DEADLINE=$(( $(date +%s) + REGISTRY_WAIT_SECONDS ))
until registry_serves || [ "$(date +%s)" -ge "${REGISTRY_DEADLINE}" ]; do
  sleep 10
  echo "  still waiting ($(( REGISTRY_DEADLINE - $(date +%s) ))s left)"
done
if ! registry_serves; then
  echo "✗ ${PACKAGE}@${VERSION} not resolvable on the registry after waiting." >&2
  echo "  Publish CI passed, so this is registry lag. Resume without bumping:" >&2
  echo "    npm run release:resume" >&2
  exit 1
fi

if [ "$(uname -s)" = "Darwin" ]; then
  if npm ls -g --depth=0 dotmd-cli >/dev/null 2>&1; then
    echo "→ removing legacy dotmd-cli global install before installing ${PACKAGE}"
    npm uninstall -g dotmd-cli
  fi
  echo "→ installing ${PACKAGE}@${VERSION} globally"
  npm install -g "${PACKAGE}@${VERSION}"

  # A release shell and an agent host can resolve different Node installations
  # from PATH (for example NVM first during release, Homebrew first in OpenCode).
  # Update every visible copy and verify them all before claiming local success.
  echo "→ checking every PATH-visible runlist installation"
  node scripts/sync-global-cli.mjs "${VERSION}"
else
  # Other hosts run the CLI from an artifact prepared from the tag's commit.
  echo "→ installing ${PACKAGE}@${VERSION} from ${TAG} into this host's runlist and rl links"
  node scripts/install-cli-hosts.mjs --this-host "${VERSION}" "${SHA}"
fi

# npm's postinstall is only a notice and may be suppressed. Refresh every
# already installed host, including Codex's installed cache, using the same
# planner and fresh verification as normal updates. Do not adopt new hosts.
# An incomplete local update is resumable, not a successful product release.
echo "→ refreshing and verifying installed host integrations"
HOSTS_VERIFIED=""
if node scripts/update-installed-hosts.mjs "${VERSION}"; then
  HOSTS_VERIFIED=1
fi

# The install above sets and checks only the copies the release manages. Every
# other runlist and rl a shell here can reach (a pinned link, an npm global
# under another Node, on PATH or not) must read this version too. One that does
# not is reported with the command that removes it, and the release stays
# resumable; nothing is removed.
LOCAL_COPIES_CURRENT=""
if node scripts/check-cli-copies.mjs "${VERSION}"; then
  LOCAL_COPIES_CURRENT=1
fi

# Every other machine listed as cliHosts in the private release config gets the
# same version, then refreshes and verifies its own installed host integrations
# the same way. One that cannot be reached or fails stays owed, and the release
# resumable.
CLI_HOSTS_INSTALLED=""
if node scripts/install-cli-hosts.mjs "${VERSION}" "${SHA}"; then
  CLI_HOSTS_INSTALLED=1
fi

# A host failure must not strand the independent desktop release. Complete
# that phase too, then retain release intent if either phase is incomplete.
node scripts/release-desktop.mjs "${VERSION}" "${SHA}"
if [ -z "${HOSTS_VERIFIED}" ] || [ -z "${CLI_HOSTS_INSTALLED}" ] || [ -z "${LOCAL_COPIES_CURRENT}" ]; then
  if [ -z "${LOCAL_COPIES_CURRENT}" ]; then
    echo "✗ a runlist or rl on this host reads another version than ${VERSION}, or a shell here runs none (listed above); desktop publication completed." >&2
  fi
  if [ -z "${HOSTS_VERIFIED}" ]; then
    echo "✗ installed host integrations remain incomplete; desktop publication completed." >&2
  fi
  if [ -z "${CLI_HOSTS_INSTALLED}" ]; then
    echo "✗ the CLI or its host integrations are still owed on the cliHosts listed above; desktop publication completed." >&2
  fi
  release_failed
  exit 1
fi
node scripts/release-intent.mjs clear
trap - ERR
echo "✓ released ${PACKAGE}@${VERSION}; CLI and desktop published, CLI installations and host integrations updated on every listed host"
# The release is complete, so notes that cannot be recorded do not fail it: the
# script names what is left to do.
echo "→ recording the release in its validation notes"
node scripts/stamp-release-docs.mjs "${VERSION}" --push || true
