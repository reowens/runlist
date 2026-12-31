// The generated `runlist:release` blocks. The version commit stamps the current
// version into both READMEs. `node scripts/stamp-release-docs.mjs <version>`
// writes the validation notes of a finished release into desktop/VALIDATION.md
// from what GitHub published, for review. With `--push`, as a finished release
// runs it, it also commits that one file and pushes it to main.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareDesktopVersions } from '../src/desktop-install.mjs';
import { inspectPublicText, privateVocabularyAvailable } from './public-content.mjs';
import { publishedInstaller, validateDesktopManifest } from './release-desktop.mjs';
import { readReleaseIntent } from './release-intent.mjs';

const REPOSITORY = 'reowens/runlist';
const WEB = `https://github.com/${REPOSITORY}`;
const NOTES = 'desktop/VALIDATION.md';
const START = '<!-- runlist:release:start -->', END = '<!-- runlist:release:end -->';

function releaseBlock(root, relative) {
  const file = path.join(root, relative), text = readFileSync(file, 'utf8');
  const matches = [...text.matchAll(/<!-- runlist:release:start -->([\s\S]*?)<!-- runlist:release:end -->/g)];
  if (matches.length !== 1) throw new Error(`Missing unique release-version markers in ${relative}.`);
  const [block, section] = matches[0], start = matches[0].index;
  return { file, text, section: section.trim(), before: text.slice(0, start), after: text.slice(start + block.length) };
}

export function prepareReleaseDocUpdates(root, version) {
  return ['README.md', 'desktop/README.md'].filter(file => existsSync(path.join(root, file))).map(relative => {
    const { file, before, after } = releaseBlock(root, relative);
    const section = `CLI and desktop release version: **${version}**.\n[Mac installer and release notes](${WEB}/releases/tag/desktop-v${version}).\nNormal product releases publish both components. Local app installation is separate from release acceptance.`;
    return { file, content: `${before}${START}\n${section}\n${END}${after}` };
  });
}

// The totals `npm test` printed in the Publish run. GitHub drops old logs, and
// the notes are complete without them.
function testTotals(capture, run) {
  let log;
  try { log = capture('gh', ['run', 'view', String(run.id), '-R', REPOSITORY, '--log']); } catch { return null; }
  const count = name => {
    const found = [...log.matchAll(new RegExp(`Z ℹ ${name} (\\d+)\\r?$`, 'gm'))];
    return found.length === 1 ? Number(found[0][1]) : null;
  };
  const totals = { pass: count('pass'), fail: count('fail'), skipped: count('skipped') };
  return totals.pass && totals.fail === 0 && totals.skipped !== null ? totals : null;
}

const number = value => value.toLocaleString('en-US');

export function prepareValidationNotes(root, version, { exec = execFileSync, readIntent = readReleaseIntent } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('usage: node scripts/stamp-release-docs.mjs <version>');
  const capture = (command, args) => exec(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (readIntent(root)?.newVersion === version) throw new Error(`release v${version} is not finished; run \`npm run release:resume\` first`);
  const { file, text, section: previous, before, after } = releaseBlock(root, NOTES);
  const heading = /^## Mac release (\d+\.\d+\.\d+) /m;
  const current = heading.exec(previous)?.[1];
  if (`${before}${after}`.includes(`\n## Mac release ${version} `)) throw new Error(`${NOTES} already records ${version} in its history`);
  if (current && compareDesktopVersions(version, current) < 0) throw new Error(`${NOTES} already records the newer release ${current}`);

  const source = capture('git', ['rev-parse', '--verify', `refs/tags/v${version}^{commit}`]).trim();
  const tag = `desktop-v${version}`;
  const published = JSON.parse(capture('gh', ['release', 'view', tag, '-R', REPOSITORY, '--json', 'isDraft,publishedAt,targetCommitish,assets']));
  const manifest = JSON.parse(capture('gh', ['release', 'download', tag, '-R', REPOSITORY, '--pattern', 'release-manifest.json', '--output', '-']));
  validateDesktopManifest(manifest, version, source);
  const installer = publishedInstaller(published);
  if (published.targetCommitish !== source || installer?.version !== version || installer.sha256 !== manifest.sha256) {
    throw new Error(`the public desktop release ${version} does not match v${version} and its manifest`);
  }
  const { workflow_runs: runs } = JSON.parse(capture('gh', ['api', `repos/${REPOSITORY}/actions/workflows/publish.yml/runs?head_sha=${source}&status=success&per_page=100`]));
  const run = runs.find(item => item.head_sha === source && item.head_branch === `v${version}` && item.conclusion === 'success' && Number.isSafeInteger(item.id));
  if (!run) throw new Error(`no successful Publish run exists for v${version}`);
  const requests = ['zip', 'dmg'].map(type => manifest.submissions.find(item => item.artifact === `Runlist-${version}-macOS-arm64.${type}`)?.id);
  if (requests.some(id => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) || !/^\d{4}-\d\d-\d\dT[\d:]+Z$/.test(published.publishedAt ?? '')) {
    throw new Error(`the published record of ${version} is incomplete`);
  }
  const totals = testTotals(capture, run);

  // Only the checked values above are written, never the manifest as a whole.
  const section = `## Mac release ${version} (${published.publishedAt.slice(0, 10)})

The matching CLI and Apple Silicon desktop release are published. The
[Publish run](${WEB}/actions/runs/${run.id}) passed for source
\`${source}\`${totals ? `, with\n${number(totals.pass)} tests passed and ${number(totals.skipped)} skipped` : ''}.

- [Desktop release](${WEB}/releases/tag/${tag}),
  published \`${published.publishedAt}\`.
- [Installer](${installer.url}):
  ${number(installer.size)} bytes, SHA-256
  \`${manifest.sha256}\`.
  GitHub's asset digest matches the
  [published manifest](${WEB}/releases/download/${tag}/release-manifest.json).
- The manifest records ARM64, protocol ${manifest.protocol}, signing team \`${manifest.team}\`,
  and accepted app and installer submissions:
  \`${requests[0]}\` and
  \`${requests[1]}\`.

This entry covers the build, notarization and publication. Native-window and
fresh-host checks have their own records.`;
  const findings = inspectPublicText(section, NOTES);
  if (findings.length) throw new Error(`the generated notes fail the public content check: ${[...new Set(findings.map(item => item.category))].join(', ')}`);
  const history = previous && current !== version ? `\n\n${previous}` : '';
  const content = `${before}${START}\n${section}\n${END}${history}${after}`;
  return { file, content, changed: content !== text, totals };
}

/**
 * Write the notes, commit them alone and push them to main. Everything that can
 * refuse is checked before the file changes, and a refused commit puts it back,
 * so the checkout stays clean for the next release. Commits that are not on
 * origin/main are someone's own work: they are never pushed along.
 */
export function publishValidationNotes(root, version, { exec = execFileSync, readIntent = readReleaseIntent, retryMs = 3000 } = {}) {
  const git = (...args) => exec('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const branch = git('branch', '--show-current');
  if (branch !== 'main') throw new Error(`this checkout must be on main (current: ${branch || 'detached'})`);
  if (git('status', '--porcelain=v1', '--', NOTES)) throw new Error(`${NOTES} has changes of its own`);
  git('fetch', '--quiet', 'origin', 'main');
  if (git('rev-list', '--count', 'FETCH_HEAD..HEAD') !== '0') throw new Error('local main has commits that are not on origin/main');
  git('merge', '--quiet', '--ff-only', 'FETCH_HEAD');

  const { file, content, changed, totals } = prepareValidationNotes(root, version, { exec, readIntent });
  if (!changed) return { changed, totals };
  const original = readFileSync(file);
  writeFileSync(file, content);
  try {
    git('commit', '--quiet', '--only', '-m', `Record the ${version} release`, '--', NOTES);
  } catch (error) {
    writeFileSync(file, original);
    throw error;
  }
  const commit = git('rev-parse', 'HEAD');
  for (let attempt = 1; ; attempt++) {
    try {
      git('push', '--quiet', '--no-follow-tags', 'origin', `${commit}:refs/heads/main`);
      return { changed, totals, commit };
    } catch (error) {
      if (attempt < 3) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryMs); continue; }
      return { changed, totals, commit, pushError: error.stderr?.trim() || error.message };
    }
  }
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const push = process.argv.includes('--push');
  const version = process.argv.slice(2).find(arg => arg !== '--push');
  if (push) try {
    const { changed, commit, pushError } = publishValidationNotes(process.cwd(), version);
    if (!changed) console.log(`${NOTES} already has the ${version} notes; nothing changed.`);
    else if (pushError) {
      console.error(`The ${version} notes are committed here as ${commit.slice(0, 8)} but not pushed: ${pushError}\nThe release itself is not affected. Push them with: git push origin main`);
    } else console.log(`Recorded the ${version} release in ${NOTES} and pushed it to main as ${commit.slice(0, 8)}.`);
  } catch (error) {
    console.error(`The ${version} notes were not recorded, and the release itself is not affected: ${error.stderr?.trim() || error.message}\nWrite them for review with: node scripts/stamp-release-docs.mjs ${version}\nThen commit and push ${NOTES}.`);
    process.exitCode = 1;
  } else try {
    const { file, content, changed, totals } = prepareValidationNotes(process.cwd(), version);
    if (changed) writeFileSync(file, content);
    if (!totals) console.log('The Publish run has no readable test totals, so the notes leave them out.');
    if (!privateVocabularyAvailable) console.log('Not checked for private names: this checkout has no private public-content key.');
    console.log(changed ? `Wrote the ${version} notes to ${NOTES}. Nothing was committed or pushed: review them with \`git diff ${NOTES}\`, then commit them.`
      : `${NOTES} already has the ${version} notes; nothing changed.`);
  } catch (error) {
    console.error(`No notes were written, and the release itself is not affected: ${error.stderr?.trim() || error.message}`);
    process.exitCode = 1;
  }
}
