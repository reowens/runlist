import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const bin = path.resolve(import.meta.dirname, '../bin/runlist.mjs');
const PLANS = "export const mode = 'plans';\nexport const root = 'docs';\nexport const promptTracking = 'untracked';\n";
let repo, home;

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), 'runlist-limit-'));
  home = mkdtempSync(path.join(os.tmpdir(), 'runlist-limit-home-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  config('export const maxPrompts = 1;\n');
  mkdirSync(path.join(repo, 'docs/plans'), { recursive: true });
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const at = file => path.join(repo, file);
const read = file => readFileSync(at(file), 'utf8');
const config = extra => writeFileSync(at('runlist.config.mjs'), PLANS + extra);
function env(session, extra = {}) {
  const base = { ...process.env, RUNLIST_SESSION_ID: session, HOME: home, USERPROFILE: home, NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
  for (const name of ['CLAUDE_PID', 'OPENCODE_PID', 'DOTMD_SESSION_PID', 'RUNLIST_SESSION_PID', 'RUNLIST_PARENT_PROMPT']) if (!(name in extra)) delete base[name];
  return base;
}
const cli = (args, { session = 'one', extra } = {}) => spawnSync(process.execPath, [bin, ...args], { cwd: repo, encoding: 'utf8', timeout: 30000, env: env(session, extra) });
function ok(args, opts) {
  const result = cli(args, opts);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}
function draft(text) {
  const file = path.join(home, `${text.replace(/\W+/g, '-')}.md`);
  writeFileSync(file, `${text}\n`);
  return `@${file}`;
}
function names(directory) {
  return existsSync(at(directory)) ? readdirSync(at(directory), { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name.replace(/\.md$/, '')).sort() : [];
}
const waiting = () => names('docs/prompts');
const archived = () => names('docs/prompts/archived');
function prompt(name, day, status = 'pending') {
  mkdirSync(at('docs/prompts'), { recursive: true });
  const when = `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`;
  writeFileSync(at(`docs/prompts/${name}.md`), `---\ntype: prompt\nstatus: ${status}\ncreated: ${when}\nupdated: ${when}\n---\n\n${name}\n`);
}
function plan(name) {
  writeFileSync(at(`docs/plans/${name}.md`), `---\ntype: plan\nstatus: active\ntitle: ${name}\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\nnext_step: Start ${name}.\n---\n\n# ${name}\n\n## Phases\n\n- [ ] one\n`);
}

describe('maxPrompts in a project that uses plans', () => {
  it('1: handing off a second plan archives the first plan\'s prompt, and both plans are released', () => {
    plan('header'); plan('footer');
    ok(['use', 'docs/plans/header.md']);
    ok(['baton', draft('Next: header')]);
    assert.deepEqual(waiting(), ['resume-header']);
    ok(['use', 'docs/plans/footer.md'], { session: 'two' });
    const second = JSON.parse(ok(['baton', draft('Next: footer'), '--json'], { session: 'two' }).stdout);
    assert.deepEqual(second.maxPrompts, { limit: 1, archived: { from: 'docs/prompts/resume-header.md', to: 'docs/prompts/archived/resume-header.md' }, over: 0 });
    assert.ok(second.sessionFiles.includes('docs/prompts/archived/resume-header.md'));
    assert.deepEqual([waiting(), archived()], [['resume-footer'], ['resume-header']]);
    for (const name of ['header', 'footer']) assert.match(read(`docs/plans/${name}.md`), /^status: active$/m);
    // The archived prompt's plan can still be confirmed.
    ok(['baton', '--done', 'docs/plans/header.md', '--next-step', 'Finish the header.']);
    assert.match(read('docs/plans/header.md'), /Finish the header/);
  });

  it('3: a fourth save archives only the oldest and says so; a preview changes nothing', () => {
    config('export const maxPrompts = 3;\n');
    prompt('resume-a', 1); prompt('resume-b', 2); prompt('resume-c', 3);
    assert.match(ok(['baton', 'fourth', draft('Next: d'), '--dry-run']).stderr, /keeps 3 saved prompts, so the oldest would be archived: docs\/prompts\/resume-a\.md/);
    assert.deepEqual(waiting(), ['resume-a', 'resume-b', 'resume-c']);
    assert.match(ok(['baton', 'fourth', draft('Next: d')]).stderr, /keeps 3 saved prompts, so the oldest was archived: docs\/prompts\/archived\/resume-a\.md/);
    assert.deepEqual([waiting(), archived()], [['resume-b', 'resume-c', 'resume-fourth'], ['resume-a']]);
  });

  it('refreshing a waiting prompt takes no new place', () => {
    config('export const maxPrompts = 2;\n');
    prompt('resume-a', 1);
    ok(['baton', 'b', draft('Next: b')]);
    ok(['baton', 'b', draft('Next: b again'), '--replace']);
    assert.deepEqual(waiting(), ['resume-a', 'resume-b']);
  });

  it('held prompts and subagents\' handoffs are not counted or archived', () => {
    prompt('later', 1, 'held'); prompt('subagent-totals', 1);
    ok(['baton', 'a', draft('Next: a')]);
    ok(['baton', '--subagent', 'review', draft('Task: review'), '--parent', 'resume-a']);
    ok(['baton', 'b', draft('Next: b')]);
    assert.deepEqual(waiting(), ['later', 'resume-b', 'subagent-review', 'subagent-totals']);
  });

  it('new prompt follows the same limit', () => {
    ok(['new', 'prompt', 'first', draft('One')]);
    assert.match(ok(['new', 'prompt', 'second', draft('Two')]).stdout, /keeps 1 saved prompt, so the oldest was archived: docs\/prompts\/archived\/first\.md/);
    assert.deepEqual(waiting(), ['second']);
  });

  it('a prompt another open session saved stays, and the save still works', () => {
    const live = { RUNLIST_SESSION_PID: String(process.pid) };
    ok(['baton', 'a', draft('Next: a')], { session: 'one', extra: live });
    const second = ok(['baton', 'b', draft('Next: b')], { session: 'two' }).stderr;
    assert.match(second, /keeps 1 saved prompt, and 1 more is waiting\. To see which would be archived: runlist config set maxPrompts 1/);
    assert.deepEqual(waiting(), ['resume-a', 'resume-b']);
    // Once a session saves its own again, its own older one is the one to go.
    ok(['baton', 'c', draft('Next: c')], { session: 'one', extra: live });
    assert.ok(!waiting().includes('resume-a') && waiting().includes('resume-c'));
  });

  it('a save where many more wait archives one, not all of them', () => {
    for (let day = 1; day <= 5; day++) prompt(`resume-${day}`, day);
    assert.match(ok(['baton', 'new', draft('Next: new')]).stderr, /oldest was archived: [^\n]*resume-1\.md\n4 more are waiting than that/);
    assert.deepEqual(archived(), ['resume-1']);
  });

  it('without the setting every prompt is kept', () => {
    config('');
    for (const name of ['a', 'b', 'c']) assert.doesNotMatch(ok(['baton', name, draft(`Next: ${name}`)]).stderr, /This project keeps/);
    assert.equal(waiting().length, 3);
  });
});

describe('runlist config set maxPrompts', () => {
  it('shows what a lower limit would archive, and archives it only with --archive', () => {
    config('');
    for (let day = 1; day <= 4; day++) prompt(`resume-${day}`, day);
    prompt('later', 1, 'held');
    const refused = cli(['config', 'set', 'maxPrompts', '2']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Nothing changed: 4 saved prompts are waiting, and the limit would be 2\.\nThese stay, the newest:\n[^\n]*resume-4[^\n]*\n[^\n]*resume-3[^\n]*\nThese would be archived, not deleted:\n[^\n]*resume-1[^\n]*\n[^\n]*resume-2/);
    assert.equal(read('runlist.config.mjs'), PLANS);
    assert.match(ok(['config', 'set', 'maxPrompts', '2', '--archive', '--dry-run']).stdout, /Would set maxPrompts = 2\n\[dry-run\] Would archive: docs\/prompts\/resume-1\.md/);
    assert.equal(waiting().length, 5);
    assert.match(ok(['config', 'set', 'maxPrompts', '2', '--archive']).stdout, /Set maxPrompts = 2\nArchived: docs\/prompts\/resume-1\.md → docs\/prompts\/archived\/resume-1\.md/);
    assert.deepEqual([waiting(), archived()], [['later', 'resume-3', 'resume-4'], ['resume-1', 'resume-2']]);
    assert.equal(read('runlist.config.mjs'), `${PLANS}export const maxPrompts = 2;\n`);
  });

  it('changes and removes the limit, and refuses what is not a number', () => {
    for (const [value, line] of [['5', '5'], ['none', 'null'], ['1', '1']]) {
      ok(['config', 'set', 'maxPrompts', value]);
      assert.equal(read('runlist.config.mjs'), `${PLANS}export const maxPrompts = ${line};\n`);
    }
    const shown = JSON.parse(ok(['config', 'get', 'maxPrompts', '--json']).stdout);
    assert.deepEqual([shown.value, shown.source], [1, 'config']);
    for (const value of ['0', '-1', '1.5', 'many', '1e3']) assert.notEqual(cli(['config', 'set', 'maxPrompts', value]).status, 0, value);
    assert.notEqual(cli(['config', 'set', 'promptTracking', 'tracked', '--archive']).status, 0);
  });

  it('a value written by hand that is not one is named and ignored', () => {
    config("export const maxPrompts = 'one';\n");
    const checked = cli(['check']);
    assert.match(checked.stdout + checked.stderr, /maxPrompts must be a whole number from 1 up, or null for no limit; ignoring `one`/);
  });
});

describe('the limit and planning are separate settings', () => {
  it('turning planning on keeps the limit, and turning it off again does too', () => {
    rmSync(at('docs'), { recursive: true, force: true });
    rmSync(at('runlist.config.mjs'));
    ok(['baton', 'a', draft('Next: a')]);
    assert.match(read('runlist.config.mjs'), /^export const maxPrompts = 1;$/m);
    assert.match(ok(['setup', '--planning', '--yes']).stdout, /still at most 1 waiting/);
    assert.match(read('runlist.config.mjs'), /^export const mode = 'plans';$/m);
    assert.match(read('runlist.config.mjs'), /^export const maxPrompts = 1;$/m);
    ok(['baton', 'b', draft('Next: b')]);
    assert.deepEqual(waiting(), ['resume-b']);
    ok(['config', 'set', 'maxPrompts', '4']);
    ok(['setup', '--handoffs', '--yes']);
    assert.match(read('runlist.config.mjs'), /mode = 'handoffs'[\s\S]*^export const maxPrompts = 4;$/m);
    ok(['baton', 'c', draft('Next: c')]);
    assert.deepEqual(waiting(), ['resume-b', 'resume-c']);
  });

  it("an earlier config's handoffs line keeps its meaning, and becomes maxPrompts with planning", () => {
    const earlier = "export const mode = 'handoffs';\nexport const root = 'docs/prompts';\n// One saved handoff is kept: saving again archives the last. 'list' keeps each one.\nexport const handoffs = 'single';\n";
    writeFileSync(at('runlist.config.mjs'), earlier);
    ok(['baton', 'a', draft('Next: a')]);
    ok(['baton', 'b', draft('Next: b')]);
    assert.deepEqual(waiting(), ['resume-b']);
    ok(['setup', '--planning', '--yes']);
    assert.doesNotMatch(read('runlist.config.mjs'), /handoffs = |One saved handoff/);
    assert.match(read('runlist.config.mjs'), /^export const maxPrompts = 1;$/m);
    writeFileSync(at('runlist.config.mjs'), earlier);
    ok(['config', 'set', 'maxPrompts', 'none']);
    assert.doesNotMatch(read('runlist.config.mjs'), /handoffs = |One saved handoff/);
    ok(['baton', 'c', draft('Next: c')]);
    assert.deepEqual(waiting(), ['resume-b', 'resume-c']);
  });
});
