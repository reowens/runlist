import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { runSetup } from '../src/setup.mjs';
import { plainFolderAnchor } from '../src/setup-handoffs.mjs';

const bin = path.resolve(import.meta.dirname, '../bin/runlist.mjs');
let top, repo, home;
beforeEach(() => {
  top = mkdtempSync(path.join(os.tmpdir(), 'runlist-setup-handoffs-'));
  repo = path.join(top, 'project');
  home = path.join(top, 'home');
  mkdirSync(repo); mkdirSync(home);
  writeFileSync(path.join(home, 'draft.md'), 'Next: compare the synthetic fields.\n');
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

const at = (...parts) => path.join(repo, ...parts);
const git = (folder = repo) => assert.equal(spawnSync('git', ['init', '-q', folder]).status, 0);
const draft = () => `@${path.join(home, 'draft.md')}`;
const cli = (args, { cwd = repo, session = 'one', extra = {} } = {}) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', timeout: 60000,
  env: { ...process.env, RUNLIST_SESSION_ID: session, HOME: home, USERPROFILE: home, NO_COLOR: '1', FORCE_COLOR: '0', ...extra } });
function ok(args, opts) {
  const result = cli(args, opts);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}
function snapshot(directory = repo) {
  return readdirSync(directory, { withFileTypes: true }).filter(entry => !['.git', '.runlist'].includes(entry.name)).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? [[file, 'dir'], ...snapshot(file)] : [[file, readFileSync(file, 'utf8')]];
  });
}
async function ask(answers) {
  let output = '';
  const questions = [];
  const report = await runSetup([], await resolveConfig(repo), { cwd: repo, interactive: true, out: { write(chunk) { output += chunk; } },
    ask: async question => { questions.push(question); return answers.shift() ?? null; } });
  return { report, output, questions };
}

describe('runlist setup --handoffs', () => {
  for (const [name, prepare] of [['a Git repository', () => git()], ['a folder without Git', () => {}]]) {
    it(`sets up ${name} with no plans and no index, and a save then works from a folder below`, () => {
      prepare();
      const before = snapshot();
      assert.match(ok(['setup', '--handoffs']).stdout, /Preview only/);
      assert.deepEqual(snapshot(), before);
      const report = JSON.parse(ok(['setup', '--handoffs', '--yes', '--json']).stdout);
      assert.equal(report.status, 'completed');
      assert.deepEqual(readdirSync(repo).filter(entry => !entry.startsWith('.')).sort(), ['docs', 'runlist.config.mjs']);
      assert.deepEqual(readdirSync(at('docs')), ['prompts']);
      mkdirSync(at('src'));
      assert.match(readFileSync(at('runlist.config.mjs'), 'utf8'), /^export const maxPrompts = 1;$/m);
      assert.match(ok(['baton', 'fields', draft()], { cwd: at('src') }).stderr, /Saved your place: fields\nNext time, say "pick up where we left off" in this folder\./);
      assert.ok(existsSync(at('docs/prompts/resume-fields.md')));
      assert.match(ok(['setup', '--handoffs', '--yes']).stdout, /already saves handoffs only/);
    });
  }

  it('sets up the top of the Git repository from a folder inside it', () => {
    git();
    mkdirSync(at('src'));
    ok(['setup', '--handoffs', '--yes'], { cwd: at('src') });
    assert.ok(existsSync(at('runlist.config.mjs')) && !existsSync(at('src/runlist.config.mjs')));
  });

  it('refuses a home folder, one that holds it, a whole disk, and a folder of projects, writing nothing', () => {
    mkdirSync(at('many/app'), { recursive: true });
    git(at('many/app'));
    const before = snapshot();
    assert.match(cli(['setup', '--handoffs', '--yes']).stdout, /many\/app is a Git repository/);
    assert.match(cli(['setup', '--handoffs', '--yes'], { cwd: home }).stdout, /holds your home folder/);
    assert.match(cli(['setup', '--handoffs', '--yes'], { cwd: top }).stdout, /holds your home folder/);
    assert.match(plainFolderAnchor(path.parse(top).root, { home }).refusal, /whole disk/);
    assert.deepEqual(snapshot(), before);
    assert.ok(!existsSync(path.join(home, 'runlist.config.mjs')) && !existsSync(path.join(top, 'runlist.config.mjs')));
  });

  it('refuses planning choices, and both purposes at once', () => {
    git();
    assert.match(cli(['setup', '--handoffs', '--docs-root', 'notes', '--yes']).stdout, /--docs-root belongs to planning/);
    assert.match(cli(['setup', '--handoffs', '--planning', '--yes']).stdout, /not both/);
    assert.ok(!existsSync(at('runlist.config.mjs')));
  });

  it('keeps the prompt tracking chosen for a new project', () => {
    git();
    ok(['setup', '--handoffs', '--prompt-tracking', 'tracked', '--yes']);
    assert.match(readFileSync(at('runlist.config.mjs'), 'utf8'), /promptTracking = 'tracked'/);
  });
});

describe('runlist setup asks what it is for', () => {
  it('1 saves handoffs only, after a preview is confirmed', async () => {
    git();
    const { report, questions } = await ask(['1', '', 'yes']);
    assert.equal(report.status, 'completed', JSON.stringify(report.failed));
    assert.match(questions[0], /1 {2}Save my place between sessions\n {2}2 {2}Save my place and manage plans/);
    assert.ok(existsSync(at('docs/prompts')) && !existsSync(at('docs/plans')));
  });

  it('changes nothing when the preview is not confirmed or the answer is neither', async () => {
    git();
    const before = snapshot();
    assert.equal((await ask(['1', '', 'no'])).report.status, 'cancelled');
    assert.equal((await ask(['3'])).report.status, 'failed');
    assert.deepEqual(snapshot(), before);
    process.exitCode = 0;
  });

  it('without a terminal, setup still means planning and names --handoffs', () => {
    git();
    assert.match(ok(['setup']).stdout, /runlist setup --handoffs/);
    ok(['setup', '--yes']);
    assert.ok(existsSync(at('docs/plans')));
  });
});

describe('moving between planning and handoffs only', () => {
  it('keeps the saved handoff and every plan, there and back', () => {
    git();
    ok(['baton', 'fields', draft()]);
    ok(['setup', '--planning', '--yes']);
    assert.doesNotMatch(readFileSync(at('runlist.config.mjs'), 'utf8'), /handoffs = |One saved handoff/, 'the earlier line has no meaning beside plans');
    ok(['new', 'plan', 'demo']);
    const plan = readFileSync(at('docs/plans/demo.md'), 'utf8');
    assert.match(ok(['setup', '--handoffs']).stdout, /1 plan stays on disk/);
    ok(['setup', '--handoffs', '--yes']);
    assert.match(ok(['plans']).stdout, /Planning is off/);
    assert.match(ok(['prompts']).stdout, /resume-fields/);
    assert.equal(readFileSync(at('docs/plans/demo.md'), 'utf8'), plan);
    ok(['setup', '--planning', '--yes']);
    assert.match(ok(['plans']).stdout, /demo/);
  });

  it('works from the config a fresh planning setup writes', () => {
    git();
    ok(['setup', '--yes']);
    ok(['setup', '--handoffs', '--yes']);
    ok(['baton', 'fields', draft()]);
    assert.ok(existsSync(at('docs/prompts/resume-fields.md')));
  });

  it('refuses while a plan is being worked on, and keeps every handoff where no limit is set', () => {
    git();
    ok(['setup', '--yes']);
    ok(['new', 'plan', 'demo']);
    ok(['use', 'docs/plans/demo.md']);
    const config = readFileSync(at('runlist.config.mjs'), 'utf8');
    assert.match(cli(['setup', '--handoffs', '--yes']).stdout, /being worked on:\n {2}docs\/plans\/demo\.md/);
    assert.equal(readFileSync(at('runlist.config.mjs'), 'utf8'), config);
    ok(['baton', 'docs/plans/demo.md', draft()]);
    ok(['baton', 'header', draft()]);
    ok(['setup', '--handoffs', '--yes']);
    assert.match(readFileSync(at('runlist.config.mjs'), 'utf8'), /mode = 'handoffs'/);
    assert.doesNotMatch(readFileSync(at('runlist.config.mjs'), 'utf8'), /maxPrompts/);
    for (const name of ['demo', 'header']) assert.ok(existsSync(at(`docs/prompts/resume-${name}.md`)), name);
  });

  it('never rewrites a config with settings of its own; it prints the lines to set', () => {
    git();
    ok(['setup', '--yes']);
    const generated = readFileSync(at('runlist.config.mjs'), 'utf8');
    for (const own of ['export const limits = { planLines: 400 };', '// Keep the root here: the synthetic exporter reads it.', '/* synthetic note */']) {
      const config = `${generated}${own}\n`;
      writeFileSync(at('runlist.config.mjs'), config);
      const result = cli(['setup', '--handoffs', '--yes']);
      assert.equal(result.status, 1, own);
      assert.match(result.stdout, /has settings of its own[\s\S]*export const mode = 'handoffs';/);
      assert.equal(readFileSync(at('runlist.config.mjs'), 'utf8'), config);
    }
  });
});
