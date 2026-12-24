import { describe, it } from 'node:test';
import { deepStrictEqual, strictEqual, ok, match, doesNotMatch } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const json = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
const card = { type: 'Text', children: ['Pending approval'] };
const props = { hasSurvey: false, bodyColumns: 90 };
const mark = (sessionId = 'local-a', minutes = 5, machine = 'worker-a') =>
  ({ sessionId, machine, raisedAt: new Date((60 - minutes) * 60_000).toISOString() });
const question = (number, fields) => ({
  id: 'EX-Q' + number, title: 'Which door?', answered: false, nextStep: false,
  boxes: 0, raisedBy: [mark()], ...fields,
});
const result = rows => ({ exitCode: 0, stdout: JSON.stringify(rows) });
function fixture() {
  const calls = [];
  const host = {
    id: 'local-a', cwd: '/project', calls,
    session: { id: async () => host.id, root: async () => host.cwd },
    process: { run: async (...args) => { calls.push(args); return host.result; } },
    result: result([question(1)]),
    clock: { now: async () => 3600_000 },
    ui: { invalidate: event => strictEqual(event, 'ui.render') },
  };
  return host;
}

it('opts in with a separate module and keeps automatic workflow hooks independent', () => {
  const base = json('plugins/runlist/.claude-plugin/plugin.json');
  strictEqual(base.hooks, './hooks.json');
  const { hooks, modules } = json('plugins/runlist/hooks.json');
  strictEqual(modules, undefined);
  for (const name of ['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'CwdChanged', 'PreToolUse']) {
    match(hooks[name][0].hooks[0].command, /scripts\/runlist-hook/);
  }
  deepStrictEqual(json('plugins/runlist-questions/hooks/hooks.json'), { modules: ['./register.ts'] });
  ok(!json('.claude-plugin/marketplace.json').plugins.some(p => p.name === 'runlist-questions'));
});

// Early Node 22 releases cannot load the mod's TypeScript. The CLI needs no transpiler.
describe('Claude Code question rows', { skip: !process.features.typescript }, async () => {
  if (!process.features.typescript) return;
  const { createQuestions, rankQuestions, refreshQuestions, renderQuestions, clearQuestions } =
    await import('../plugins/runlist-questions/hooks/questions.ts');

  it('ranks by next step, boxes and local age, then clips three quiet rows and overflow', async () => {
    const host = fixture();
    const state = createQuestions();
    const rows = [
      question(1, { boxes: 99 }),
      question(2, { nextStep: true, boxes: 2, raisedBy: [mark('other', 60, 'foreign'), mark('local-a', 1)] }),
      question(3, { nextStep: true, boxes: 2, raisedBy: [mark('local-a', 4), mark('local-a', 7)] }),
      question(4, { nextStep: true, boxes: 3, title: 'Pick '.repeat(50) }),
      question(5, { nextStep: true }), question(6, { answered: true }),
      question(7, { raisedBy: [mark('other')] }), question(8, { id: null }),
    ];
    deepStrictEqual(rankQuestions(rows, host.id).map(q => q.id), ['EX-Q4', 'EX-Q3', 'EX-Q2', 'EX-Q5', 'EX-Q1']);
    host.result = result(rows);
    await refreshQuestions(host, state);
    const tree = await renderQuestions(host, state, props);
    const lines = tree.children.map(t => t.children[0]);
    strictEqual(lines.length, 4);
    match(lines[0], /^EX-Q4 Pick .*… · next step \+ 3 boxes · 5m · worker-a$/);
    match(lines[1], /^EX-Q3 .*7m/);
    match(lines[2], /^EX-Q2 .*1m · worker-a$/);
    strictEqual(lines[3], '+2 more · runlist questions --raised');
    const narrow = await renderQuestions(host, state, { ...props, bodyColumns: 17 });
    for (const row of narrow.children) {
      ok(row.props.dimColor && row.children[0].length <= 17);
      match(row.children[0], /…$/);
    }
  });

  it('keeps embedded approval content through errors and clears stale data on recovery', async () => {
    const host = fixture();
    const state = createQuestions();
    const draw = () => renderQuestions(host, state, props, card);
    host.result = { exitCode: 1, stderr: 'diagnostics' };
    await refreshQuestions(host, state);
    strictEqual(await draw(), card);
    host.result = result([question(1, { path: 'internal.md', title: 'Use /private/file\nlocal-a?', raisedBy: [mark('local-a', 1, 'bad/path')] })]);
    await refreshQuestions(host, state);
    strictEqual(await renderQuestions(host, state, { hasSurvey: true }, card), null);
    for (const failure of [{ exitCode: 1, stderr: 'diagnostics' }, { exitCode: 0, stdout: '{' },
      result({}), { ...result([]), isStdoutTruncated: true }, Promise.reject(new Error('diagnostics'))]) {
      host.result = failure;
      await refreshQuestions(host, state);
      const tree = await draw();
      strictEqual(tree.children[0], card);
      match(JSON.stringify(tree), /EX-Q1.*out of date/);
      doesNotMatch(JSON.stringify(tree), /private|local-a|internal|diagnostics|bad|\\n/);
    }
    host.result = result([question(2)]);
    await refreshQuestions(host, state);
    doesNotMatch(JSON.stringify(await draw()), /EX-Q1|out of date/);
    host.clock.now = async () => { throw new Error('clock'); };
    strictEqual(await draw(), card);
    host.result = result([]);
    await refreshQuestions(host, state);
    strictEqual(await draw(), card);
    strictEqual(await renderQuestions(host, state, props), null);
    ok(!host.clock.every);
  });

  it('never runs unscoped, clears on project or session change and isolates concurrent sessions', async () => {
    const host = fixture();
    const state = createQuestions();
    for (const invalid of [undefined, '', ' ', '--json', 'x/y']) {
      host.id = invalid;
      await refreshQuestions(host, state);
    }
    strictEqual(host.calls.length, 0);
    const other = fixture();
    const second = createQuestions();
    host.id = 'local-a';
    other.id = 'local-b';
    other.result = result([question(2, { raisedBy: [mark(other.id)] })]);
    await Promise.all([refreshQuestions(host, state), refreshQuestions(other, second)]);
    match(JSON.stringify(await renderQuestions(other, second, props)), /EX-Q2/);
    match(JSON.stringify(await renderQuestions(host, state, props)), /EX-Q1/);
    host.cwd = '/another';
    strictEqual(await renderQuestions(host, state, props), null);
    host.cwd = '/project';
    strictEqual(await renderQuestions(host, state, props), null);
    await refreshQuestions(host, state);
    host.clock.now = async () => { host.id = other.id; return 0; };
    strictEqual(await renderQuestions(host, state, props, card), card);
    host.result = { exitCode: 1 };
    await refreshQuestions(host, state);
    strictEqual(await renderQuestions(host, state, props), null);
  });

  it('ignores late success and failure across a clear, scope change or newer read', async () => {
    const host = fixture();
    const state = createQuestions();
    for (const action of ['clear', 'switch', 'newer', 'failed']) {
      host.id = 'local-a';
      const pending = Promise.withResolvers();
      host.result = pending.promise;
      const read = refreshQuestions(host, state);
      await setImmediate();
      if (action === 'clear') clearQuestions(state);
      if (action === 'switch') host.id = 'local-b';
      if (action === 'newer' || action === 'failed') {
        host.result = result([question(2)]);
        await refreshQuestions(host, state);
      }
      if (action === 'failed') pending.reject(new Error('late'));
      else pending.resolve(result([question(1)]));
      await read;
      const tree = await renderQuestions(host, state, props);
      if (action === 'clear' || action === 'switch') strictEqual(tree, null);
      else {
        match(JSON.stringify(tree), /EX-Q2/);
        doesNotMatch(JSON.stringify(tree), /out of date/);
      }
    }
  });

  it('loads only the standalone hook and one timer, passes prompts through and rolls back on unload', async () => {
    const { register } = await import('../plugins/runlist-questions/hooks/register.ts');
    const host = fixture();
    const handlers = new Map();
    const timers = new Set();
    host.clock.every = (ms, tick) => {
      strictEqual(ms, 10000);
      timers.add(tick);
      return { cancel: () => timers.delete(tick) };
    };
    register((name, ...args) => {
      ok(!handlers.has(name));
      if (name === 'ui.render') deepStrictEqual(args[0], { component: 'AbovePrompt' });
      handlers.set(name, args.at(-1));
    });
    const fire = (name, e = {}) => handlers.get(name)(host, e, value => value);
    await fire('session.start');
    await fire('session.start');
    await setImmediate();
    strictEqual(timers.size, 1);
    const prompt = { text: 'keep going' };
    strictEqual(await fire('prompt.submit', prompt), prompt);
    await setImmediate();
    const survey = { props: { hasSurvey: true } };
    strictEqual(await fire('ui.render', survey), survey);
    match(JSON.stringify(await fire('ui.render', { props })), /EX-Q1/);
    await fire('session.end', { reason: 'clear' });
    const empty = { props };
    strictEqual(await fire('ui.render', empty), empty);
    host.id = 'local-b';
    host.result = result([]);
    await fire('session.load', { id: host.id });
    await setImmediate();
    strictEqual(host.calls.at(-1)[0][4], host.id);
    strictEqual(timers.size, 1);
    await fire('session.end', { reason: 'unload' });
    strictEqual(timers.size, 0);
  });

  it('reads the real CLI from the project and drops an answered question without pruning', async t => {
    const host = fixture();
    const state = createQuestions();
    const cwd = mkdtempSync(path.join(tmpdir(), 'question-mod-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    host.cwd = cwd;
    const cli = args => {
      const run = spawnSync(process.execPath, [path.join(root, 'bin/runlist.mjs'), ...args], { cwd, encoding: 'utf8' });
      strictEqual(run.status, 0, run.stderr);
      return { exitCode: run.status, stdout: run.stdout };
    };
    spawnSync('git', ['init', '-q'], { cwd });
    mkdirSync(path.join(cwd, 'docs/plans'), { recursive: true });
    writeFileSync(path.join(cwd, 'runlist.config.mjs'), "export const root = 'docs';\n");
    const plan = path.join(cwd, 'docs/plans/sample.md');
    writeFileSync(plan, '---\ntype: plan\nstatus: active\nquestion_code: EX\n---\n# Example\n\n## Questions\n\n1. **Which door?** Open.\n');
    cli(['question', 'raise', 'sample', '1', '--session', host.id]);
    const file = path.join(cwd, '.runlist/questions/sample-1-local-a.json');
    const record = readFileSync(file, 'utf8');
    host.process.run = (argv, options) => {
      deepStrictEqual(argv, ['runlist', 'questions', '--raised', '--session', host.id, '--json']);
      strictEqual(options.cwd, cwd);
      return cli(argv.slice(1));
    };
    await refreshQuestions(host, state);
    match(JSON.stringify(await renderQuestions(host, state, props)), /EX-Q1 Which door/);
    writeFileSync(plan, readFileSync(plan, 'utf8').replace('Open.', 'Ruled 2026-01-01: left.'));
    await refreshQuestions(host, state);
    strictEqual(await renderQuestions(host, state, props), null);
    strictEqual(readFileSync(file, 'utf8'), record);
  });
});
