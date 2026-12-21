import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { runArchive } from '../src/lifecycle.mjs';

const bin = path.resolve(import.meta.dirname, '../bin/runlist.mjs');
const plan = 'docs/plans/widget.md';
let root;
const file = name => path.join(root, name);
const write = (name, value) => writeFileSync(file(name), value);
const read = name => readFileSync(file(name), 'utf8');
const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8' });
const source = (status = 'active', work = '') =>
  `---\ntype: plan\nstatus: ${status}\n---\n# Widget\n${work}\n## Closeout\nImplemented the widget.\n`;

function setup(extra = '') {
  root = mkdtempSync(path.join(tmpdir(), 'runlist-archive-deploy-'));
  mkdirSync(file('docs/plans'), { recursive: true });
  mkdirSync(file('docs/archived'));
  write('runlist.config.mjs', "export const root = 'docs';\n" + extra);
  write(plan, source());
}
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

const reader = `
  import { readFileSync } from 'node:fs';
  export function owedDeploys({ path }) {
    return JSON.parse(readFileSync(new URL('deploys.json', import.meta.url), 'utf8'))[path] ?? [];
  }
`;

it('refuses an owed deploy even with a completed closeout, force, or a shipped status', () => {
  setup(reader + "export const types = { plan: { statuses: { shipped: {}, retired: { archive: true } } } };");
  write(plan, source('shipped'));
  write('docs/ref.md', '[Widget](plans/widget.md)');
  write('deploys.json', JSON.stringify({ [plan]: ['receipt R42'] }));
  for (const args of [
    ['archive', plan, '--dry-run'], ['archive', plan, '--force'], ['set', 'retired', plan],
    ['status', plan, 'retired'], ['archive', plan, '--closeout-template'],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /owes.*deploy.*R42/i);
    assert.equal(read(plan), source('shipped'));
    assert.equal(read('docs/ref.md'), '[Widget](plans/widget.md)');
    assert.ok(!existsSync(file('docs/archived/widget.md')));
  }
  write('deploys.json', '{}');
  const cleared = cli('set', 'retired', plan);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(read('docs/archived/widget.md'), /status: retired/);
});

it('checks deployment records again at the move snapshot and on in-place repairs', async () => {
  setup(reader);
  write('deploys.json', '{}');
  const config = await resolveConfig(root);
  assert.throws(() => runArchive([plan], config, {
    testHooks: { beforeMoveSnapshot: () => write('deploys.json', JSON.stringify({ [plan]: ['rollback'] })) },
  }), /rollback/);
  assert.equal(read(plan), source());
  const drift = 'docs/archived/drift.md';
  write(drift, source());
  write('deploys.json', JSON.stringify({ [drift]: ['receipt R12'] }));
  for (const args of [['archive', drift], ['set', 'archived', drift]]) {
    assert.match(cli(...args).stderr, /R12/);
    assert.equal(read(drift), source());
  }
});

it('reports failed receipt reads per item in bulk, without checking docs or prompts', () => {
  setup("export function owedDeploys() { throw new Error('receipt unavailable'); }");
  write('docs/guide.md', '---\ntype: doc\nstatus: active\n---\n# Guide\n');
  write('docs/task.md', '---\ntype: prompt\nstatus: pending\n---\nResume\n');
  for (const preview of [true, false]) {
    const result = cli('bulk', 'archive', '--json', plan, 'docs/guide.md', 'docs/task.md', ...(preview ? ['--dry-run'] : []));
    assert.equal(result.status, 1, result.stderr);
    const { items } = JSON.parse(result.stdout);
    assert.equal(items[0].result, 'failed');
    assert.match(items[0].error, /deploy.*receipt unavailable/i);
    for (const item of items.slice(1)) assert.equal(item.result, preview ? 'would-archive' : 'archived');
    assert.equal(read(plan), source());
  }
});

it('fails closed on malformed results instead of interpreting them as zero open deploys', () => {
  setup("export function owedDeploys() { return {}; }");
  const result = cli('archive', plan);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /owedDeploys/);
  assert.equal(read(plan), source());
});

it('recognizes explicit deployment blockers and ignores completed boxes, examples, and prose', () => {
  setup();
  for (const draft of [source('ready-to-deploy'), source('active', '- [!] Verify **blocked: deploy: widget**')]) {
    write(plan, draft);
    const result = cli('archive', plan, '--force');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /deploy/);
    assert.equal(read(plan), draft);
  }
  write(plan, source('active', 'The deploy is live.\n- [x] Verify blocked: deploy: widget\n~~~\n- [!] blocked: deploy: example\n~~~'));
  const result = cli('archive', plan);
  assert.equal(result.status, 0, result.stderr);
});
