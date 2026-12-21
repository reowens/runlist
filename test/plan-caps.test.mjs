import { test } from 'node:test';
import { deepStrictEqual, doesNotMatch, match, strictEqual } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sectionMeasurements } from '../src/brief.mjs';

const cli = path.resolve(import.meta.dirname, '../bin/runlist.mjs');
const lineFile = 'caps/lines.json';
const byteFile = 'caps/bytes.json';
const both = { planLines: 6, planLinesBaseline: lineFile, planKB: 1, planKBBaseline: byteFile };
const plan = (body, status = 'active') => `---\ntype: plan\nstatus: ${status}\n---\n# Plan\n${body}`;

function project(t, limits, extra = '') {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'runlist-caps-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, '.git'));
  mkdirSync(path.join(cwd, 'docs'));
  function write(file, text) {
    const target = path.join(cwd, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  write('runlist.config.mjs', `export const root = 'docs';\n${limits ? 'export const limits = ' + JSON.stringify(limits) + ';' : ''}\n${extra}`);
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' },
    });
    if (result.error) throw result.error;
    return result;
  }
  function caps(status, ...args) {
    const result = run('doctor', '--caps', ...args);
    strictEqual(result.status, status, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  const baseline = file => JSON.parse(readFileSync(path.join(cwd, file), 'utf8')).plans;
  return { cwd, run, write, caps, baseline };
}

test('caps default off and check is read-only', t => {
  const { write, caps, run, cwd } = project(t);
  write('docs/big.md', plan('work\n'.repeat(500)));
  match(caps(0, '--check'), /caps are off/);
  doesNotMatch(run('show', 'big').stdout, /over the .* cap/);
  strictEqual(existsSync(path.join(cwd, '.runlist')), false);
});

test('doctor and both card forms agree on the complete file and the three largest sections', t => {
  const { write, caps, run } = project(t, { planLines: 6 });
  const text = plan(['## Small', '## History', 'a', 'b', 'c', '### Notes', 'a', 'b',
    '## Receipts', '```', '## Example', '```', 'd', '## Last', 'e'].join('\r\n') + '\r\n');
  write('docs/work.md', text);
  write('docs/exact.md', plan('one line'));
  const output = caps(1, '--check');
  match(output, /docs\/work.md — 20 lines, 14 over cap/);
  match(output, /Receipts — 5 lines.*\n.*History — 4 lines.*\n.*Notes — 3 lines/);
  doesNotMatch(output, /Example|Small|Last|exact.md/);
  match(output, /assets folder or Git history/);
  match(output, /deferred child plan/);
  const doctor = run('doctor');
  strictEqual(doctor.status, 0, doctor.stderr);
  match(doctor.stdout, /docs\/work.md — 20 lines, 14 over cap/);
  for (const args of [[], ['--card']]) {
    match(run('show', 'work', ...args).stdout, /over the line cap by 14/);
    doesNotMatch(run('show', 'exact', ...args).stdout, /over the line cap/);
  }
});

test('caps apply to live plans, including quiet plans, with archive and terminal rules scoped by type', t => {
  const { write, caps, run } = project(t, { planLines: 5 }, `
    export const archiveDir = 'retired';
    export const types = {
      plan: { statuses: { active: {}, later: { quiet: true }, filed: { archive: true }, done: { terminal: true } } },
      doc: { statuses: { active: { archive: true, terminal: true } } },
    };`);
  for (const status of ['active', 'later', 'filed', 'done', 'archived']) write(`docs/${status}.md`, plan('work', status));
  write('docs/retired/moved.md', plan('work'));
  write('docs/guide.md', plan('work').replace('type: plan', 'type: doc'));
  const output = caps(1, '--check');
  match(output, /docs\/active.md/);
  match(output, /docs\/later.md/);
  doesNotMatch(output, /filed.md|done.md|archived.md|moved.md|guide.md/);
  doesNotMatch(run('show', 'done', '--card').stdout, /over the line cap/);
});

test('limits.exclude skips both caps on cards and in doctor while ordinary validation still sees the plans', t => {
  const exclude = ['plans/roadmap.md', 'plans/**/*-hub.md', 'plans/reference/**', './docs/plans/log-?.md'];
  const { write, caps, run, baseline } = project(t, { ...both, exclude }, 'export const planSize = { warnKB: 1 };');
  const oversized = plan('work\n' + 'x'.repeat(1100));
  for (const name of ['roadmap', 'area-hub', 'nested/area-hub', 'reference/sub/notes', 'log-a']) {
    write(`docs/plans/${name}.md`, oversized);
  }
  for (const report of JSON.parse(caps(0, '--check', '--json')).caps) deepStrictEqual(report.plans, []);
  const doctor = run('doctor');
  strictEqual(doctor.status, 0, doctor.stderr);
  match(doctor.stdout, /Plan line cap: 6 lines, 0 over cap/);
  match(doctor.stdout, /Plan KB cap: 1 KB, 0 over cap/);
  for (const args of [[], ['--card']]) {
    const card = run('show', 'roadmap', ...args);
    strictEqual(card.status, 0, card.stderr);
    match(card.stdout, /docs\/plans\/roadmap.md/);
    doesNotMatch(card.stdout, /over the .* cap/);
  }
  const checked = JSON.parse(run('check', '--dry-run', '--json').stdout);
  strictEqual(checked.warnings.filter(issue => issue.meta?.kind === 'plan-size').length, 5);
  write('docs/plans/log-ab.md', oversized);
  write('docs/other/roadmap.md', oversized);
  const expected = ['docs/other/roadmap.md', 'docs/plans/log-ab.md'];
  for (const report of JSON.parse(caps(1, '--check', '--json')).caps) {
    deepStrictEqual(report.plans.map(row => row.path), expected);
  }
  caps(0, '--write-baseline', '--apply');
  for (const file of [lineFile, byteFile]) deepStrictEqual(Object.keys(baseline(file)), expected);
});

test('exclusions can target one docs root and baseline refresh removes only matching allowances', t => {
  const { write, caps, baseline } = project(t, both);
  const config = exclude => write('runlist.config.mjs', `
    export const root = ['docs', 'notes'];
    export const limits = ${JSON.stringify({ ...both, exclude })};
  `);
  const oversized = plan('work\n' + 'x'.repeat(1100));
  config([]);
  for (const root of ['docs', 'notes']) write(`${root}/plans/work.md`, oversized);
  caps(0, '--write-baseline', '--apply');
  config(['notes\\plans\\*']);
  write('notes/plans/work.md', oversized + '\nmore');
  caps(0, '--check');
  match(caps(0, '--write-baseline'), /Remove allowance for notes\/plans\/work.md/);
  caps(0, '--write-baseline', '--apply');
  for (const file of [lineFile, byteFile]) deepStrictEqual(Object.keys(baseline(file)), ['docs/plans/work.md']);
  config(['plans/*']);
  for (const report of JSON.parse(caps(0, '--json')).caps) deepStrictEqual(report.plans, []);
  config([]);
  match(caps(1, '--check'), /FAIL notes\/plans\/work.md/);
});

test('invalid exclusion lists fail visibly', t => {
  for (const exclude of ['*.md', [''], [false], ['../outside.md'], ['/absolute.md']]) {
    const { caps } = project(t, { planLines: 10, exclude });
    match(caps(1, '--check'), /limits\.exclude/);
  }
});

test('KB-only checks compare raw UTF-8 bytes and rank by bytes, including CRLF and a final unterminated line', t => {
  const { write, caps, run } = project(t, { planKB: 1 }, 'export const planSize = false;');
  const prefix = plan('## Long\na\nb\nc\n## Wide\né').replaceAll('\n', '\r\n');
  const exact = prefix + 'x'.repeat(1024 - Buffer.byteLength(prefix));
  write('docs/width.md', exact);
  caps(0, '--check');
  write('docs/width.md', exact + '!');
  const result = run('doctor', '--caps', '--check', '--json');
  strictEqual(result.status, 1);
  const [report] = JSON.parse(result.stdout).caps;
  strictEqual(report.unit, 'bytes');
  const [row] = report.plans;
  strictEqual(row.count, 1025);
  strictEqual(row.over, 1);
  strictEqual(row.sections[0].heading, 'Wide');
  strictEqual(row.sections[0].bytes, Buffer.byteLength(exact.slice(exact.indexOf('## Wide'))) + 1);
  match(run('show', 'width', '--card').stdout, /over the KB cap by 1 B/);
  deepStrictEqual(sectionMeasurements('plain text'), []);
});

test('both baselines preview, create, tighten independently and never admit new overages', t => {
  const { write, caps, run, cwd, baseline } = project(t, both);
  const writeFlags = ['--write-baseline', '--apply'];
  const file = 'docs/work.md';
  const initial = plan('a\nb\n' + 'x'.repeat(1100));
  write(file, initial);
  caps(1, '--check');
  match(caps(0, '--write-baseline'), /Would write caps\/lines.json/);
  caps(0, ...writeFlags, '--dry-run');
  for (const name of [lineFile, byteFile]) strictEqual(existsSync(path.join(cwd, name)), false);
  caps(0, ...writeFlags);
  deepStrictEqual(baseline(lineFile), { [file]: 8 });
  deepStrictEqual(baseline(byteFile), { [file]: Buffer.byteLength(initial) });
  match(caps(0, '--check'), /baseline 8 lines/);
  match(run('show', 'work').stdout, /over the line cap by 2.*\n.*over the KB cap/);
  write(file, initial + '!');
  caps(1, '--check');
  const shorter = plan('a\n' + 'x'.repeat(1080));
  write(file, shorter);
  caps(0, '--check');
  caps(0, ...writeFlags);
  deepStrictEqual(baseline(lineFile), { [file]: 7 });
  deepStrictEqual(baseline(byteFile), { [file]: Buffer.byteLength(shorter) });
  write(file, shorter.replace('xx', 'x\n'));
  write('docs/new.md', initial);
  caps(0, ...writeFlags);
  deepStrictEqual(baseline(lineFile), { [file]: 7 });
  deepStrictEqual(baseline(byteFile), { [file]: Buffer.byteLength(shorter) });
  caps(1, '--check');
  write('docs/new.md', plan('small'));
  caps(1, '--check');
  write(file, plan('small'));
  caps(0, ...writeFlags);
  deepStrictEqual(baseline(lineFile), {});
  deepStrictEqual(baseline(byteFile), {});
  write(file, initial);
  caps(0, ...writeFlags);
  caps(1, '--check');
  deepStrictEqual(baseline(lineFile), {});
  deepStrictEqual(baseline(byteFile), {});
});

test('malformed baselines, incomplete scans and conflicting modes refuse writes', t => {
  const { cwd, caps, run, write } = project(t, both);
  write('docs/work.md', plan('x\ny'));
  write(byteFile, '{broken');
  match(caps(1, '--write-baseline', '--apply'), /Invalid plan cap baseline/);
  strictEqual(existsSync(path.join(cwd, lineFile)), false);
  match(caps(1, '--check'), /Invalid plan cap baseline/);
  rmSync(path.join(cwd, byteFile));
  rmSync(path.join(cwd, 'docs'), { recursive: true });
  match(caps(1, '--write-baseline', '--apply'), /Incomplete plan scan/);
  strictEqual(existsSync(path.join(cwd, lineFile)), false);
  match(caps(1, '--check', '--write-baseline'), /Choose either/);
  strictEqual(run('doctor', '--write-baseline', '--apply').status, 1);
});

test('invalid caps and baseline paths fail visibly', t => {
  for (const limits of [{ planLines: 1.5 }, { planKB: -1 }, { planLines: 10, planLinesBaseline: '../outside.json' }]) {
    const { caps } = project(t, limits);
    match(caps(1, '--check'), /limits\.plan/);
  }
});
