import { describe, it, beforeEach, afterEach } from 'node:test';
import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let top;

function plan(repo, slug, extra = '') {
  return `---\ntype: plan\nstatus: active\ncreated: 2026-01-01\nupdated: 2026-01-01\ntitle: ${repo} ${slug}\nnext_step: do it\n${extra}---\n\n# ${slug}\n\n- [ ] one\n`;
}

function makeRepo(name, plans) {
  const dir = path.join(top, name);
  mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(path.join(dir, 'runlist.config.mjs'), `export const root = 'docs';\n`);
  for (const [slug, extra] of plans) writeFileSync(path.join(dir, 'docs', 'plans', `${slug}.md`), plan(name, slug, extra));
  return dir;
}

function run(args, cwd = top, input) {
  const env = { ...process.env, HOME: top, RUNLIST_SESSION_ID: 'ws-test' };
  return spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8', input });
}

function tree(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.runlist') continue;
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else out.push(`${path.relative(top, p).replaceAll(path.sep, '/')}:${readFileSync(p, 'utf8').length}`);
    }
  };
  walk(dir);
  return out.sort();
}

describe('workspace folder', () => {
  beforeEach(() => {
    top = mkdtempSync(path.join(os.tmpdir(), 'runlist-ws-'));
    makeRepo('app', [['app-first', ''], ['app-hub', 'runlist:\n  - app-first.md\n  - ops:docs/plans/ops-first.md\n  - gone:docs/plans/x.md\n']]);
    makeRepo('ops', [['ops-first', '']]);
    makeRepo('tools', [['tools-first', '']]);
    mkdirSync(path.join(top, '.runlist'));
    writeFileSync(path.join(top, '.runlist', 'workspace.mjs'), `export const members = { app: 'app', ops: 'ops', tools: 'tools', gone: 'missing' };\n`);
  });
  afterEach(() => rmSync(top, { recursive: true, force: true }));

  it('lists every member and its plans, labeled, and --repo selects one', () => {
    const all = run(['plans']);
    strictEqual(all.status, 0, all.stderr);
    for (const name of ['app', 'ops', 'tools']) {
      ok(all.stdout.includes(`── ${name} ──`), `${name} section`);
      ok(all.stdout.includes(`${name}-first`), `${name} plan`);
    }
    ok(all.stderr.includes('gone (not checked out)'));
    const one = run(['plans', '--repo', 'ops']);
    strictEqual(one.status, 0, one.stderr);
    ok(one.stdout.includes('ops-first'));
    ok(!one.stdout.includes('app-first'));
    const summary = run(['workspace', '--json']);
    const parsed = JSON.parse(summary.stdout);
    deepStrictEqual(parsed.members.map(m => m.name), ['app', 'ops', 'tools', 'gone']);
    strictEqual(parsed.members[1].plans, 1);
  });

  it('routes a write to the member that owns the path and changes nothing else', () => {
    const before = tree(top).filter(f => !f.startsWith('ops/'));
    const set = run(['set', 'planned', 'ops/docs/plans/ops-first.md']);
    strictEqual(set.status, 0, set.stderr);
    ok(readFileSync(path.join(top, 'ops/docs/plans/ops-first.md'), 'utf8').includes('status: planned'));
    deepStrictEqual(tree(top).filter(f => !f.startsWith('ops/')), before);
    const relative = run(['set', 'active', 'docs/plans/ops-first.md']);
    strictEqual(relative.status, 0, relative.stderr);
    ok(readFileSync(path.join(top, 'ops/docs/plans/ops-first.md'), 'utf8').includes('status: active'));
  });

  it('refuses a write with no owner, or one that crosses members', () => {
    const bare = run(['use']);
    strictEqual(bare.status, 2, 'a bare use would consume a prompt in every member');
    const none = run(['set', 'planned']);
    strictEqual(none.status, 2);
    ok(none.stderr.includes('Workspace members: app (app), ops (ops), tools (tools), gone (missing, not checked out)'));
    const both = run(['xref', 'app/docs/plans/app-first.md', 'ops/docs/plans/ops-first.md']);
    strictEqual(both.status, 2);
    ok(both.stderr.includes('one command runs in one repository'));
  });

  it('keeps a handoff saved in the folder in its .runlist and finds it again by name', () => {
    const saved = run(['baton', 'folder-note', '--body', 'pick up here']);
    strictEqual(saved.status, 0, saved.stderr);
    ok(existsSync(path.join(top, '.runlist', 'prompts', 'resume-folder-note.md')));
    const listed = run(['prompts']);
    ok(listed.stdout.includes('── workspace ──'));
    ok(listed.stdout.includes('resume-folder-note'));
    const repo = run(['baton', 'app-note', '--repo', 'app', '--body', 'app work']);
    strictEqual(repo.status, 0, repo.stderr);
    ok(existsSync(path.join(top, 'app', 'docs', 'prompts', 'resume-app-note.md')));
    const used = run(['use', 'resume-folder-note']);
    strictEqual(used.status, 0, used.stderr);
    ok(used.stdout.includes('pick up here'));
  });

  it('prints a save command that runs from the workspace folder and lands in the same place', () => {
    // The same plan path in 2 members: only the printed --repo tells them apart.
    for (const name of ['app', 'ops']) writeFileSync(path.join(top, name, 'docs', 'plans', 'shared.md'), plan(name, 'shared'));
    const cases = [
      [['app/docs/plans/shared.md'], 'app/docs/prompts/resume-shared.md'],
      [['app-first', '--repo', 'ops'], 'ops/docs/prompts/resume-app-first.md'],
      [['folder-note'], '.runlist/prompts/resume-folder-note.md'],
    ];
    for (const [args, saved] of cases) {
      const started = run(['baton', '--start', ...args, '--json']);
      strictEqual(started.status, 0, started.stderr);
      const { draft, save } = JSON.parse(started.stdout);
      writeFileSync(draft, readFileSync(draft, 'utf8').replace(/^#(?: .*)?$/m, '# Work').replace(/^Plan: *(?:<!--.*)?$/m, 'Plan: None').replace(/^Next:.*$/m, 'Next: Go on.').replace(/^(## .+)$/gm, '$1\n\nNone.'));
      const bare = save.replace(/^runlist /, '').split(' ').map(arg => arg.replace(/^'|'$/g, ''));
      const result = run(bare);
      strictEqual(result.status, 0, `${save}\n${result.stderr}`);
      ok(existsSync(path.join(top, saved)), saved);
      ok(!existsSync(draft), 'the draft is gone');
    }
  });

  it('resolves a reference to another member, and a missing member is not a broken link', () => {
    const check = run(['check'], path.join(top, 'app'));
    ok(!/ops:|gone:/.test(check.stdout + check.stderr), check.stdout);
    const hub = run(['hub', 'app-hub'], path.join(top, 'app'));
    ok(hub.stdout.includes('[active] ops:docs/plans/ops-first.md'), hub.stdout);
    ok(hub.stdout.includes('[not checked out] gone:docs/plans/x.md'), hub.stdout);
    writeFileSync(path.join(top, 'app/docs/plans/app-hub.md'), plan('app', 'app-hub', 'runlist:\n  - ops:docs/plans/nope.md\n'));
    const broken = run(['check'], path.join(top, 'app'));
    ok(broken.stdout.includes('`ops:docs/plans/nope.md` does not resolve to an existing file in ops'), broken.stdout);
  });

  it('routes the hook guard by the file the tool touches', () => {
    const file = path.join(top, 'app/docs/plans/app-first.md');
    const denied = run(['guard'], top, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file, old_string: 'status: active', new_string: 'status: planned' } }));
    ok(denied.stdout.includes('"permissionDecision":"deny"'), denied.stdout);
    // Claude Code names the session's folder in the input: here, the workspace itself.
    const named = run(['guard'], top, JSON.stringify({ cwd: top, tool_name: 'Edit', tool_input: { file_path: file, old_string: 'status: active', new_string: 'status: planned' } }));
    ok(named.stdout.includes('"permissionDecision":"deny"'), named.stdout);
    const other = run(['guard'], top, JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } }));
    strictEqual(other.stdout.trim(), '{}');
  });

  it('primes a session in the folder, and leaves a session inside a member unchanged', () => {
    const folder = run(['hud']);
    ok(folder.stdout.includes('[runlist] Workspace '), folder.stdout);
    const inside = run(['hud'], path.join(top, 'app'));
    ok(!inside.stdout.includes('Workspace'), inside.stdout);
    const noConfig = path.join(top, 'plain');
    mkdirSync(noConfig);
    spawnSync('git', ['init', '-q'], { cwd: noConfig });
    const plainRepo = run(['plans'], noConfig);
    ok(!plainRepo.stdout.includes('── app ──'), 'a repository below the folder with no config is not the workspace');
  });
});
