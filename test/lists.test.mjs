import { describe, it, afterEach } from 'node:test';
import { strictEqual, ok, match, doesNotMatch } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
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
