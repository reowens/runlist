import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectPublicText } from '../scripts/public-content.mjs';
import { prepareValidationNotes, publishValidationNotes } from '../scripts/stamp-release-docs.mjs';

const START = '<!-- runlist:release:start -->', END = '<!-- runlist:release:end -->';
const BEFORE = '# Validation\n\nIntro $& stays.\n\n', AFTER = '\n\n## Mac release 1.0.0 — 2026-01-01\n\nOlder text.\n';
const SOURCE = 'a'.repeat(40);

function fixture(t, block = '') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'runlist-release-notes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'desktop'));
  const file = path.join(root, 'desktop/VALIDATION.md');
  writeFileSync(file, `${BEFORE}${START}\n${block}${END}${AFTER}`);
  return { root, file };
}

// What GitHub answers for a finished release. `change` alters one answer.
function github(version, change = {}) {
  const artifact = `Runlist-${version}-macOS-arm64.dmg`, sha256 = 'b'.repeat(64);
  const answers = {
    manifest: {
      version, sourceCommit: SOURCE, architecture: 'arm64', protocol: 1, team: '7GSPYYN5X8', notarized: true, sha256, artifact,
      identity: 'IDENTITY-NOT-FOR-NOTES', builtAt: '2026-02-03T03:00:00.000Z',
      submissions: [
        { artifact: `Runlist-${version}-macOS-arm64.zip`, id: '11111111-1111-4111-8111-111111111111', status: 'Accepted' },
        { artifact, id: '22222222-2222-4222-8222-222222222222', status: 'Accepted' },
      ],
    },
    release: {
      isDraft: false, publishedAt: '2026-02-03T04:05:06Z', targetCommitish: SOURCE,
      assets: [{ name: artifact, state: 'uploaded', size: 1234567, digest: `sha256:${sha256}`, url: `https://github.com/reowens/runlist/releases/download/desktop-v${version}/${artifact}` }],
    },
    runs: [{ id: 42, head_sha: SOURCE, head_branch: `v${version}`, conclusion: 'success' }],
    log: ['ℹ tests 1240', 'ℹ pass 1234', 'ℹ fail 0', 'ℹ skipped 6'].map(line => `publish\tstep\t2026-02-03T04:00:00.0000000Z ${line}\n`).join(''),
  };
  for (const [name, value] of Object.entries(change)) answers[name] = typeof value === 'function' ? value(answers[name]) : value;
  return (command, args) => {
    const call = [command, ...args].join(' ');
    if (command === 'git') return `${SOURCE}\n`;
    if (call.startsWith('gh release view')) return JSON.stringify(answers.release);
    if (call.startsWith('gh release download')) return JSON.stringify(answers.manifest);
    if (call.startsWith('gh api')) return JSON.stringify({ workflow_runs: answers.runs });
    if (call.startsWith('gh run view 42')) { if (answers.log === null) throw new Error('log expired'); return answers.log; }
    throw new Error(`unexpected ${call}`);
  };
}

const notes = (root, version, change, readIntent = () => null) => prepareValidationNotes(root, version, { exec: github(version, change), readIntent });

test('the notes hold the checked public facts and leave the rest of the file alone', t => {
  const { root, file } = fixture(t), original = readFileSync(file, 'utf8');
  const { content, changed } = notes(root, '1.2.0');
  assert.equal(changed, true);
  assert.equal(readFileSync(file, 'utf8'), original, 'only the command writes');
  assert.ok(content.startsWith(`${BEFORE}${START}\n## Mac release 1.2.0 (2026-02-03)\n`));
  assert.ok(content.endsWith(`${END}${AFTER}`));
  for (const fact of [SOURCE, 'actions/runs/42', '1,234 tests passed and 6 skipped', '1,234,567 bytes', 'b'.repeat(64),
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'desktop-v1.2.0/release-manifest.json']) assert.ok(content.includes(fact), fact);
  assert.doesNotMatch(content, /IDENTITY-NOT-FOR-NOTES/);
  assert.deepEqual(inspectPublicText(content, 'desktop/VALIDATION.md'), []);
});

test('the next release moves the previous notes unchanged to the top of the history', t => {
  const { root, file } = fixture(t);
  writeFileSync(file, notes(root, '1.2.0').content);
  const first = readFileSync(file, 'utf8').slice(BEFORE.length + START.length + 1, -(END.length + AFTER.length + 1));
  const again = notes(root, '1.2.0');
  assert.equal(again.changed, false);
  const { content } = notes(root, '1.3.0');
  assert.ok(content.startsWith(`${BEFORE}${START}\n## Mac release 1.3.0 `));
  assert.ok(content.endsWith(`${END}\n\n${first}${AFTER}`));
  assert.equal(content.split('## Mac release 1.2.0 ').length, 2);
  writeFileSync(file, content);
  assert.throws(() => notes(root, '1.2.0'), /already records 1\.2\.0 in its history/);
  assert.throws(() => notes(root, '1.2.5'), /already records the newer release 1\.3\.0/);
});

test('notes without readable test totals leave them out', t => {
  const { root } = fixture(t);
  for (const log of [null, 'nothing here', text => text + text, text => text.replace('fail 0', 'fail 1')]) {
    const { content, totals } = notes(root, '1.2.0', { log });
    assert.equal(totals, null);
    assert.doesNotMatch(content, /tests passed/);
    assert.match(content, /passed for source\n`a{40}`\.\n/);
  }
});

test('an unfinished or inconsistent release gets no notes', t => {
  const { root } = fixture(t);
  const cases = [
    [{ runs: [] }, /no successful Publish run/],
    [{ runs: runs => [{ ...runs[0], head_branch: 'v9.9.9' }] }, /no successful Publish run/],
    [{ manifest: value => ({ ...value, sourceCommit: 'c'.repeat(40) }) }, /does not match the exact version/],
    [{ manifest: value => ({ ...value, sha256: 'c'.repeat(64) }) }, /does not match v1\.2\.0 and its manifest/],
    [{ release: value => ({ ...value, isDraft: true }) }, /does not match v1\.2\.0/],
    [{ release: value => ({ ...value, targetCommitish: 'c'.repeat(40) }) }, /does not match v1\.2\.0/],
    [{ manifest: value => ({ ...value, submissions: value.submissions.map(item => ({ ...item, id: 'x' })) }) }, /record of 1\.2\.0 is incomplete/],
  ];
  for (const [change, message] of cases) assert.throws(() => notes(root, '1.2.0', change), message);
  assert.throws(() => notes(root, '1.2.0', {}, () => ({ newVersion: '1.2.0' })), /not finished; run `npm run release:resume`/);
  assert.throws(() => notes(root, undefined), /usage/);
  writeFileSync(path.join(root, 'desktop/VALIDATION.md'), 'no markers');
  assert.throws(() => notes(root, '1.2.0'), /Missing unique release-version markers/);
});

// A checkout on main whose origin is a bare repository beside it.
function checkout(t) {
  const { root, file } = fixture(t), remote = mkdtempSync(path.join(os.tmpdir(), 'runlist-release-remote-'));
  t.after(() => rmSync(remote, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', remote);
  git('add', '-A'); git('commit', '-qm', 'start'); git('push', '-q', 'origin', 'main');
  const github120 = github('1.2.0');
  const exec = (command, args, options) => (command === 'git' && args[1] !== '--verify' ? execFileSync(command, args, options) : github120(command, args));
  return { root, file, git, remote, publish: () => publishValidationNotes(root, '1.2.0', { exec, readIntent: () => null, retryMs: 1 }) };
}

test('a finished release commits its notes alone and pushes them', t => {
  const { root, git, publish } = checkout(t);
  writeFileSync(path.join(root, 'mine.txt'), 'not yours'); git('add', 'mine.txt');
  const { commit, pushError } = publish();
  assert.equal(pushError, undefined);
  assert.equal(git('ls-remote', 'origin', 'refs/heads/main').split('\t')[0], commit);
  assert.equal(git('log', '-1', '--format=%s', '--name-only'), 'Record the 1.2.0 release\n\ndesktop/VALIDATION.md');
  assert.equal(git('status', '--porcelain'), 'A  mine.txt');
  assert.equal(publish().changed, false, 'a resumed release records nothing twice');
});

test('notes never carry unpushed commits along, or land on another branch or over an edit', t => {
  const { root, file, git, publish } = checkout(t), original = readFileSync(file, 'utf8'), pushed = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'unpushed');
  assert.throws(publish, /commits that are not on origin\/main/);
  git('push', '-q', 'origin', 'main');
  git('switch', '-qc', 'other');
  assert.throws(publish, /must be on main/);
  git('switch', '-q', 'main');
  writeFileSync(file, `${original}edit`);
  assert.throws(publish, /changes of its own/);
  assert.equal(readFileSync(file, 'utf8'), `${original}edit`);
  assert.notEqual(git('rev-parse', 'HEAD'), pushed);
  assert.equal(git('log', '--format=%s', '-1'), 'unpushed');
});

test('a refused commit leaves a clean checkout, and a refused push keeps the commit', { skip: process.platform === 'win32' && 'release automation is POSIX-only' }, t => {
  const { root, git, remote, publish } = checkout(t);
  const hook = (folder, name) => { mkdirSync(folder, { recursive: true }); writeFileSync(path.join(folder, name), '#!/bin/sh\nexit 1\n'); chmodSync(path.join(folder, name), 0o755); return path.join(folder, name); };
  const refuse = hook(path.join(root, '.git/hooks'), 'pre-commit');
  assert.throws(publish);
  assert.equal(git('status', '--porcelain'), '');
  rmSync(refuse);
  hook(path.join(remote, 'hooks'), 'pre-receive');
  const { commit, pushError } = publish();
  assert.ok(pushError);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('status', '--porcelain'), '');
});
