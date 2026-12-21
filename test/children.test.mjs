import { describe, it, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, ok, match, doesNotMatch } from 'node:assert';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let tmpDir;

function run(args) {
  return spawnSync('node', [BIN, ...args], {
    cwd: tmpDir,
    encoding: 'utf8',
    env: { ...process.env, DOTMD_SESSION_ID: 'children-test-session', NO_COLOR: '1' },
  });
}

function daysAgo(n) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

function setup() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-children-'));
  spawnSync('git', ['init', '-q'], { cwd: tmpDir });
  mkdirSync(path.join(tmpDir, 'docs', 'plans', 'archived'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), `export const root = 'docs';\n`);
  return path.join(tmpDir, 'docs', 'plans');
}

function plan(dir, slug, { status = 'planned', parent = null, updated = daysAgo(0), next = null, extra = '', body = '' } = {}) {
  const lines = ['type: plan', `status: ${status}`, `title: ${slug}`, `updated: ${updated}`];
  if (parent) lines.push(`parent_plan: ${parent}`);
  if (next) lines.push(`next_step: ${next}`);
  if (extra) lines.push(extra);
  writeFileSync(path.join(dir, `${slug}.md`), `---\n${lines.join('\n')}\n---\n# ${slug}\n${body}`);
}

const read = (dir, slug) => readFileSync(path.join(dir, `${slug}.md`), 'utf8');

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('runlist children <plan>', () => {
  it('lists the plans whose parent_plan names it, by status then age', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'old-planned', { parent: 'lead.md', updated: daysAgo(9) });
    plan(dir, 'new-planned', { parent: 'lead.md', updated: daysAgo(1), next: 'Write the first page.' });
    plan(dir, 'working', { status: 'active', parent: 'lead.md', updated: daysAgo(4) });
    plan(dir, 'stranger', { status: 'active' });
    const r = run(['children', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    const order = ['working', 'new-planned', 'old-planned'].map(s => r.stdout.indexOf(`docs/plans/${s}.md`));
    ok(order.every(i => i > -1) && order[0] < order[1] && order[1] < order[2], r.stdout);
    match(r.stdout, /\(3 by parent_plan\)/);
    match(r.stdout, /new-planned\.md  1d  Write the first page\./);
    doesNotMatch(r.stdout, /stranger/);
  });

  it('answers to child as well, and no longer to runlist', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'kid', { parent: 'lead.md' });
    const r = run(['child', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /docs\/plans\/kid\.md/);
    strictEqual(run(['runlist', 'lead']).status, 1);
  });

  it('puts the hub list first, in its order, then parent_plan children it does not rank', () => {
    const dir = setup();
    plan(dir, 'hub', { status: 'active', extra: 'runlist:\n  - second.md\n  - first.md' });
    plan(dir, 'first', { parent: 'hub.md' });
    plan(dir, 'second', { parent: 'hub.md' });
    plan(dir, 'filed-only', { status: 'active', parent: 'hub.md' });
    const r = run(['children', 'hub']);
    strictEqual(r.status, 0, r.stderr);
    const at = s => r.stdout.indexOf(`docs/plans/${s}.md`);
    ok(at('second') < at('first') && at('first') < at('filed-only'), r.stdout);
    strictEqual(r.stdout.split('docs/plans/first.md').length, 2, 'a ranked child is listed once');
    match(r.stdout, /1 by parent_plan, after the ranked ones/);
  });

  it('keeps ranking and related links separate from ownership in both directions', () => {
    const dir = setup();
    plan(dir, 'area', { extra: 'hub: [owned.md, borrowed.md, "> loose.md", done.md, missing.md]\nrelated_plans: [peer.md]' });
    plan(dir, 'portfolio', { body: '## Order of operations\n\n1. [Owned](owned.md)\n2. [Borrowed](borrowed.md)\n' });
    plan(dir, 'owned', { parent: 'area.md', extra: 'related_plans: [area.md, portfolio.md]' });
    plan(dir, 'borrowed', { parent: 'portfolio.md' });
    plan(dir, 'loose');
    plan(dir, 'peer');
    plan(dir, 'done', { parent: 'area.md', status: 'archived' });
    const paths = (command, slug) => JSON.parse(run([command, slug, '--json']).stdout).children.map(c => c.path);
    deepStrictEqual(paths('children', 'area'), ['docs/plans/owned.md']);
    deepStrictEqual(paths('child', 'portfolio'), ['docs/plans/borrowed.md']);
    doesNotMatch(run(['children', 'area']).stdout, /borrowed|loose|peer|done|missing/);
    const all = paths('hub', 'area');
    ok(all.includes('docs/plans/peer.md'));
    ok(all.includes('docs/plans/loose.md'));
    ok(paths('hub', 'portfolio').includes('docs/plans/owned.md'));
    const check = run(['check', '--verbose']);
    match(check.stdout + check.stderr, /already has .*parent_plan: docs\/plans\/portfolio\.md.*related_plans/);
    const pickup = run(['use', 'owned']);
    strictEqual(pickup.status, 0, pickup.stderr);
    match(pickup.stdout, /↑ parent docs\/plans\/area.md/);
    doesNotMatch(pickup.stdout, /↔ docs\/plans\/area.md/);
    match(pickup.stdout, /↔ docs\/plans\/portfolio.md/);
  });

  it('flags multiple declarations without silently choosing the first owner or dropping links', () => {
    const dir = setup();
    plan(dir, 'lead');
    plan(dir, 'peer');
    plan(dir, 'flow', { parent: '[lead.md, peer.md]' });
    plan(dir, 'block', { extra: 'parent_plan:\n  - lead.md\n  - peer.md' });
    plan(dir, 'duplicate', { parent: 'lead.md', extra: 'parent_plan: peer.md' });
    const check = run(['check']);
    strictEqual(check.status, 1);
    match(check.stdout + check.stderr, /one parent.*related_plans/);
    deepStrictEqual(JSON.parse(run(['children', 'lead', '--json']).stdout).children, []);
    for (const slug of ['flow', 'block', 'duplicate']) {
      const show = run(['show', slug, '--card']);
      match(show.stdout, /one parent.*related_plans/);
      doesNotMatch(show.stdout, /^parent_plan:/m);
      const before = read(dir, slug);
      strictEqual(run(['parent', slug, 'peer']).status, 1);
      strictEqual(read(dir, slug), before);
    }
  });

  it('leaves archived children out', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'done', { status: 'archived', parent: 'lead.md' });
    const r = run(['children', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /no children/);
  });

  it('next starts the first parent_plan child a session can pick up', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'stuck', { status: 'blocked', parent: 'lead.md' });
    plan(dir, 'ready', { parent: 'lead.md' });
    const r = run(['lists', 'next', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /ready/);
    doesNotMatch(read(dir, 'stuck'), /status: in-session/);
  });

  it('next passes over a child another session holds', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'held', { parent: 'lead.md' });
    plan(dir, 'free', { parent: 'lead.md' });
    const other = spawnSync('node', [BIN, 'use', 'held'], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, DOTMD_SESSION_ID: 'another-session', NO_COLOR: '1' } });
    strictEqual(other.status, 0, other.stderr);
    const r = run(['lists', 'next', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /in-session: docs\/plans\/free\.md/);
    match(read(dir, 'free'), /^status: in-session$/m);
  });

  it('points add on a plan with no runlist array at runlist parent', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'kid');
    const r = run(['lists', 'remove', 'lead', 'kid']);
    strictEqual(r.status, 1);
    match(r.stderr, /use `runlist parent <plan> docs\/plans\/lead\.md`/);
  });

  it('`runlist help children` and `runlist help child` print the same page', () => {
    setup();
    const a = run(['help', 'children']);
    const b = run(['help', 'child']);
    strictEqual(a.status, 0, a.stderr);
    match(a.stdout, /runlist children <plan>/);
    strictEqual(a.stdout, b.stdout);
  });
});

describe('runlist show <plan> lists its children', () => {
  it('prints each child with status, age and next step', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'kid', { parent: 'lead.md', updated: daysAgo(3), next: 'Draw the screen.' });
    const r = run(['show', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /Children \(1\):\n  kid  \[planned\]  3d  Draw the screen\./);
  });

  it('prints no children line for a plan with none', () => {
    const dir = setup();
    plan(dir, 'alone', { status: 'active' });
    const r = run(['show', 'alone']);
    doesNotMatch(r.stdout, /Children/);
  });
});

describe('runlist plans --tree', () => {
  it('nests children under lead plans and lists plans with no parent last', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'kid', { parent: 'lead.md' });
    plan(dir, 'grandkid', { parent: 'kid.md' });
    plan(dir, 'loner', { status: 'active' });
    plan(dir, 'lost', { parent: 'gone.md' });
    const r = run(['plans', '--tree']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /Plans by parent \(1 lead plans, 2 children\)/);
    match(r.stdout, /\n  lead  \[active\].*1 child\n    kid  \[planned\].*1 child\n      grandkid  \[planned\]/);
    match(r.stdout, /Parent not a live plan \(1\)\n  lost .*parent: docs\/plans\/gone\.md/);
    match(r.stdout, /No parent \(1\)\n  loner/);
  });
});

describe('runlist parent', () => {
  it('sets, keeps and clears parent_plan with a path relative to the child', () => {
    const dir = setup();
    mkdirSync(path.join(dir, 'sub'));
    plan(dir, 'lead', { status: 'active' });
    plan(path.join(dir, 'sub'), 'kid', { updated: '2026-01-01' });
    let r = run(['parent', 'kid', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /docs\/plans\/sub\/kid\.md is under docs\/plans\/lead\.md/);
    match(read(path.join(dir, 'sub'), 'kid'), /^parent_plan: \.\.\/lead\.md$/m);
    doesNotMatch(read(path.join(dir, 'sub'), 'kid'), /updated: 2026-01-01/);

    r = run(['parent', 'kid', 'lead']);
    match(r.stdout, /already under docs\/plans\/lead\.md; nothing changed/);

    r = run(['parent', 'kid', '--clear']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /has no parent now \(was \.\.\/lead\.md\)/);
    match(read(path.join(dir, 'sub'), 'kid'), /^parent_plan:$/m);
  });

  it('writes nothing on --dry-run', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'kid');
    const before = read(dir, 'kid');
    const r = run(['parent', 'kid', 'lead', '--dry-run']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /\[dry-run\]/);
    strictEqual(read(dir, 'kid'), before);
  });

  it('refuses a loop, itself, and a parent that is not a plan', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    plan(dir, 'kid', { parent: 'lead.md' });
    writeFileSync(path.join(tmpDir, 'docs', 'guide.md'), '---\ntype: doc\nstatus: active\ntitle: Guide\n---\n# Guide\n');
    let r = run(['parent', 'lead', 'kid']);
    strictEqual(r.status, 1);
    match(r.stderr, /would make a loop/);
    r = run(['parent', 'lead', 'lead']);
    strictEqual(r.status, 1);
    match(r.stderr, /cannot be its own parent/);
    r = run(['parent', 'kid', 'docs/guide.md']);
    strictEqual(r.status, 1);
    match(r.stderr, /is a doc, not a plan/);
  });
});

describe('runlist new plan --parent', () => {
  it('writes parent_plan on the new plan', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    const r = run(['new', 'plan', 'kid', '--parent', 'lead']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /Under docs\/plans\/lead\.md/);
    match(read(dir, 'kid'), /^parent_plan: lead\.md$/m);
    strictEqual(read(dir, 'kid').match(/^parent_plan:/gm).length, 1);
  });

  it('rejects conflicting parents and recognizes a single parent supplied by the draft', () => {
    const dir = setup();
    plan(dir, 'lead');
    plan(dir, 'peer');
    const draft = fields => `---\n${fields}\nrelated_plans: [lead.md, peer.md]\n---\n# Kid\n`;
    for (const args of [
      ['--parent', 'lead', '--parent', 'peer'],
      ['--body', draft('parent_plan: [lead.md, peer.md]')],
      ['--body', draft('parent_plan: lead.md\nparent_plan: peer.md')],
      ['--body', draft('parent_plan: lead.md'), '--parent', 'peer'],
    ]) {
      const r = run(['new', 'plan', 'kid', ...args]);
      strictEqual(r.status, 1, r.stdout);
      match(r.stderr, /one parent.*related_plans/);
      ok(!existsSync(path.join(dir, 'kid.md')));
    }
    const r = run(['new', 'plan', 'kid', '--body', draft('parent_plan: lead.md')]);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /Under docs\/plans\/lead\.md/);
    match(read(dir, 'kid'), /related_plans:[^]*peer\.md/);
  });

  it('says so when a new plan has no parent', () => {
    setup();
    const r = run(['new', 'plan', 'loose']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /No parent\. Put it under its lead plan with `runlist parent docs\/plans\/loose\.md <plan>`/);
  });

  it('refuses --parent on a type other than plan', () => {
    const dir = setup();
    plan(dir, 'lead', { status: 'active' });
    const r = run(['new', 'doc', 'notes', '--parent', 'lead']);
    strictEqual(r.status, 1);
    match(r.stderr, /--parent only applies to plans/);
  });
});
