import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// What somebody meets the first time, before they know any of the names.
const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let root, home;
beforeEach(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'runlist-first-')));
  [root, home] = [path.join(base, 'project'), path.join(base, 'home')];
  mkdirSync(root); mkdirSync(home);
  git(root);
  put('README.md', '# Shop\n');
});
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }));

const git = cwd => spawnSync('git', ['init', '-q'], { cwd });
const put = (name, text) => { const file = path.join(root, name); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); return file; };
const at = name => path.join(root, name);
const cli = (args, cwd = root, env = {}) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8',
  env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', CLAUDE_CODE_SESSION_ID: 'first', ...env } });
const ok = (...args) => { const result = cli(...args); assert.equal(result.status, 0, result.stdout + result.stderr); return result; };

test('runlist alone says what it is for, until there is something to list', () => {
  const start = ok([]);
  assert.match(start.stdout, /save where you are, pick it up in your next session/);
  assert.doesNotMatch(start.stdout + start.stderr, /Untagged|No runlist config/);
  put('docs/plans/a.md', '---\ntype: plan\nstatus: active\n---\n# A\n');
  const listed = ok([]);
  assert.match(listed.stdout, /plans\/a\.md|\bA\b/);
  assert.match(listed.stderr, /No runlist config found/);
});

test('save, handoff, resume and pickup do what they say', () => {
  assert.match(cli(['resume']).stderr, /nothing is saved in this project yet/);
  put('draft.md', 'Next: add the retry.\n');
  assert.match(ok(['save', 'login', '@draft.md']).stderr, /Saved your place: login/);
  assert.match(ok(['resume']).stdout, /add the retry/);
  ok(['handoff', 'login', '--message', 'Next: test it.']);
  assert.match(ok(['pickup']).stdout, /test it/);
  assert.match(ok(['save', '--help']).stdout, /runlist baton/);
});

test('a project\'s own preset keeps its name', () => {
  put('docs/a.md', '---\ntype: doc\nstatus: active\n---\n# Alpha\n');
  put('runlist.config.mjs', "export const root = 'docs';\nexport const presets = { resume: ['--type', 'doc'] };\n");
  assert.match(ok(['resume']).stdout, /Alpha|a\.md/);
});

test('a file name without its @ is refused, and nothing is saved over', () => {
  put('draft.md', 'Next: add the retry.\n');
  put('notes', 'More.\n');
  ok(['baton', 'login', '@draft.md']);
  const before = readFileSync(at('docs/prompts/resume-login.md'), 'utf8');
  for (const [args, retry] of [
    [['baton', 'login', 'draft.md'], 'runlist baton login @draft.md'],
    [['baton', 'login', 'notes', '--dry-run'], 'runlist baton login @notes'],
    [['baton', 'login', 'missing.md'], 'runlist baton login @missing.md'],
    [['new', 'prompt', 'later', 'draft.md'], 'runlist new prompt later @draft.md'],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /is a file name, not the text to save/);
    assert.ok(result.stderr.includes(retry), result.stderr);
  }
  assert.equal(readFileSync(at('docs/prompts/resume-login.md'), 'utf8'), before);
  assert.equal(existsSync(at('docs/prompts/archived')), false);
  ok(['baton', 'login', 'read draft.md first']);
  ok(['baton', 'login', '--message', 'draft.md']);
});

test('a name used twice shows the newest, and says where the earlier one is', () => {
  for (const [slug, text] of [['w', 'ONE'], ['w', 'TWO'], ['w-2', 'OTHER']]) { ok(['baton', slug, '--message', text]); ok(['use']); }
  const shown = ok(['prompts', 'show', 'resume-w']);
  assert.match(shown.stdout, /TWO/);
  assert.match(shown.stderr, /2 archived prompts were saved as resume-w; this is the newest\. Earlier: docs\/prompts\/archived\/resume-w\.md/);
  assert.match(ok(['prompts', 'show', 'docs/prompts/archived/resume-w.md']).stdout, /ONE/, 'a path is that file');
  assert.match(cli(['use']).stderr, /No saved handoff is waiting\.\nThe last one is in the archive\. To read it again: runlist prompts show docs\/prompts\/archived\/resume-w/);
  ok(['baton', 'w', '--message', 'LIVE']);
  assert.match(ok(['prompts', 'show', 'resume-w']).stdout, /LIVE/, 'a waiting one comes first');
});

test('planning set up from a subfolder sets up the project', () => {
  mkdirSync(at('packages/api'), { recursive: true });
  const preview = ok(['setup', '--dry-run'], at('packages/api'));
  assert.match(preview.stdout, /Setting up the whole project, at /);
  assert.equal(existsSync(at('runlist.config.mjs')), false);
  ok(['setup', '--yes'], at('packages/api'));
  assert.equal(existsSync(at('docs/docs.md')), true);
  assert.equal(existsSync(at('packages/api/runlist.config.mjs')), false);
  assert.equal(existsSync(at('packages/api/docs')), false);
  ok(['check'], at('packages/api'));
});

test('init from a subfolder does the same', () => {
  mkdirSync(at('packages/api'), { recursive: true });
  assert.match(ok(['init'], at('packages/api')).stdout, /Setting up the whole project/);
  assert.equal(existsSync(at('runlist.config.mjs')), true);
  assert.equal(existsSync(at('packages/api/runlist.config.mjs')), false);
});

test('setup never takes a home folder kept in Git for the project', () => {
  git(home);
  const folder = path.join(home, 'shop');
  mkdirSync(folder);
  const result = cli(['setup', '--yes'], folder);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /the one around it is your home folder\. Run `git init` here first/);
  assert.equal(existsSync(path.join(home, 'runlist.config.mjs')) || existsSync(path.join(folder, 'runlist.config.mjs')), false);
});
