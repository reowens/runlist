import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGuard } from '../src/guard.mjs';

const config = { configFound: true, repoRoot: '/repo', docsRoots: ['docs'] };
const notIncluded = { inspectGitPaths: () => [] };
const explicitPaths = { inspectGitPaths: (_subcommand, args) => args.filter(arg => !arg.startsWith('-')) };

test('git add of an ignored prompt is allowed because Git will not include it', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add docs/prompts/resume-foo.md' } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test('git commit of a tracked prompt is denied under the legacy local policy', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git commit -m wip docs/prompts/foo.md' } },
    config, explicitPaths,
  );
  assert.equal(r.decision, 'deny');
  assert.equal(r.rule, 'commit-prompt');
});

test('untracked policy warns on broad staging and explains that untracked is not ignored', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add -A' } },
    { ...config, promptTracking: 'untracked' },
    { inspectGitPaths: () => ['docs/prompts/resume-live.md'] },
  );
  assert.equal(r.decision, 'warn');
  assert.equal(r.rule, 'commit-prompt');
  assert.match(r.reason, /reduce commit churn/);
  assert.match(r.reason, /Untracked does not mean ignored/);
});

test('tracked policy permits prompt Git operations and still checks later status edits', () => {
  const selected = { ...config, promptTracking: 'tracked' };
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add docs/prompts/resume-live.md' } },
    selected, explicitPaths,
  ), null);
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "git add docs/prompts/resume-live.md; sed -i 's/status: active/status: paused/' docs/plans/work.md" } },
    selected, explicitPaths,
  )?.rule, 'edit-status');
});

test('explicit local policy denies pending prompt commits with a settings escape hatch', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git commit docs/prompts/resume-live.md' } },
    { ...config, promptTracking: 'local' }, explicitPaths,
  );
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /runlist config get promptTracking/);
});

test('prompt policy follows a custom directory without blocking neighboring plans', () => {
  const custom = {
    ...config, docsRoot: '/repo/notes', docsRoots: ['/repo/notes'], promptTracking: 'untracked',
    raw: { templates: { prompt: { dir: 'handoffs', targetRoot: 'handoffs' } } },
  };
  const evaluate = command => evaluateGuard(
    { tool_name: 'Bash', tool_input: { command } }, custom, explicitPaths,
  );
  assert.equal(evaluate('git add notes/handoffs/resume-live.md')?.decision, 'warn');
  assert.equal(evaluate('git add notes/handoffs/archived/resume-old.md'), null);
  assert.equal(evaluate('git add notes/plans/work.md'), null);
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add notes/handoffs/resume-live.md' } },
    { ...custom, promptTracking: 'tracked' }, explicitPaths,
  ), null);
});

for (const command of ['git add .', 'git add -A', 'git add docs', 'git commit', 'git commit -a -m save']) {
  test(`${command} denies when Git reports a live prompt`, () => {
    const r = evaluateGuard(
      { tool_name: 'Bash', tool_input: { command } },
      config,
      { inspectGitPaths: () => ['docs/prompts/resume-live.md', 'src/app.mjs'] },
    );
    assert.equal(r?.decision, 'deny');
    assert.equal(r?.rule, 'commit-prompt');
    assert.match(r.detail, /docs\/prompts\/resume-live\.md/);
  });
}

for (const command of ['git -C . add .', 'env git add .', 'command git add .', 'MODE=safe git add .']) {
  test(`${command} reaches Git-state inspection`, () => {
    const r = evaluateGuard(
      { tool_name: 'Bash', tool_input: { command } },
      config,
      { inspectGitPaths: () => ['docs/prompts/resume-live.md'] },
    );
    assert.equal(r?.rule, 'commit-prompt');
  });
}

test('git -C and cd segments inspect the command repository, including sudo wrappers', () => {
  const repoRoot = path.resolve('/repo');
  const seen = [];
  const deps = {
    gitCwd: path.join(repoRoot, 'subdir'),
    inspectGitPaths: (_subcommand, _args, cwd) => { seen.push(cwd); return ['docs/prompts/live.md']; },
  };
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git -C ../other add .' } }, config, deps,
  )?.rule, 'commit-prompt');
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'cd ../other && sudo git add .' } }, config, deps,
  )?.rule, 'commit-prompt');
  assert.deepEqual(seen, [path.join(repoRoot, 'other'), path.join(repoRoot, 'other')]);
});

test('broad Git forms allow clean or archived prompts', () => {
  const clean = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add .' } },
    config,
    { inspectGitPaths: () => ['src/app.mjs'] },
  );
  assert.equal(clean, null);
  const archived = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git commit' } },
    config,
    { inspectGitPaths: () => ['docs/prompts/archived/resume-old.md'] },
  );
  assert.equal(archived, null);
});

test('Git dry-run forms never deny', () => {
  // The real inspector returns no paths for these; this pins evaluator behavior
  // with an inspector that models that no-op result.
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add --dry-run .' } }, config,
    { inspectGitPaths: () => [] },
  ), null);
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git commit --dry-run' } }, config,
    { inspectGitPaths: () => [] },
  ), null);
});

test('guard has no opinion without a discovered dotmd config', () => {
  const r = evaluateGuard(
    { tool_name: 'Read', tool_input: { file_path: 'docs/prompts/private.md' } },
    { ...config, configFound: false },
    notIncluded,
  );
  assert.equal(r, null);
});

test('cat of a prompt warns and nudges to runlist use', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'cat docs/prompts/foo.md' } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'warn');
  assert.equal(r.rule, 'cat-prompt');
  assert.match(r.reason, /runlist use docs\/prompts\/foo\.md/);
});

test('sed, awk, grep and rg reads of a prompt warn and point at runlist prompts show', () => {
  for (const command of [
    'sed -n 1,30p docs/prompts/foo.md | cut -c1-500',
    "awk 'NR<=12' docs/prompts/foo.md",
    'grep -n plan: docs/prompts/foo.md',
    'rg -n next docs/prompts/foo.md',
  ]) {
    const r = evaluateGuard({ tool_name: 'Bash', tool_input: { command } }, config, notIncluded);
    assert.equal(r?.rule, 'cat-prompt', command);
    assert.match(r.reason, /runlist prompts show docs\/prompts\/foo\.md/);
  }
});

test('sed -i on a prompt is an edit, not a read', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i 's/teh/the/' docs/prompts/foo.md" } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test("another repo's prompt is not this repo's trip", () => {
  for (const command of [
    'cat $OTHER/docs/prompts/foo.md',
    'head ~/elsewhere/docs/prompts/foo.md',
    'cat /elsewhere/docs/prompts/foo.md',
    'cd /elsewhere && head docs/prompts/foo.md',
  ]) {
    assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: { command } }, config, notIncluded), null, command);
  }
  assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: { command: 'cat /repo/docs/prompts/foo.md' } }, config, notIncluded)?.rule, 'cat-prompt');
});

test('Read tool on a prompt warns', () => {
  const r = evaluateGuard(
    { tool_name: 'Read', tool_input: { file_path: 'docs/prompts/foo.md' } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'warn');
  assert.equal(r.rule, 'read-prompt');
});

test('Codex patch checks changed status lines but ignores context and new files', () => {
  const update = (hunk) => evaluateGuard({
    tool_name: 'apply_patch',
    tool_input: { command: `*** Begin Patch\n*** Update File: docs/plans/x.md\n@@\n${hunk}\n*** End Patch` },
  }, config, notIncluded);
  assert.equal(update('-status: active\n+status: paused')?.rule, 'edit-status');
  assert.equal(update(' status: active\n+summary: added'), null);
  assert.equal(update('-status: active\n+status: active'), null);
  assert.equal(evaluateGuard({
    tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Add File: docs/plans/new.md\n+status: planned\n*** End Patch' },
  }, config), null);
});

test('Codex MCP read tools use path and paths arguments', () => {
  const one = evaluateGuard({ tool_name: 'mcp__filesystem__read_text_file', tool_input: { path: 'docs/prompts/x.md' } }, config);
  assert.equal(one?.rule, 'read-prompt');
  const many = evaluateGuard({ tool_name: 'mcp__filesystem__read_multiple_files', tool_input: { paths: ['README.md', 'docs/prompts/x.md'] } }, config);
  assert.equal(many?.rule, 'read-prompt');
});

test('strict prompt reads deny only an existing managed pending prompt', () => {
  const strict = { ...config, guard: { promptReads: 'deny' } };
  const pending = '---\ntype: prompt\nstatus: pending\n---\nbody\n';
  const archived = pending.replace('status: pending', 'status: archived');
  const read = (filePath, content) => evaluateGuard({ tool_name: 'Read', tool_input: { file_path: filePath } }, strict, {
    gitCwd: '/repo', readFile: () => content,
  });
  assert.equal(read('docs/prompts/x.md', pending)?.decision, 'deny');
  assert.equal(read('/other/docs/prompts/x.md', pending), null, 'another project');
  assert.equal(read('docs/prompts/x.md', archived)?.decision, 'warn');
  assert.equal(read('docs/prompts/archived/x.md', pending), null);
  assert.equal(read('docs/prompts/x.md', ''), null, 'no header, so not a saved prompt');
  assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: { command: 'cat docs/prompts/x.md' } }, strict, {
    inspectGitPaths: () => [], readFile: () => pending, gitCwd: '/repo',
  })?.decision, 'deny');
  assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: { command: 'runlist prompts show docs/prompts/x.md' } }, strict, notIncluded), null);
});

test('Edit changing a status: line in a managed doc is denied by default', () => {
  const r = evaluateGuard(
    { tool_name: 'Edit', tool_input: { file_path: 'docs/plans/x.md', old_string: 'status: active\ntitle: X', new_string: 'status: archived\ntitle: X' } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'deny');
  assert.equal(r.rule, 'edit-status');
  assert.match(r.reason, /runlist set/);
});

test('guard.deny: false drops the status-edit rule back to warn', () => {
  const r = evaluateGuard(
    { tool_name: 'Edit', tool_input: { file_path: 'docs/plans/x.md', old_string: 'status: active', new_string: 'status: archived' } },
    { ...config, guard: { deny: false } }, notIncluded,
  );
  assert.equal(r.decision, 'warn');
  assert.equal(r.rule, 'edit-status');
});

test('Edit not touching status: is ignored', () => {
  const r = evaluateGuard(
    { tool_name: 'Edit', tool_input: { file_path: 'docs/plans/x.md', new_string: '## Some body change' } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test('Edit with an UNCHANGED status: line as anchor context is ignored', () => {
  // The health-repo false positive: adding `summary:` to frontmatter anchors
  // the edit on surrounding lines, so `status:` rides along unchanged in both
  // old_string and new_string. That is not a status edit.
  const r = evaluateGuard(
    {
      tool_name: 'Edit',
      tool_input: {
        file_path: 'docs/plans/x.md',
        old_string: 'status: active\nupdated: 2026-06-09',
        new_string: 'status: active\nsummary: one-liner\nupdated: 2026-06-09',
      },
    },
    config, notIncluded,
  );
  assert.equal(r, null, `unchanged status context must not fire; got ${JSON.stringify(r)}`);
});

test('Edit inserting a brand-new status: line fires', () => {
  const r = evaluateGuard(
    { tool_name: 'Edit', tool_input: { file_path: 'docs/plans/x.md', old_string: 'title: X', new_string: 'title: X\nstatus: active' } },
    config, notIncluded,
  );
  assert.equal(r.rule, 'edit-status');
});

test('MultiEdit edits[] changing a status: line fires', () => {
  const r = evaluateGuard(
    {
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: 'docs/plans/x.md',
        edits: [
          { old_string: '## Heading', new_string: '## New Heading' },
          { old_string: 'status: active', new_string: 'status: paused' },
        ],
      },
    },
    config, notIncluded,
  );
  assert.equal(r.rule, 'edit-status');
});

test('Write changing status: vs the file on disk fires; same status is ignored', () => {
  const onDisk = '---\nstatus: active\ntitle: X\n---\nbody\n';
  const deps = { isIgnored: () => false, readFile: () => onDisk };
  const changed = evaluateGuard(
    { tool_name: 'Write', tool_input: { file_path: 'docs/plans/x.md', content: '---\nstatus: archived\ntitle: X\n---\nbody\n' } },
    config, deps,
  );
  assert.equal(changed.rule, 'edit-status');
  const same = evaluateGuard(
    { tool_name: 'Write', tool_input: { file_path: 'docs/plans/x.md', content: '---\nstatus: active\ntitle: X\n---\nnew body\n' } },
    config, deps,
  );
  assert.equal(same, null, `unchanged status in a Write must not fire; got ${JSON.stringify(same)}`);
});

test('Write creating a NEW doc (nothing on disk) is ignored', () => {
  const deps = { isIgnored: () => false, readFile: () => { throw new Error('ENOENT'); } };
  const r = evaluateGuard(
    { tool_name: 'Write', tool_input: { file_path: 'docs/plans/new.md', content: '---\nstatus: planned\n---\n# New\n' } },
    config, deps,
  );
  assert.equal(r, null, `doc creation is not a status edit; got ${JSON.stringify(r)}`);
});

test('sed -i mutating status: in a managed doc is denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i '' 's/^status: active/status: archived/' docs/plans/x.md" } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'deny');
  assert.equal(r.rule, 'edit-status');
  assert.match(r.reason, /runlist set <status> docs\/plans\/x\.md/);
  assert.match(r.reason, /runlist new <type> <name> --status <status>/);
});

test('perl -pi mutating status: in a managed doc fires', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "perl -pi -e 's/status: active/status: paused/' docs/plans/x.md" } },
    config, notIncluded,
  );
  assert.equal(r.rule, 'edit-status');
});

test('gawk inplace mutating status: in a managed doc fires', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "gawk -i inplace '{sub(/status: active/, \"status: archived\")}1' docs/plans/x.md" } },
    config, notIncluded,
  );
  assert.equal(r.rule, 'edit-status');
});

test('sed without -i (stdout only) is not guarded', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed 's/status: active/status: archived/' docs/plans/x.md" } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test('sed -i on a managed doc NOT touching status is not guarded', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i '' 's/teh/the/g' docs/plans/x.md" } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

const statusDoc = '---\nstatus: active\n---\n[Service](service.md#operating-status-2026-11-16)\n';
const linkEdit = 's/service.md#operating-status-2026-11-16/service.md#operating-status-and-gaps-2026-10-29/';

for (const prefix of ['sed -i', "sed -i ''", 'command sed -i.bak -e', 'sed --in-place', 'sed --in-place=.bak']) {
  test(`link correction containing status preserves the lifecycle: ${prefix}`, () => {
    const filesRead = [];
    const r = evaluateGuard(
      { tool_name: 'Bash', tool_input: { command: `${prefix} '${linkEdit}' docs/plans/x.md` } },
      config, { ...notIncluded, gitCwd: '/repo', readFile: file => { filesRead.push(file); return statusDoc; } },
    );
    assert.equal(r, null);
    assert.deepEqual([...new Set(filesRead)], [path.resolve('/repo/docs/plans/x.md')]);
  });
}

test('supported substitutions cannot change a lifecycle value without naming status', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i 's/active/archived/' docs/plans/x.md" } },
    config, { ...notIncluded, readFile: () => statusDoc },
  );
  assert.equal(r?.decision, 'deny');
});

test('status in a link cannot exempt an edit that changes a status line', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: `sed -i '${linkEdit}' docs/plans/x.md` } },
    config, { ...notIncluded, readFile: () => '---\nstatus: service.md#operating-status-2026-11-16\n---\n' },
  );
  assert.equal(r?.decision, 'deny');
});

test('every managed target must preserve its status', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i 's/active/archived/g' docs/plans/a.md docs/plans/b.md" } },
    config, { ...notIncluded, readFile: file => file.endsWith('a.md') ? 'status: paused\n' : statusDoc },
  );
  assert.equal(r?.decision, 'deny');
});

test('an unreadable target cannot hide a known lifecycle change in another target', () => {
  for (const readable of ['a.md', 'b.md']) {
    const r = evaluateGuard(
      { tool_name: 'Bash', tool_input: { command: "sed -i 's/active/archived/' docs/plans/a.md docs/plans/b.md" } },
      config, { ...notIncluded, readFile: file => {
        if (file.endsWith(readable)) return statusDoc;
        throw new Error('unreadable');
      } },
    );
    assert.equal(r?.decision, 'deny', readable);
  }
});

test('long in-place flags still refuse actual status changes', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed --in-place=.bak 's/status/other/' docs/plans/x.md" } },
    config, { ...notIncluded, readFile: () => statusDoc },
  );
  assert.equal(r?.decision, 'deny');
});

test('unknown or unreadable status-related sed programs remain denied', () => {
  for (const command of [
    "sed -i 's/status/other/;e echo ignored' docs/plans/x.md",
    "sed -i -e 's/operating-status/other/' -e 's/active/archived/' docs/plans/x.md",
    "sed -i 's/status/other/' docs/plans/$TARGET.md",
    `sed -i '${linkEdit}' docs/plans/x.md`,
  ]) {
    const r = evaluateGuard(
      { tool_name: 'Bash', tool_input: { command } },
      config, { ...notIncluded, readFile: () => { throw new Error('unreadable'); } },
    );
    assert.equal(r?.decision, 'deny', command);
  }
});

test('sed previews preserve per-line dot and CRLF behavior', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i 's/operating.status/working-status/g' docs/plans/x.md" } },
    config, { ...notIncluded, readFile: () => '---\r\nstatus: operating-status\r\n---\r\noperating.status\r\n' },
  );
  assert.equal(r?.decision, 'deny');
});

test('oversized status-related targets keep the conservative refusal', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: `sed -i '${linkEdit}' docs/plans/x.md` } },
    config, { ...notIncluded, readFile: () => statusDoc + 'x'.repeat(256 * 1024) },
  );
  assert.equal(r?.decision, 'deny');
});

test('guard CLI previews real files without running the proposed sed commands', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'runlist-sed-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(root, 'runlist.config.mjs'), "export const root = 'docs';\n");
  const target = path.join(root, 'docs/plans/work.md');
  writeFileSync(target, statusDoc);
  const cli = fileURLToPath(new URL('../bin/runlist.mjs', import.meta.url));
  for (const [command, expected] of [
    [`sed -i '${linkEdit}' docs/plans/work.md`, 'allow'],
    [`sed --in-place '${linkEdit}' docs/plans/work.md`, 'allow'],
    ["sed -i 's/active/archived/' docs/plans/work.md", 'deny'],
    ["sed --in-place 's/status/other/' docs/plans/work.md", 'deny'],
    ["sed -i 's/operating-status/other/;e echo ignored' docs/plans/work.md", 'deny'],
    [`sed -i '${linkEdit}' docs/plans/missing.md`, 'deny'],
  ]) {
    const result = spawnSync(process.execPath, [cli, 'guard'], {
      cwd: root, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision ?? 'allow', expected, command);
    assert.equal(readFileSync(target, 'utf8'), statusDoc);
  }
});

test('sed -i on a non-managed file is not guarded', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: "sed -i '' 's/status: a/status: b/' src/config.json.md.bak" } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test('heredoc prose DESCRIBING sed -i status edits is not guarded', () => {
  // Saved-prompt bodies often describe the rules; the body is data, not a command.
  const command = [
    "runlist new prompt resume-foo - <<'EOF'",
    "Gotcha: never `sed -i 's/status: active/status: archived/' docs/plans/x.md` — use runlist set.",
    'EOF',
  ].join('\n');
  const r = evaluateGuard({ tool_name: 'Bash', tool_input: { command } }, config, notIncluded);
  assert.equal(r, null, `heredoc body must not trip the stream-editor rule; got ${JSON.stringify(r)}`);
});

test('quoted prose describing an in-place status edit is not guarded', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'echo "perl -pi status docs/plans/x.md"' } },
    config,
    notIncluded,
  );
  assert.equal(r, null);
});

for (const command of [
  "sudo sed -i '' 's/status: active/status: archived/' docs/plans/x.md",
  "env perl -pi -e 's/status: active/status: paused/' docs/plans/x.md",
  "command gawk -i inplace '{sub(/status: active/, \"status: archived\")}1' docs/plans/x.md",
  "MODE=safe sed -i '' 's/status: active/status: archived/' docs/plans/x.md",
]) {
  test(`wrapped stream editor is guarded: ${command.split(' ')[0]}`, () => {
    assert.equal(evaluateGuard(
      { tool_name: 'Bash', tool_input: { command } }, config, notIncluded,
    )?.rule, 'edit-status');
  });
}

test('normal commands and non-managed files produce no opinion', () => {
  assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, config, notIncluded), null);
  assert.equal(evaluateGuard({ tool_name: 'Read', tool_input: { file_path: 'src/index.mjs' } }, config, notIncluded), null);
  assert.equal(evaluateGuard({ tool_name: 'Bash', tool_input: { command: 'cat README.md' } }, config, notIncluded), null);
});

test('reading a plan (not a prompt) via cat is allowed', () => {
  // Plans are fine to read directly — only prompts must go through `dotmd use`.
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'cat docs/plans/auth.md' } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test('DOTMD_GUARD=0 disables all rules', () => {
  const prev = process.env.DOTMD_GUARD;
  process.env.DOTMD_GUARD = '0';
  try {
    const r = evaluateGuard(
      { tool_name: 'Bash', tool_input: { command: 'git add docs/prompts/foo.md' } },
      config, explicitPaths,
    );
    assert.equal(r, null);
  } finally {
    if (prev === undefined) delete process.env.DOTMD_GUARD; else process.env.DOTMD_GUARD = prev;
  }
});

test('prompt path in a NON-git segment does not deny the commit', () => {
  // The false positive that taught sessions to distrust legitimate commits:
  // `dotmd check` on a prompt in one segment, `git commit` of a plan in another.
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'runlist check docs/prompts/resume-x.md 2>&1 | tail -3; git commit -m "close plan" -- docs/plans/foo.md' } },
    config, notIncluded,
  );
  assert.equal(r, null, `prompt mention outside the git segment must not deny; got ${JSON.stringify(r)}`);
});

test('prompt path inside a quoted commit MESSAGE does not deny', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git commit -m "handoff saved to docs/prompts/resume-x.md" -- docs/plans/foo.md' } },
    config, notIncluded,
  );
  assert.equal(r, null, `prose mention in -m must not deny; got ${JSON.stringify(r)}`);
});

test('quoted commit prose containing shell separators remains one argument', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git commit -m "safe; prose | still message" -- src/app.mjs' } },
    config,
    { inspectGitPaths: (_subcommand, args) => args.includes('src/app.mjs') ? [] : ['docs/prompts/unrelated.md'] },
  );
  assert.equal(r, null);
});

test('git add of a QUOTED prompt path (no inner whitespace) is still denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add "docs/prompts/resume-x.md"' } },
    config, explicitPaths,
  );
  assert.equal(r.rule, 'commit-prompt');
  assert.equal(r.decision, 'deny');
});

test('git add of an escaped-space prompt path is denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add docs/prompts/resume\\ live.md' } },
    config,
    explicitPaths,
  );
  assert.equal(r?.rule, 'commit-prompt');
});

test('git add of a prompt in a LATER segment is denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'runlist check && git add docs/prompts/resume-x.md && git commit -m x' } },
    config, explicitPaths,
  );
  assert.equal(r.rule, 'commit-prompt');
});

test('creating a prompt via heredoc whose BODY mentions a prompt path is not warned', () => {
  // The canonical creation flow — the guard must not scold it.
  const command = [
    "cat <<'EOF' | runlist new prompt resume-y",
    'see docs/prompts/old-thing.md for context',
    'EOF',
  ].join('\n');
  const r = evaluateGuard({ tool_name: 'Bash', tool_input: { command } }, config, notIncluded);
  assert.equal(r, null, `heredoc body must not trip cat-prompt; got ${JSON.stringify(r)}`);
});

test('cat of a prompt piped onward still warns (segment-scoped, not pipe-blind)', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'cat docs/prompts/foo.md | head -5' } },
    config, notIncluded,
  );
  assert.equal(r.rule, 'cat-prompt');
  assert.match(r.reason, /runlist prompts show docs\/prompts\/foo\.md/);
});

test('git add of a non-prompt path is not denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add src/foo.mjs' } },
    config, notIncluded,
  );
  assert.equal(r, null);
});

test('git add of an ARCHIVED prompt is allowed (committable history)', () => {
  // Prompts archive into docs/prompts/archived/ by default. Those are history,
  // not session-local pending prompts — the guard must not block committing
  // them. Path built by concat so the literal does not trip the live guard.
  const archivedPath = 'docs/prompts/' + 'archived/resume-foo.md';
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add ' + archivedPath } },
    config, notIncluded,
  );
  assert.equal(r, null, `archived prompt commit must not be guarded; got ${JSON.stringify(r)}`);
});

test('reading an ARCHIVED prompt is not warned (history, not consumable)', () => {
  const archivedPath = 'docs/prompts/' + 'archived/resume-foo.md';
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'cat ' + archivedPath } },
    config, notIncluded,
  );
  assert.equal(r, null, `reading an archived prompt must not warn; got ${JSON.stringify(r)}`);
});

test('custom archive directory is treated as committable prompt history', () => {
  const custom = { ...config, archiveDir: 'history' };
  const pathInHistory = 'docs/prompts/history/resume-old.md';
  assert.equal(evaluateGuard(
    { tool_name: 'Read', tool_input: { file_path: pathInHistory } },
    custom,
    notIncluded,
  ), null);
  assert.equal(evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: `git add ${pathInHistory}` } },
    custom,
    { inspectGitPaths: () => [pathInHistory] },
  ), null);
});

// --- Windows backslash paths ---------------------------------------------
// On Windows the agent's tool payloads carry backslash-separated paths. The
// guard's `/`-based matching used to no-op on those, leaving protection silently
// absent. These pin the separator-agnostic behavior.

test('Edit changing status: in a backslash-path managed doc is denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Edit', tool_input: { file_path: 'docs\\plans\\x.md', old_string: 'status: active', new_string: 'status: archived' } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'deny');
  assert.equal(r.rule, 'edit-status');
});

test('git add of a backslash-path prompt is denied', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'git add docs\\prompts\\resume-foo.md' } },
    config, explicitPaths,
  );
  assert.equal(r.decision, 'deny');
  assert.equal(r.rule, 'commit-prompt');
});

test('cat of a backslash-path prompt warns', () => {
  const r = evaluateGuard(
    { tool_name: 'Bash', tool_input: { command: 'cat docs\\prompts\\foo.md' } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'warn');
  assert.equal(r.rule, 'cat-prompt');
});

test('Read on a backslash-path prompt warns', () => {
  const r = evaluateGuard(
    { tool_name: 'Read', tool_input: { file_path: 'docs\\prompts\\foo.md' } },
    config, notIncluded,
  );
  assert.equal(r.decision, 'warn');
  assert.equal(r.rule, 'read-prompt');
});

test('backslash-path ARCHIVED prompt is still allowed (history, not session-local)', () => {
  const archivedPath = 'docs\\prompts\\' + 'archived\\resume-foo.md';
  const r = evaluateGuard(
    { tool_name: 'Read', tool_input: { file_path: archivedPath } },
    config, notIncluded,
  );
  assert.equal(r, null, `archived backslash prompt must not be guarded; got ${JSON.stringify(r)}`);
});

// `docs/` and `prompts/` are common names: only this project's documents count.
function twoProjects() {
  const top = mkdtempSync(path.join(tmpdir(), 'runlist-guard-scope-'));
  const put = (name, text) => {
    const file = path.join(top, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  for (const name of ['app', 'other']) spawnSync('git', ['init', '-q', path.join(top, name)]);
  const repoRoot = path.join(top, 'app');
  return {
    top, put, repoRoot,
    config: { configFound: true, repoRoot, docsRoot: path.join(repoRoot, 'docs'), docsRoots: [path.join(repoRoot, 'docs')], excludeDirs: new Set(['vendor']) },
  };
}
const HEADER = '---\ntype: plan\nstatus: active\n---\n\n# X\n\nstatus: open\n';

test('a status edit is stopped only in a document this project manages, and only in its header', () => {
  const { top, put, repoRoot, config: scoped } = twoProjects();
  try {
    const plan = put('app/docs/plans/x.md', HEADER);
    const crlf = put('app/docs/plans/crlf.md', HEADER.replaceAll('\n', '\r\n'));
    const short = put('app/docs/plans/LONGNA~1.md', HEADER);
    const plain = put('app/docs/plain.md', '# Notes\n\nstatus: open\n');
    const code = put('app/src/docs/x.md', HEADER);
    const vendor = put('app/docs/vendor/x.md', HEADER);
    const other = put('other/docs/plans/x.md', HEADER);
    const run = (tool_name, tool_input, deps = {}) => evaluateGuard({ tool_name, tool_input }, scoped, { ...notIncluded, gitCwd: repoRoot, ...deps });
    const edit = (file_path, from, to) => run('Edit', { file_path, old_string: from, new_string: to })?.rule;
    const patch = (file, from, to) => run('apply_patch', { command: `*** Begin Patch\n*** Update File: ${file}\n-${from}\n+${to}\n*** End Patch` })?.rule;
    const sed = (file, from, to, deps) => run('Bash', { command: `sed -i 's/${from}/${to}/' "${file.replaceAll('\\', '/')}"` }, deps)?.rule;

    for (const file of [plan, crlf, short]) {
      assert.equal(edit(file, 'status: active', 'status: paused'), 'edit-status');
      assert.equal(patch(file, 'status: active', 'status: paused'), 'edit-status');
      assert.equal(sed(file, 'status: active', 'status: paused'), 'edit-status');
      assert.equal(edit(file, 'status: open', 'status: closed'), undefined, 'text in the body');
      assert.equal(patch(file, 'status: open', 'status: closed'), undefined, 'text in the body');
      assert.equal(sed(file, 'status: open', 'status: closed'), undefined, 'text in the body');
    }
    assert.equal(run('Write', { file_path: plan, content: HEADER.replace('active', 'paused') })?.rule, 'edit-status');
    assert.equal(run('Write', { file_path: plan, content: HEADER.replace('open', 'closed') }), null);
    for (const file of [plain, code, vendor, other]) {
      for (const from of ['status: active', 'status: open']) {
        assert.equal(edit(file, from, 'status: new'), undefined, file);
        assert.equal(patch(file, from, 'status: new'), undefined, file);
        assert.equal(sed(file, from, 'status: new'), undefined, file);
      }
    }
    // A relative path follows the folder the command runs in.
    assert.equal(sed('docs/plans/x.md', 'status: active', 'status: new', { gitCwd: repoRoot }), 'edit-status');
    assert.equal(run('Bash', { command: "cd ../other && sed -i 's/status: active/status: new/' docs/plans/x.md" }), null);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test('a prompts folder that is not runlist\'s is left alone', () => {
  const { top, put, repoRoot, config: scoped } = twoProjects();
  try {
    const saved = '---\ntype: prompt\nstatus: pending\n---\n\nGo on.\n';
    put('app/docs/prompts/resume-a.md', saved);
    put('app/docs/prompts/notes.md', '# My notes\n');
    put('app/src/prompts/system.md', 'You are helpful.\n');
    put('app/src/prompts/typed.md', saved);
    put('app/prompts/old.md', saved);
    put('app/prompts/mine.md', '# Mine\n');
    put('other/docs/prompts/resume-b.md', saved);
    const read = file => evaluateGuard({ tool_name: 'Read', tool_input: { file_path: path.join(top, file) } }, scoped, { gitCwd: repoRoot })?.rule;
    const add = command => evaluateGuard({ tool_name: 'Bash', tool_input: { command } }, scoped, { gitCwd: repoRoot });

    assert.equal(read('app/docs/prompts/resume-a.md'), 'read-prompt');
    assert.equal(read('app/prompts/old.md'), 'read-prompt');
    for (const file of ['app/docs/prompts/notes.md', 'app/src/prompts/system.md', 'app/src/prompts/typed.md', 'app/prompts/mine.md', 'other/docs/prompts/resume-b.md']) {
      assert.equal(read(file), undefined, file);
    }
    assert.equal(add('git add src'), null);
    // Git names files from its top, whatever folder it runs in.
    const fromSource = name => evaluateGuard({ tool_name: 'Bash', tool_input: { command: 'git commit -a' } }, scoped, { gitCwd: path.join(repoRoot, 'src'), inspectGitPaths: () => [name] })?.rule;
    assert.equal(fromSource('docs/prompts/resume-a.md'), 'commit-prompt');
    assert.equal(fromSource('src/prompts/system.md'), undefined);
    const all = add('git add -A');
    assert.equal(all?.rule, 'commit-prompt');
    assert.doesNotMatch(all.detail, /system|typed|notes|mine/);
    assert.equal(add('git -C ../other add -A'), null);
    // From a folder below the top, too, and for a prompt Git ignores.
    const below = command => evaluateGuard({ tool_name: 'Bash', tool_input: { command } }, scoped, { gitCwd: path.join(repoRoot, 'src') })?.rule;
    assert.equal(below('git add -A'), 'commit-prompt');
    assert.equal(below('git add ../docs/prompts/resume-a.md'), 'commit-prompt');
    assert.equal(below('git add prompts'), undefined);
    put('app/.gitignore', 'docs/prompts/\n');
    assert.equal(below('git add ../docs/prompts'), undefined);
    assert.equal(below('git add -f ../docs/prompts'), 'commit-prompt');
  } finally { rmSync(top, { recursive: true, force: true }); }
});
