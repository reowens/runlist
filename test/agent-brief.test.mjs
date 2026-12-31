import { describe, it, afterEach } from 'node:test';
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { citedPaths, MAX_CITED_PATHS, sectionBrief } from '../src/agent-brief.mjs';
import { readSection } from '../src/brief.mjs';
import { resolveConfig } from '../src/config.mjs';
import { builtinHandoffTemplate } from '../src/prompt-handoff.mjs';
import { validateTemplate } from '../src/template-store.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
const TMP = realpathSync(os.tmpdir());
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

const env = () => ({ ...process.env, NO_COLOR: '1', RUNLIST_JOURNAL: '0', GIT_CEILING_DIRECTORIES: TMP });
const git = args => spawnSync('git', args, { cwd: tmpDir, encoding: 'utf8', env: env() });
const run = args => spawnSync(process.execPath, [BIN, ...args], { cwd: tmpDir, encoding: 'utf8', env: env() });

function write(rel, text) {
  mkdirSync(path.dirname(path.join(tmpDir, rel)), { recursive: true });
  writeFileSync(path.join(tmpDir, rel), text);
}

const PLAN = [
  '---', 'type: plan', 'status: active', '---', '# Shelf', '',
  '## Phase 1: Measure', '',
  '- [ ] Read `src/alpha.mjs:3-4` and the [notes](../notes/beta.md#top).',
  '- [ ] Then src/alpha.mjs, lib/gamma.txt and `missing/none.mjs`, not https://example.com/x/y.js.',
  '- [ ] This plan is [itself](shelf.md); `src/alpha.mjs:3-4` again.',
  '',
  '## Phase 2: Hang', '',
  'Nothing cited, and `$&` and {{paths}} stay as written.', '',
].join('\n');

function setup({ repository = true, planning = true } = {}) {
  tmpDir = mkdtempSync(path.join(TMP, 'runlist-agent-brief-'));
  write('runlist.config.mjs', planning ? "export const root = 'docs';\n" : "export const mode = 'handoffs';\n");
  write('docs/plans/shelf.md', PLAN);
  write('docs/notes/beta.md', '# Beta\n');
  write('src/alpha.mjs', 'export const a = 1;\n');
  write('lib/gamma.txt', 'g\n');
  if (repository) {
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'Test']);
    git(['add', '-A']);
    git(['commit', '-qm', 'init']);
  }
}

describe('citedPaths', () => {
  it('reads link targets, backticked and bare paths, keeps suffixes, and drops misses, duplicates and the document', () => {
    setup({ repository: false });
    const rows = PLAN.split('\n').map((text, i) => ({ line: i + 1, text }));
    deepStrictEqual(citedPaths(rows, { repoRoot: tmpDir, docPath: 'docs/plans/shelf.md' }),
      ['src/alpha.mjs:3-4', 'docs/notes/beta.md', 'lib/gamma.txt']);
  });

  it('lists a file once where it is first cited, with its suffixes in first-seen order', () => {
    setup({ repository: false });
    const rows = [
      { line: 1, text: '`src/alpha.mjs`, then `lib/gamma.txt`.' },
      { line: 2, text: 'src/alpha.mjs:1-2 and `src/alpha.mjs:9`, `src/alpha.mjs:1-2` again, and `lib/gamma.txt`.' },
    ];
    deepStrictEqual(citedPaths(rows, { repoRoot: tmpDir, docPath: 'docs/plans/shelf.md' }), ['src/alpha.mjs:1-2, :9', 'lib/gamma.txt']);
  });

  it('resolves from the repo root before the document folder, and stops at the cap', () => {
    setup({ repository: false });
    write('docs/plans/src/alpha.mjs', 'shadow\n');
    deepStrictEqual(citedPaths([{ line: 1, text: '`src/alpha.mjs`' }], { repoRoot: tmpDir, docPath: 'docs/plans/shelf.md' }), ['src/alpha.mjs']);
    for (let i = 0; i < MAX_CITED_PATHS + 5; i++) write(`many/f${i}.txt`, 'x\n');
    const many = Array.from({ length: MAX_CITED_PATHS + 5 }, (_, i) => `\`many/f${i}.txt\``).join(' ');
    const capped = citedPaths([{ line: 1, text: `${many} \`many/f0.txt:7\`` }], { repoRoot: tmpDir, docPath: 'docs/plans/shelf.md' });
    strictEqual(capped.length, MAX_CITED_PATHS);
    deepStrictEqual([capped[0], capped.at(-1)], ['many/f0.txt:7', `many/f${MAX_CITED_PATHS - 1}.txt`]);
  });
});

describe('runlist show --agent-brief', () => {
  it('prints the bare outline with both placeholders as a comment', () => {
    setup();
    const res = run(['show', '--agent-brief']);
    strictEqual(res.status, 0, res.stderr);
    const headings = res.stdout.split('\n').filter(l => l.startsWith('## '));
    deepStrictEqual(headings, ['## Goal', '## Code map', '## Already decided', '## Scope', '## Checks', '## Plan section']);
    strictEqual(res.stdout.match(/No plan section quoted/g).length, 2);
    doesNotMatch(res.stdout, /\{\{/);
  });

  it('quotes a section under a stamp and lists the files it cites', () => {
    setup();
    const head = git(['log', '-1', '--format=%h']).stdout.trim();
    const res = run(['show', 'docs/plans/shelf.md', '--section', 'Phase 1', '--agent-brief']);
    strictEqual(res.status, 0, res.stderr);
    match(res.stdout, new RegExp(`^Quoted from docs/plans/shelf\\.md lines 7 to 12 \\(## Phase 1: Measure\\), last committed in ${head}\\.$`, 'm'));
    match(res.stdout, /^ 9\t- \[ \] Read `src\/alpha\.mjs:3-4`/m);
    match(res.stdout, /## Code map\n(?:<!--.*-->\n)+- `src\/alpha\.mjs:3-4`\n- `docs\/notes\/beta\.md`\n- `lib\/gamma\.txt`\n\n## Already decided/);
    ok(res.stdout.indexOf('Quoted from') > res.stdout.indexOf('## Plan section'));
  });

  it('says when the file has uncommitted changes, is untracked, or sits outside Git', () => {
    setup();
    write('docs/plans/shelf.md', PLAN.replace('# Shelf', '# Shelf, edited'));
    match(run(['show', 'shelf', '--section', 'Phase 2', '--agent-brief']).stdout, /last committed in [0-9a-f]+\. The file has uncommitted changes since that commit\./);
    write('docs/plans/loose.md', '# Loose\n\n## Only\n\nText.\n');
    match(run(['show', 'docs/plans/loose.md', '--section', 'Only', '--agent-brief']).stdout, /\(## Only\)\. The file is not tracked by Git, so no commit is named\./);
    rmSync(tmpDir, { recursive: true, force: true });
    setup({ repository: false });
    const res = run(['show', 'shelf', '--section', 'Phase 2', '--agent-brief', '--json']);
    strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    strictEqual(out.commit, null);
    match(out.brief, /Not in a Git repository, so no commit is named\./);
    match(out.brief, /<!-- The section cites no file on disk\. -->/);
    match(out.brief, /`\$&` and \{\{paths\}\} stay as written/);
  });

  it('says a quote cut by the read caps is cut, with the command that continues it', async () => {
    setup();
    const config = await resolveConfig(tmpDir);
    const read = readSection(PLAN, 'Phase 1', { limits: { sectionLines: 2, sectionBytes: 1e6 } });
    const { brief, lines } = sectionBrief(config, 'docs/plans/shelf.md', 'Phase 1', read);
    deepStrictEqual(lines, { from: 7, to: 8 });
    match(brief, /^Quoted from docs\/plans\/shelf\.md lines 7 to 8 of 7 to 12 \(## Phase 1: Measure\)/m);
    match(brief, /^\(cut at line 8; the section runs to 12\. Next: runlist show docs\/plans\/shelf\.md --section "Phase 1" --from 9\)$/m);
  });

  it('prints the result as data, with nulls when there is no file', () => {
    setup();
    const res = run(['show', 'shelf', '--section', 'Phase 1', '--agent-brief', '--json']);
    strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    deepStrictEqual(Object.keys(out), ['operation', 'origin', 'path', 'heading', 'lines', 'commit', 'paths', 'brief']);
    deepStrictEqual([out.operation, out.origin, out.path, out.heading, out.lines], ['agent-brief', 'Built-in', 'docs/plans/shelf.md', 'Phase 1: Measure', { from: 7, to: 12 }]);
    strictEqual(out.commit, git(['log', '-1', '--format=%h']).stdout.trim());
    deepStrictEqual(out.paths, ['src/alpha.mjs:3-4', 'docs/notes/beta.md', 'lib/gamma.txt']);
    const bare = JSON.parse(run(['show', '--agent-brief', '--json']).stdout);
    deepStrictEqual({ ...bare, brief: null }, { operation: 'agent-brief', origin: 'Built-in', path: null, heading: null, lines: { from: null, to: null }, commit: null, paths: null, brief: null });
  });

  it('prints the outline of a file named without a section, and the command that briefs from one', () => {
    setup();
    const res = run(['show', 'shelf', '--agent-brief']);
    strictEqual(res.status, 0, res.stderr);
    match(res.stdout, /^A brief quotes one section, so name one: runlist show docs\/plans\/shelf\.md --section "<heading>" --agent-brief$/m);
    const plain = run(['show', 'shelf']).stdout.split('\n').filter(line => !line.startsWith('One section:'));
    deepStrictEqual(res.stdout.split('\n').filter(line => !line.startsWith('A brief quotes')), plain);
    write('docs/plans/shelf.md', PLAN.replace('## Phase 2: Hang', '### Phase 2: Hang'));
    match(run(['show', 'shelf', '--agent-brief']).stdout, /--section "Phase 2: Hang" --agent-brief$/m);
  });

  it('refuses the forms it does not take, and fails a missing heading as --section does', () => {
    setup();
    for (const args of [
      ['shelf', '--agent-brief', '--json'],
      ['shelf', '--agent-brief', '--card'],
      ['shelf', '--agent-brief', '--from', '8'],
      ['shelf', 'docs/notes/beta.md', '--agent-brief'],
      ['shelf', 'docs/notes/beta.md', '--section', 'Phase 1', '--agent-brief'],
      ['shelf', '--section', 'Phase 1', '--agent-brief', '--card'],
      ['shelf', '--section', 'Phase 1', '--agent-brief', '--all'],
      ['shelf', '--section', 'Phase 1', '--agent-brief', '--frontmatter'],
      ['shelf', '--section', 'Phase 1', '--agent-brief', '--from', '8'],
      ['--section', 'Phase 1', '--agent-brief'],
    ]) {
      const res = run(['show', ...args]);
      ok(res.status !== 0, args.join(' '));
      match(res.stderr, /runlist show <file> --section "<heading>" --agent-brief/, args.join(' '));
    }
    const plain = run(['show', 'shelf', '--section', 'Nowhere']);
    const brief = run(['show', 'shelf', '--section', 'Nowhere', '--agent-brief']);
    strictEqual(brief.status, plain.status);
    strictEqual(brief.stderr, plain.stderr);
    strictEqual(brief.stdout, '');
    const json = run(['show', 'shelf', '--section', 'Nowhere', '--agent-brief', '--json']);
    strictEqual(json.status, 1);
    strictEqual(JSON.parse(json.stdout).error, 'no heading matches');
    strictEqual(run(['show', 'shelf', '--section', 'Phase', '--agent-brief']).stderr, run(['show', 'shelf', '--section', 'Phase']).stderr);
  });

  it('uses a saved outline from runlist.templates.json, filled where it keeps the placeholders', () => {
    setup();
    write('runlist.templates.json', JSON.stringify({ version: 1, templates: { 'handoff:brief': { source: '## Task\n\n## Files\n{{paths}}\n' } } }));
    const res = run(['show', 'shelf', '--section', 'Phase 1', '--agent-brief', '--json']);
    strictEqual(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    strictEqual(out.origin, 'runlist.templates.json');
    match(out.brief, /^## Task\n\n## Files\n<!-- Cited by the section/);
    doesNotMatch(out.brief, /Quoted from/);
  });

  it('drops plan wording with planning off', () => {
    setup({ planning: false });
    const res = run(['show', '--agent-brief']);
    strictEqual(res.status, 0, res.stderr);
    match(res.stdout, /^## Source section$/m);
    doesNotMatch(res.stdout, /\bplan\b/i);
    doesNotMatch(builtinHandoffTemplate('handoff:brief', { planning: false }), /\bplan\b/i);
  });
});

describe('handoff:brief outline validation', () => {
  it('allows only paths and section, and neither is required', () => {
    validateTemplate('handoff:brief', '## Goal\n{{paths}}\n{{section}}\n');
    validateTemplate('handoff:brief', '## Goal\n');
    for (const bad of ['## Goal\n{{parent_prompt}}\n', '## Goal\n{{title}}\n', '---\nparent_prompt: resume-x\n---\n## Goal\n']) {
      let refused = false;
      try { validateTemplate('handoff:brief', bad); } catch (error) { refused = error.code === 'invalid-template'; }
      ok(refused, bad);
    }
    let refused = false;
    try { validateTemplate('handoff:resume', '## Resume\n{{paths}}\n'); } catch { refused = true; }
    ok(refused, 'paths belongs to the agent brief only');
  });
});
