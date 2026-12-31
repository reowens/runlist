import { describe, it, afterEach } from 'node:test';
import { strictEqual, match, doesNotMatch, deepStrictEqual } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { handoffPart } from '../src/handoff-draft.mjs';
import { handoffProgress } from '../src/handoff-progress.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let dir;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); dir = undefined; });

const git = (args, date) => {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
  strictEqual(r.status, 0, r.stderr);
};
const write = (rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text); };
const run = (...args) => {
  const r = spawnSync('node', [BIN, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  strictEqual(r.status, 0, r.stderr);
  return r;
};
const SAVED = '2025-02-01T00:00:00Z';
const plan = (frame, panel, rest = '- [ ] Ship it') => `---\ntype: plan\nstatus: active\nnext_step: go\n---\n# Widget\n\n## Step 1: Frame\n\n- [${frame}] Cut the frame\n\n## Step 2: Panels\n\n- [${panel}] Fit the panels\n\n## Rest\n\n${rest}\n`;
const handoff = (line, extra = '') => `---\ntype: prompt\nstatus: pending\ncreated: ${SAVED}\n${extra}---\n# Resume\n${line}\n\nGo on.\n`;

function setup({ before, after, line, extra, tracked = true, afterAt = '2025-03-01T00:00:00Z' }) {
  dir = mkdtempSync(path.join(os.tmpdir(), 'runlist-progress-'));
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.invalid']); git(['config', 'user.name', 't']);
  write('runlist.config.mjs', "export const root = 'docs';\n");
  if (!tracked) write('.gitignore', 'docs/\n');
  for (const [text, date] of [[before, '2025-01-01T00:00:00Z'], [after, afterAt]]) {
    write('docs/plans/widget.md', text);
    git(['add', '-A'], date); git(['commit', '-q', '--allow-empty', '-m', 'step'], date);
  }
  write('docs/prompts/resume-job.md', handoff(line, extra));
}

describe('a waiting handoff and its plan', () => {
  it('reads the section a handoff names', () => {
    deepStrictEqual([
      'Owning plan: docs/plans/a.md § Step 2 (2.3, part 1)', 'Plan: `docs/plans/a.md` § Panels.', '**Owning plan:** [a](docs/plans/a.md) § Phase 2: Sort',
      'Plan: docs/plans/a.md', 'See docs/plans/a.md § Panels',
    ].map(line => handoffPart(`# T\n${line}\n`)), ['Step 2 (2.3, part 1)', 'Panels', 'Phase 2: Sort', null, null]);
  });

  it('is marked when the section it names has no open box left, and pickup lists what was ticked', () => {
    setup({ before: plan(' ', ' '), after: plan('x', ' '), line: 'Owning plan: docs/plans/widget.md § Step 1 (the cut)' });
    const list = run('prompts').stdout;
    match(list, /resume-job.*\[LOOKS FINISHED\]/);
    match(list, /1 looks finished/);
    match(run('prompts', '--verbose').stdout, /resume-job {2}\[PENDING\] \[LOOKS FINISHED\]/);
    const { stderr } = run('use', 'resume-job');
    match(stderr, /1 box ticked in the plan since then:\n {4}Cut the frame/);
    match(stderr, /looks finished: no open box is left in § Step 1 \(the cut\) of docs\/plans\/widget\.md/);
  });

  it('is not marked while a box is open there, whatever else is done', () => {
    setup({ before: plan(' ', ' '), after: plan('x', '!'), line: 'Owning plan: docs/plans/widget.md § Step 2' });
    doesNotMatch(run('prompts').stdout, /finished/i);
    const { stderr } = run('use', 'resume-job');
    match(stderr, /Cut the frame/);
    doesNotMatch(stderr, /looks finished/);
  });

  it('does not count what the saving session ticked and committed just after the save', () => {
    setup({ before: plan(' ', ' '), after: plan('x', ' '), afterAt: '2025-02-01T00:02:00Z', line: 'Owning plan: docs/plans/widget.md § Step 1' });
    doesNotMatch(run('prompts').stdout, /finished/i);
    doesNotMatch(run('use', 'resume-job').stderr, /ticked|looks finished/);
  });

  it('is not marked when nothing was open there at the save, or the section is not found', () => {
    setup({ before: plan('x', ' '), after: plan('x', 'x'), line: 'Owning plan: docs/plans/widget.md § Step 1' });
    doesNotMatch(run('prompts').stdout, /finished/i);
    write('docs/prompts/resume-job.md', handoff('Owning plan: docs/plans/widget.md § Step 9'));
    doesNotMatch(run('prompts').stdout, /finished/i);
  });

  it('reads the whole plan when no section is named, and a plan Git does not hold', () => {
    setup({ before: plan(' ', ' '), after: plan('x', 'x', '- [x] Ship it'), line: '', extra: 'plan: docs/plans/widget.md\n', tracked: false });
    match(run('prompts').stdout, /LOOKS FINISHED/);
    write('docs/plans/widget.md', plan('x', 'x'));
    doesNotMatch(run('prompts').stdout, /finished/i);
  });

  it('says nothing when Git does not answer', () => {
    setup({ before: plan(' ', ' '), after: plan('x', ' '), line: '' });
    const ask = runGit => handoffProgress({ plan: 'docs/plans/widget.md', part: 'Step 1', since: SAVED }, { repoRoot: dir, archiveDir: 'archived' }, { runGit });
    match(ask(undefined).finished, /no open box is left/);
    deepStrictEqual(ask(() => ({ status: null, stdout: '', error: new Error('ETIMEDOUT') })), { finished: null, ticked: null });
    const slowShow = args => (args[0] === 'log' ? { status: 0, stdout: 'abc\n' } : { status: null, stdout: '' });
    deepStrictEqual(ask(slowShow), { finished: null, ticked: null });
  });

  it('is marked when its plan is archived', () => {
    setup({ before: plan(' ', ' '), after: plan(' ', ' ', '- [ ] Ship it\n\n## Closeout\n\nDropped.'), line: '', extra: 'plan: docs/plans/widget.md\n' });
    run('archive', 'docs/plans/widget.md');
    match(run('prompts').stdout, /LOOKS FINISHED/);
    write('docs/prompts/resume-named.md', handoff('Owning plan: docs/plans/widget.md § Rest'));
    strictEqual(run('prompts').stdout.match(/LOOKS FINISHED/g).length, 2);
    for (const name of ['resume-job', 'resume-named']) match(run('use', name).stderr, /looks finished: its plan is archived \(docs\/archived\/widget\.md\)/);
  });
});
