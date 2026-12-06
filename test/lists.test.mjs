import { describe, it, afterEach } from 'node:test';
import { deepStrictEqual, strictEqual, ok, match, doesNotMatch } from 'node:assert';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let tmpDir;

function run(args) {
  return spawnSync('node', [BIN, ...args], {
    cwd: tmpDir,
    encoding: 'utf8',
    env: { ...process.env, DOTMD_SESSION_ID: 'lists-test-session', NO_COLOR: '1', COLUMNS: '160' },
  });
}

function plan(slug, lines = []) {
  const fm = ['type: plan', 'status: planned', `title: ${slug}`, `updated: ${new Date().toISOString().slice(0, 10)}`, ...lines];
  writeFileSync(path.join(tmpDir, 'docs', 'plans', `${slug}.md`), `---\n${fm.join('\n')}\n---\n# ${slug}\n`);
}

// 1 runlist holding a ranked plan, a plan filed under it, 2 related plans
// (1 archived) and a peer runlist; the filed plan has a child of its own.
function setup() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-lists-'));
  spawnSync('git', ['init', '-q'], { cwd: tmpDir });
  mkdirSync(path.join(tmpDir, 'docs', 'plans', 'archived'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), `export const root = 'docs';\n`);
  writeFileSync(path.join(tmpDir, 'docs', 'plans', 'area-runlist.md'),
    `---\ntype: plan\nstatus: active\ntitle: Area\nupdated: ${new Date().toISOString().slice(0, 10)}\nexecution_mode: coordination\nrelated_plans:\n  - related-live.md\n  - related-done.md\n  - peer-runlist.md\n---\n# Area\n\n## Order of operations\n\n1. [Ranked](ranked.md)\n`);
  plan('ranked');
  plan('filed', ['parent_plan: area-runlist.md']);
  plan('grandchild', ['parent_plan: filed.md']);
  plan('related-live');
  writeFileSync(path.join(tmpDir, 'docs', 'plans', 'related-done.md'), '---\ntype: plan\nstatus: archived\ntitle: Done\nupdated: 2026-01-01\n---\n# Done\n');
  writeFileSync(path.join(tmpDir, 'docs', 'plans', 'peer-runlist.md'),
    `---\ntype: plan\nstatus: active\ntitle: Peer\nupdated: ${new Date().toISOString().slice(0, 10)}\nexecution_mode: coordination\n---\n# Peer\n`);
}

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('runlist lists', () => {
  it('prints one row per runlist with its live plans, age and next plan, and no children', () => {
    setup();
    const r = run(['lists']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /^Runlists \(2\)$/m);
    match(r.stdout, /^ {2}area-runlist +\[active\] +3 plans +0d +→ ranked$/m);
    match(r.stdout, /^ {2}peer-runlist +\[active\] +0 plans +0d +nothing to pick up$/m);
    doesNotMatch(r.stdout, /grandchild|filed|related-live/);
  });

  it('answers to list as well', () => {
    setup();
    strictEqual(run(['list']).stdout, run(['lists']).stdout);
  });

  it('reports the same plans as JSON', () => {
    setup();
    const r = run(['lists', '--json']);
    strictEqual(r.status, 0, r.stderr);
    const area = JSON.parse(r.stdout).lists.find(l => l.path === 'docs/plans/area-runlist.md');
    strictEqual(area.plans, 3);
    strictEqual(area.nextPlan, 'docs/plans/ranked.md');
  });

  it('shares the coordination dashboard selection and JSON with both legacy names', () => {
    setup();
    plan('ordered-work', ['hub: [ranked.md]']);
    const current = run(['hubs', '--sort', 'title']);
    strictEqual(current.status, 0, current.stderr);
    match(current.stdout, /^Hubs \(2\)$/m);
    doesNotMatch(current.stdout, /ordered-work/);
    const json = run(['hubs', '--sort', 'title', '--json']);
    strictEqual(json.status, 0, json.stderr);
    for (const name of ['lists', 'list']) {
      const legacy = run([name, '--sort', 'title', '--json']);
      strictEqual(legacy.status, 0, legacy.stderr);
      strictEqual(json.stdout, legacy.stdout);
    }
  });

  it('shows the same plans with implicit and explicit hub commands and both legacy names', () => {
    setup();
    const expected = run(['lists', 'show', 'area-runlist', '--json']);
    strictEqual(expected.status, 0, expected.stderr);
    for (const args of [['hub', 'area-runlist'], ['hub', 'show', 'area-runlist'], ['list', 'show', 'area-runlist']]) {
      const actual = run([...args, '--json']);
      strictEqual(actual.status, 0, actual.stderr);
      strictEqual(actual.stdout, expected.stdout);
    }

    plan('show', ['hub: [ranked.md]']);
    for (const name of ['hub', 'lists']) {
      const result = run([name, 'show', 'show', '--json']);
      strictEqual(result.status, 0, result.stderr);
      strictEqual(JSON.parse(result.stdout).hub, 'docs/plans/show.md');
    }
  });

  it('adds, reorders, removes and starts plans on an ordered hub', () => {
    setup();
    plan('sample-hub', ['hub: [ranked.md, second.md]']);
    plan('second', ['parent_plan: sample-hub.md']);
    plan('added');
    const read = slug => readFileSync(path.join(tmpDir, 'docs', 'plans', slug + '.md'), 'utf8');
    const succeed = (...args) => {
      const result = run(['hub', ...args]);
      strictEqual(result.status, 0, result.stderr);
      return result.stdout;
    };

    const before = read('sample-hub');
    const add = ['add', 'sample-hub', 'added', '--dry-run', '--json'];
    const legacy = run(['list', ...add]);
    strictEqual(legacy.status, 0, legacy.stderr);
    strictEqual(succeed(...add), legacy.stdout);
    strictEqual(read('sample-hub'), before);
    doesNotMatch(read('added'), /^parent_plan:/m);

    const added = JSON.parse(succeed('add', 'sample-hub', 'added', '--json'));
    deepStrictEqual(added.runlist, ['ranked.md', 'second.md', 'added.md']);
    match(read('added'), /^parent_plan: sample-hub\.md$/m);

    const reordered = JSON.parse(succeed('reorder', 'sample-hub', 'added', '--before', 'ranked', '--json'));
    deepStrictEqual(reordered.runlist, ['added.md', 'ranked.md', 'second.md']);
    const removed = JSON.parse(succeed('remove', 'sample-hub', 'second', '--clear-parent', '--json'));
    deepStrictEqual(removed.runlist, ['added.md', 'ranked.md']);
    doesNotMatch(read('second'), /^parent_plan: sample-hub\.md$/m);
    match(read('sample-hub'), /^hub:\n  - added\.md\n  - ranked\.md$/m);
    doesNotMatch(read('sample-hub'), /^runlist:/m);

    const pickup = succeed('next', 'sample-hub', '--no-index');
    match(pickup, /in-session: docs\/plans\/added\.md/);
    match(read('added'), /^status: in-session$/m);
  });

  it('show lists a runlist\'s plans one line each: ranked, then filed under it, then related', () => {
    setup();
    const r = run(['lists', 'show', 'area-runlist']);
    strictEqual(r.status, 0, r.stderr);
    const at = s => r.stdout.indexOf(`docs/plans/${s}.md`);
    ok(at('ranked') > -1 && at('ranked') < at('filed') && at('filed') < at('related-live'), r.stdout);
    doesNotMatch(r.stdout, /grandchild|related-done|peer-runlist/);
  });

  it('next starts the runlist\'s next plan', () => {
    setup();
    const r = run(['lists', 'next', 'area-runlist']);
    strictEqual(r.status, 0, r.stderr);
    match(r.stdout, /in-session: docs\/plans\/ranked\.md/);
  });

  it('runlists is gone, children only lists, and plain runlist still lists docs by status', () => {
    setup();
    const gone = run(['runlists']);
    strictEqual(gone.status, 1);
    match(gone.stderr, /Unknown command: runlists/);
    strictEqual(run(['children', 'next', 'filed']).status, 1);
    const bare = run([]);
    strictEqual(bare.status, 0, bare.stderr);
    doesNotMatch(bare.stdout, /^Runlists \(/m);
  });
});
