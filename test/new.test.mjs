import { deepStrictEqual } from 'node:assert';
import { extractFrontmatter, parseSimpleFrontmatter } from '../src/frontmatter.mjs';
import { describe, it, afterEach } from 'node:test';
import { strictEqual, ok, rejects } from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { resolveConfig } from '../src/config.mjs';
import { runNew } from '../src/new.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
let tmpDir;

function run(args, opts = {}) {
  return spawnSync('node', [BIN, ...args], {
    cwd: tmpDir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    ...opts,
  });
}

function setupProject() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
  mkdirSync(path.join(tmpDir, '.git'));
  const docsDir = path.join(tmpDir, 'docs');
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';`);
  return docsDir;
}

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('dotmd new — type-first CLI', () => {
  it('replaces an adopted draft status using target-type config while keeping valid statuses', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-new-adopt-'));
    strictEqual(spawnSync('git', ['init', '-q'], { cwd: tmpDir }).status, 0);
    mkdirSync(path.join(tmpDir, 'notes'));
    writeFileSync(path.join(tmpDir, 'notes/widget.md'), '# Widget\n\nSynthetic content.\n');
    const adopted = run(['setup', '--adopt', 'notes/widget.md', '--docs-root', 'notes', '--yes']);
    strictEqual(adopted.status, 0, adopted.stdout + adopted.stderr);
    const created = run(['new', 'plan', 'widget-v2', '@notes/widget.md']);
    strictEqual(created.status, 0, created.stderr);
    ok(created.stdout.includes('status `draft` is not a plan status; using `planned`'));
    ok(readFileSync(path.join(tmpDir, 'notes/plans/widget-v2.md'), 'utf8').includes('status: planned'));
    strictEqual(run(['check']).status, 0);
    const valid = run(['new', 'doc', 'widget-copy', '@notes/widget.md']);
    strictEqual(valid.status, 0, valid.stderr);
    ok(readFileSync(path.join(tmpDir, 'notes/widget-copy.md'), 'utf8').includes('status: draft'));
    writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), `export const root = 'notes';
export const types = { plan: { statuses: ['ready', 'finished'] } };`);
    const custom = run(['new', 'plan', 'widget-custom', '@notes/widget.md']);
    strictEqual(custom.status, 0, custom.stderr);
    ok(custom.stdout.includes('status `draft` is not a plan status; using `ready`'));
    ok(readFileSync(path.join(tmpDir, 'notes/plans/widget-custom.md'), 'utf8').includes('status: ready'));
  });

  describe('type defaults', () => {
    it('`dotmd new <name>` (no type) defaults to doc with enriched template', () => {
      const docsDir = setupProject();
      const r = run(['new', 'my-feature']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'my-feature.md'), 'utf8');
      ok(content.includes('type: doc'), 'type is doc');
      ok(content.includes('# My Feature'));
      // Enriched frontmatter (block-form empty lists — parser treats bare key as [])
      ok(/^modules:\s*$/m.test(content), 'has modules');
      ok(/^surfaces:\s*$/m.test(content), 'has surfaces');
      ok(content.includes('domain:'), 'has domain');
      ok(content.includes('audience: internal'), 'has audience');
      ok(/^related_plans:\s*$/m.test(content), 'has related_plans');
      ok(/^related_docs:\s*$/m.test(content), 'has related_docs');
      // Body skeleton
      ok(content.includes('> One-line summary'), 'has blurb placeholder');
      ok(content.includes('## Overview'), 'has Overview');
      ok(content.includes('## Version History'), 'has Version History');
      ok(content.includes('## Related Documentation'), 'has Related Documentation');
      // First Version History entry references the create timestamp
      ok(/\*\*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\*\* Created\./.test(content), 'VH seeded');
    });

    it('`dotmd new doc <name>` explicit doc — same enriched shape', () => {
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'auth-notes']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'auth-notes.md'), 'utf8');
      ok(content.includes('type: doc'));
      ok(content.includes('## Overview'));
      ok(content.includes('## Version History'));
    });

    it('`dotmd new plan <name>` creates a plan under docs/plans/', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'auth-revamp']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const planPath = path.join(docsDir, 'plans', 'auth-revamp.md');
      ok(existsSync(planPath), 'saved under docs/plans/');
      const content = readFileSync(planPath, 'utf8');
      ok(content.includes('type: plan'));
      ok(content.includes('status: planned'), 'defaults to planned — `dotmd use` starts it');
    });

    it('`--status` still overrides the planned default', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'hot-fix', '--status', 'active']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'hot-fix.md'), 'utf8');
      ok(content.includes('status: active'));
      ok(!content.includes('status: planned'));
      ok(content.includes('## Phases'));
      ok(content.includes('## Version History'));
      ok(/created: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.test(content), 'ISO timestamp');
    });

    it('`dotmd new plan <name> "body"` lands body under `## Problem`', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'payments-rewrite', 'Existing flow leaks PII on retry.']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'payments-rewrite.md'), 'utf8');
      // Body content lives in the Problem section, not on top of the scaffold
      const problemIdx = content.indexOf('## Problem');
      const goalsIdx = content.indexOf('## Goals');
      ok(problemIdx !== -1 && goalsIdx > problemIdx, 'Problem precedes Goals');
      const problemSection = content.slice(problemIdx, goalsIdx);
      ok(problemSection.includes('Existing flow leaks PII on retry.'), 'body content under Problem');
    });

    it('`dotmd new plan` preserves the scaffolded outline below `## Problem`', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'scaffold-check', 'short body']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'scaffold-check.md'), 'utf8');
      // Frontmatter intact
      ok(content.includes('type: plan'));
      ok(content.includes('next_step:'));
      // All scaffolded sections present in expected order
      const sections = ['## Problem', '## Goals', '## Ownership and handoffs', '## Non-Goals', '## What Exists Today', '## Constraints', '## Decisions', '## Open Questions', '## Phases', '## Deferred', '## Version History', '## Closeout'];
      let cursor = 0;
      for (const s of sections) {
        const idx = content.indexOf(s, cursor);
        ok(idx !== -1, `section missing: ${s}`);
        ok(idx >= cursor, `section out of order: ${s}`);
        cursor = idx + s.length;
      }
      const ownership = content.slice(content.indexOf('## Ownership and handoffs'), content.indexOf('## Non-Goals'));
      strictEqual((content.match(/^## Ownership and handoffs$/gm) ?? []).length, 1);
      ok(ownership.includes('roadmap → hub → plan → child plan'), 'ownership shows the planning tree');
      ok(ownership.includes('`runlist lists add <hub> <plan>`'), 'ownership explains ordered hub membership');
      ok(ownership.includes('`runlist parent <child-plan> <plan>`'), 'ownership explains plan ancestry');
      ok(ownership.includes('`parent_plan`') && ownership.includes('`related_plans`'), 'ownership explains the relationship fields');
    });

    // The `doc` template had the same slot-nesting problem plans were fixed for,
    // and nothing caught it: an authored document landed under `## Overview`,
    // beneath the scaffold's own `# Title` and a placeholder summary, with the
    // skeleton's trailing sections after a document that had already ended.
    it('full-body shortcut applies to `doc` too: an authored body is not re-wrapped', () => {
      const docsDir = setupProject();
      const body = '# My Real Title\n\nOpening the author wrote.\n\n## Findings\n\nContent.';
      const r = run(['new', 'doc', 'authored-doc', body]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'authored-doc.md'), 'utf8');
      ok(content.includes('type: doc'));
      // The author's own title survives, and is the only one.
      strictEqual((content.match(/^# .+$/gm) || []).length, 1, 'exactly one H1');
      ok(content.includes('# My Real Title'));
      // No scaffold wrapper around a document that already had a shape.
      ok(!content.includes('## Overview'), 'authored body must not be nested in the scaffold slot');
      ok(!content.includes('One-line summary of what this doc covers'), 'no placeholder summary');
      strictEqual((content.match(/^## Findings$/gm) || []).length, 1, 'Findings appears once');
    });

    // Section-content (no `## ` heading) is not a document — it still flows into
    // the scaffold's slot, which is the behavior most `new doc` calls rely on.
    it('doc scaffold still wraps a body that is only section content', () => {
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'scoped-doc', 'just a sentence of content']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'scoped-doc.md'), 'utf8');
      ok(content.includes('## Overview'), 'scaffold still applies');
      ok(content.includes('just a sentence of content'));
      ok(content.includes('## Version History'));
    });

    it('full-body shortcut: body containing `## Section` headings skips the scaffold ladder (A2 polish)', () => {
      const docsDir = setupProject();
      const body = '## Problem\nthe real problem\n\n## Goals\n- ship\n\n## Phases\n### Phase 1 — do ⬜';
      const r = run(['new', 'plan', 'full-body', body]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'full-body.md'), 'utf8');
      // Frontmatter still emitted
      ok(content.includes('type: plan'));
      // Each user-authored section appears exactly once — no duplicate empty
      // scaffold version sitting below.
      strictEqual((content.match(/^## Problem$/gm) || []).length, 1, 'Problem should appear once');
      strictEqual((content.match(/^## Goals$/gm) || []).length, 1, 'Goals should appear once');
      strictEqual((content.match(/^## Phases$/gm) || []).length, 1, 'Phases should appear once');
      // Scaffold-only sections (Non-Goals, What Exists Today, Closeout, etc.)
      // are dropped — the agent authored a complete body and got it through.
      ok(!content.includes('## Ownership and handoffs'), 'authored plan keeps its own sections');
      ok(!content.includes('## Non-Goals'), 'scaffold-only sections should be dropped');
      ok(!content.includes('## Closeout'), 'scaffold-only sections should be dropped');
      // Title still emitted by the scaffold (body had no `# X`).
      ok(content.includes('# Full Body'), 'title from name arg should still be emitted');
    });

  });

  describe('prompt type', () => {
    it('`dotmd new prompt <name> "body"` creates prompt with inline body', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'quick-thought', 'look at X tomorrow']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      // Default destination is docs/prompts/<name>.md
      const promptPath = path.join(docsDir, 'prompts', 'quick-thought.md');
      ok(existsSync(promptPath), 'prompt saved under docs/prompts/');
      const content = readFileSync(promptPath, 'utf8');
      ok(content.includes('type: prompt'));
      ok(content.includes('status: pending'));
      ok(content.includes('runlist_version:'), 'has runlist_version stamp');
      ok(content.includes('look at X tomorrow'), 'body content present');
      ok(/created: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.test(content), 'ISO timestamp');
    });

    it('refuses to create prompt without body', () => {
      setupProject();
      const r = run(['new', 'prompt', 'no-body']);
      strictEqual(r.status, 1);
      ok(r.stderr.includes('requires a body'), 'reports missing body');
    });

    it('accepts body via --body (canonical flag)', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'flag-body', '--body', 'body-flag content']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'flag-body.md'), 'utf8');
      ok(content.includes('body-flag content'));
    });

    it('accepts body via --message (back-compat alias)', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'msg-alias', '--message', 'message-alias content']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'msg-alias.md'), 'utf8');
      ok(content.includes('message-alias content'));
    });

    it('accepts body via - (explicit stdin marker)', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'stdin-body', '-'], { input: 'piped\nbody\n' });
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'stdin-body.md'), 'utf8');
      ok(content.includes('piped'));
      ok(content.includes('body'));
    });

    // `@-` composes the two documented spellings and used to take the `@` branch,
    // hunting for a file named `-` while a valid heredoc sat unread on stdin.
    it('accepts body via @- (the composed stdin spelling)', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'at-dash-body', '@-'], { input: 'body behind @-\n' });
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'at-dash-body.md'), 'utf8');
      ok(content.includes('body behind @-'));
    });

    it('reports @- as a stdin source, not a file, when a template rejects the body', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const templates = {
          'plan': {
            description: 'Override built-in plan, opted out of body input',
            defaultStatus: 'active',
            frontmatter: (s, d) => \`type: plan\\nstatus: \${s}\\ncreated: \${d}\\nupdated: \${d}\`,
            body: (t) => \`\\n# \${t}\\n\`,
          },
        };
        export const root = 'docs';
      `);
      const r = run(['new', 'plan', 'at-dash-source', '@-'], { input: 'discarded\n' });
      strictEqual(r.status, 1, `should fail. stderr: ${r.stderr}`);
      ok(r.stderr.includes('stdin'), `error should attribute @- to stdin, not a file: ${r.stderr}`);
    });

    // A file genuinely named `-` is spelled `./-`, which must still take the file branch.
    it('reads ./- as a real file rather than stdin', () => {
      const docsDir = setupProject();
      writeFileSync(path.join(tmpDir, '-'), 'contents of a file literally named dash\n');
      const r = run(['new', 'prompt', 'dot-slash-dash', '@./-']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'dot-slash-dash.md'), 'utf8');
      ok(content.includes('contents of a file literally named dash'));
    });

    it('auto-consumes piped stdin when no body arg/flag is given', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'auto-stdin'], { input: 'piped body via auto-detect\n' });
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'auto-stdin.md'), 'utf8');
      ok(content.includes('piped body via auto-detect'));
    });

    it('accepts body via @path', () => {
      const docsDir = setupProject();
      const srcPath = path.join(tmpDir, 'src-body.md');
      writeFileSync(srcPath, 'from-file content\n');
      const r = run(['new', 'prompt', 'file-body', `@${srcPath}`]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'file-body.md'), 'utf8');
      ok(content.includes('from-file content'));
    });

    it('prompts get pending status by default', () => {
      const docsDir = setupProject();
      run(['new', 'prompt', 'default-status', 'body']);
      const content = readFileSync(path.join(docsDir, 'prompts', 'default-status.md'), 'utf8');
      ok(content.includes('status: pending'));
    });

    it('freshly-created prompts pass `dotmd check` cleanly', () => {
      // Pre-fix: `new prompt` produced a doc with 1 error (missing `updated`)
      // and 2 warnings (missing `title`, missing `summary`). The tool's own
      // outputs failed its own validators. Template now sets `updated` and
      // the validator exempts `type: prompt` from title/summary checks.
      setupProject();
      const r = run(['new', 'prompt', 'fresh-prompt', 'body content']);
      strictEqual(r.status, 0, `new failed: ${r.stderr}`);
      const check = run(['check']);
      strictEqual(check.status, 0, `check failed: stdout=${check.stdout}\nstderr=${check.stderr}`);
      ok(!check.stdout.includes('Missing frontmatter `updated`'), 'no updated error');
      ok(!check.stdout.includes('Missing `title`'), 'no title warning');
      ok(!check.stdout.includes('Missing `summary`'), 'no summary warning');
    });
  });

  describe('flags + edge cases', () => {
    it('slugifies names with spaces and special chars', () => {
      const docsDir = setupProject();
      run(['new', 'doc', 'My Cool Feature!']);
      ok(existsSync(path.join(docsDir, 'my-cool-feature.md')));
    });

    it('--status flag sets status (per-type valid value)', () => {
      const docsDir = setupProject();
      run(['new', 'doc', 'review-thing', '--status', 'review']);
      const content = readFileSync(path.join(docsDir, 'review-thing.md'), 'utf8');
      ok(content.includes('status: review'));
    });

    it('rejects --status that is not valid for the type', () => {
      setupProject();
      const r = run(['new', 'doc', 'bad', '--status', 'planned']);
      strictEqual(r.status, 1);
      ok(r.stderr.includes('Invalid status'), 'reports type-specific rejection');
    });

    it('--title overrides auto-derived title', () => {
      const docsDir = setupProject();
      run(['new', 'doc', 'slug-name', '--title', 'Custom Title']);
      const content = readFileSync(path.join(docsDir, 'slug-name.md'), 'utf8');
      ok(content.includes('# Custom Title'));
    });

    it('refuses to overwrite existing file', () => {
      const docsDir = setupProject();
      writeFileSync(path.join(docsDir, 'exists.md'), '---\nstatus: active\n---\n# Exists\n');
      const r = run(['new', 'doc', 'exists']);
      strictEqual(r.status, 1);
      ok(r.stderr.includes('already exists'));
    });

    it('--dry-run does not create file', () => {
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'dry-test', '--dry-run']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(r.stdout.includes('Would create'));
      ok(!existsSync(path.join(docsDir, 'dry-test.md')));
    });

    it('rejects entirely unknown status', () => {
      setupProject();
      const r = run(['new', 'doc', 'bad-status', '--status', 'nonsense']);
      strictEqual(r.status, 1);
      ok(r.stderr.includes('Invalid status'));
    });

    it('rejects unknown type-name-shaped argument as the name fallback', () => {
      // If the first positional isn't a known type, it's treated as the doc name.
      const docsDir = setupProject();
      run(['new', 'not-a-type']);
      ok(existsSync(path.join(docsDir, 'not-a-type.md')));
    });

    it('--list-types shows registered types', () => {
      setupProject();
      const r = run(['new', '--list-types']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(r.stdout.includes('plan'));
      ok(r.stdout.includes('doc'));
      ok(r.stdout.includes('prompt'));
    });

    it('handles path input by creating in the specified directory', () => {
      const docsDir = setupProject();
      mkdirSync(path.join(docsDir, 'plans'), { recursive: true });
      const r = run(['new', 'plan', 'docs/plans/feature']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(docsDir, 'plans', 'feature.md')));
    });

    it('config-registered custom types still work', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const root = 'docs';
        export const templates = {
          spike: {
            description: 'Timeboxed investigation',
            frontmatter: (s, d) => \`type: doc\\nstatus: \${s}\\nupdated: \${d}\\ntimebox: 2d\`,
            body: (t) => \`\\n# \${t}\\n\\n## Hypothesis\\n\\n\\n\`,
          },
        };
      `);
      const r = run(['new', 'spike', 'my-spike']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'my-spike.md'), 'utf8');
      ok(content.includes('timebox: 2d'));
      ok(content.includes('## Hypothesis'));
    });
  });

  describe('flat-array root routing (issue #7)', () => {
    function setupFlatArrayProject() {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'prompts'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'modules'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = ['docs/plans', 'docs/modules', 'docs/prompts'];`,
      );
    }

    it('builtin `prompt` lands in the `prompts` root, not `docs/plans` (the first root)', () => {
      setupFlatArrayProject();
      const r = run(['new', 'prompt', 'resume-foo', 'body content']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(
        existsSync(path.join(tmpDir, 'docs', 'prompts', 'resume-foo.md')),
        'lands in docs/prompts/',
      );
      ok(
        !existsSync(path.join(tmpDir, 'docs', 'plans', 'resume-foo.md')),
        'does not land in docs/plans/',
      );
      ok(
        !existsSync(path.join(tmpDir, 'docs', 'plans', 'prompts', 'resume-foo.md')),
        'does not nest as docs/plans/prompts/',
      );
    });

    it('builtin `plan` lands in the `plans` root under flat-array config', () => {
      setupFlatArrayProject();
      const r = run(['new', 'plan', 'auth-revamp']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'plans', 'auth-revamp.md')));
      ok(!existsSync(path.join(tmpDir, 'docs', 'plans', 'plans', 'auth-revamp.md')), 'no double-nesting');
    });

    // The four-root shape the field audit reproduced against: a catch-all `docs`
    // listed alongside the type-specific roots nested inside it.
    function setupNestedRootProject() {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'adr'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'notes'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = ['docs/plans', 'docs/adr', 'docs', 'notes'];`);
    }

    it('--root applies to a name that carries a directory prefix', () => {
      setupNestedRootProject();
      const r = run(['new', 'doc', 'prospects/kim', '--root', 'docs']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'prospects', 'kim.md')), 'lands under the named root');
      ok(!existsSync(path.join(tmpDir, 'prospects', 'kim.md')), 'not repo-relative when --root was given');
    });

    it('--root does not double up a prefix that is already inside that root', () => {
      setupNestedRootProject();
      const r = run(['new', 'doc', 'docs/prospects/amy', '--root', 'docs']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'prospects', 'amy.md')));
      ok(!existsSync(path.join(tmpDir, 'docs', 'docs', 'prospects', 'amy.md')), 'full repo paths must not nest under the root twice');
    });

    it('a prefix outside every root names the flag that fixes it', () => {
      setupNestedRootProject();
      const r = run(['new', 'doc', 'prospects/jason']);
      strictEqual(r.status, 1, 'still refuses — which root is genuinely ambiguous');
      ok(r.stderr.includes('--root docs'), `error must name the working remedy: ${r.stderr}`);
      ok(r.stderr.includes('docs/prospects/jason.md'), `error must show where that lands: ${r.stderr}`);
      ok(!existsSync(path.join(tmpDir, 'prospects', 'jason.md')));
      // And the remedy it prints actually works.
      const fixed = run(['new', 'doc', 'prospects/jason', '--root', 'docs']);
      strictEqual(fixed.status, 0, `stderr: ${fixed.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'prospects', 'jason.md')));
    });

    // The remedy is only offered where it works. A traversal is not a
    // "you meant a different root" mistake, and `--root` cannot fix it, so the
    // containment check stays the thing that speaks.
    it('leaves a traversal prefix to the containment error', () => {
      setupNestedRootProject();
      const r = run(['new', 'doc', '../escaped']);
      strictEqual(r.status, 1);
      ok(/lexically outside/.test(r.stderr), `containment error must win: ${r.stderr}`);
      ok(!r.stderr.includes('--root'), `must not suggest a root that fixes nothing: ${r.stderr}`);
    });

    it('a type with no targetRoot lands in the catch-all root, not the first-listed one', () => {
      setupNestedRootProject();
      const r = run(['new', 'doc', 'tmp-probe']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'tmp-probe.md')), 'docs contains the other roots, so it is the catch-all');
      ok(!existsSync(path.join(tmpDir, 'docs', 'plans', 'tmp-probe.md')), 'a doc must not land in the plans root');
    });

    it('a template targetRoot still beats the catch-all', () => {
      setupNestedRootProject();
      const r = run(['new', 'plan', 'auth-revamp']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'plans', 'auth-revamp.md')));
    });

    it('flat sibling roots keep first-listed order — no catch-all exists to find', () => {
      setupFlatArrayProject(); // docs/plans, docs/modules, docs/prompts — none contains another
      const r = run(['new', 'doc', 'sibling-probe']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'plans', 'sibling-probe.md')), 'unchanged where no root nests inside another');
    });

    it('the Root: line reports where the file landed, not where resolution started', () => {
      setupNestedRootProject();
      const r = run(['new', 'doc', 'docs/adr/0001-choice']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'adr', '0001-choice.md')));
      ok(/Root: adr\b/.test(r.stdout), `must name the owning root: ${r.stdout}`);
      ok(!/Root: docs\b/.test(r.stdout), `must not report the root resolution started from: ${r.stdout}`);
    });

    it('user override declaring `targetRoot` routes correctly under flat-array config', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'prompts'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const root = ['docs/plans', 'docs/prompts'];
        export const templates = {
          prompt: {
            description: 'Project-shape prompt',
            defaultStatus: 'pending',
            requiresBody: true,
            targetRoot: 'prompts',
            frontmatter: (s, d) => \`type: prompt\\nstatus: \${s}\\ncreated: \${d}\\nproject_field: yes\`,
            body: (t, ctx) => \`\\n\${ctx?.bodyInput ?? ''}\\n\`,
          },
        };
      `);
      const r = run(['new', 'prompt', 'override-test', 'body']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const promptPath = path.join(tmpDir, 'docs', 'prompts', 'override-test.md');
      ok(existsSync(promptPath), 'override lands in docs/prompts/');
      const content = readFileSync(promptPath, 'utf8');
      ok(content.includes('project_field: yes'), 'override frontmatter applied');
    });

    it('--root CLI flag wins over template.targetRoot', () => {
      setupFlatArrayProject();
      const r = run(['new', 'prompt', 'override', 'body', '--root', 'modules']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(tmpDir, 'docs', 'modules', 'override.md')), 'CLI --root wins');
      ok(!existsSync(path.join(tmpDir, 'docs', 'prompts', 'override.md')));
    });

    it('standard config (docsRoot=docs) unchanged — prompt still lands in docs/prompts/ via `dir`', () => {
      // Regression check: no `prompts` root entry exists, so targetRoot misses and falls
      // through to the existing `template.dir` join.
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'std-config', 'body']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(existsSync(path.join(docsDir, 'prompts', 'std-config.md')));
    });
  });

  describe('body-input acceptance across built-in templates (issue #9)', () => {
    // The CLI accepts piped stdin, `-`, `@path`, `--body`, and inline body for any
    // template that opts in via `acceptsBody`. All built-ins (doc, plan,
    // prompt) now accept body. The fail-fast guard still fires on custom
    // templates that opt out — covered by the "rejects body when custom
    // template opts out" test below.

    it('`plan` accepts stdin body and lands it under Problem', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'piped-plan', '-'], { input: 'heredoc problem statement\n' });
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'piped-plan.md'), 'utf8');
      ok(/## Problem\s*\n\s*heredoc problem statement/.test(content),
        `body should land under Problem: ${content}`);
    });

    it('`plan` accepts @path body and lands it under Problem', () => {
      const docsDir = setupProject();
      const srcPath = path.join(tmpDir, 'src.md');
      writeFileSync(srcPath, 'file-sourced problem\n');
      const r = run(['new', 'plan', 'from-file', `@${srcPath}`]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'from-file.md'), 'utf8');
      ok(/## Problem\s*\n\s*file-sourced problem/.test(content),
        `body should land under Problem: ${content}`);
    });

    it('`doc` accepts inline body and lands it in Overview', () => {
      // gmax audit #7: `dotmd new doc x "body"` errored with advice to set
      // acceptsBody on a custom template — but init scaffolds none. The easy
      // on-ramp now just works: body goes into the Overview section.
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'easy-onramp', 'quick note about X']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'easy-onramp.md'), 'utf8');
      ok(content.includes('quick note about X'), `body should be in doc: ${content}`);
      ok(/## Overview\s*\n\s*quick note about X/.test(content),
        `body should land under Overview: ${content}`);
    });

    it('`doc` accepts --body flag', () => {
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'from-body', '--body', 'flag-passed body']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'from-body.md'), 'utf8');
      ok(content.includes('flag-passed body'));
    });

    it('`doc` auto-consumes piped stdin into Overview without `-`', () => {
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'piped-doc'], { input: 'piped doc overview\n' });
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'piped-doc.md'), 'utf8');
      ok(/## Overview\s*\n\s*piped doc overview/.test(content),
        `auto-piped body should land under Overview: ${content}`);
    });

    it('`doc` without body leaves Overview blank (regression)', () => {
      // Inverse: no body input → Overview empty, no `undefined` or `null`
      // leaking into the file.
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'no-body-here']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'no-body-here.md'), 'utf8');
      ok(!content.includes('undefined'), 'no undefined leak in body');
      ok(!content.includes('null'), 'no null leak in body');
      ok(content.includes('## Overview'), 'Overview heading still present');
    });

    it('`prompt` still accepts body input (regression)', () => {
      const docsDir = setupProject();
      const r = run(['new', 'prompt', 'still-works', 'body content']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'prompts', 'still-works.md'), 'utf8');
      ok(content.includes('body content'));
    });

    it('rejects body when a custom template opts out (no acceptsBody)', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const templates = {
          'plan': {
            description: 'Override built-in plan, opted out of body input',
            defaultStatus: 'active',
            frontmatter: (s, d) => \`type: plan\\nstatus: \${s}\\ncreated: \${d}\\nupdated: \${d}\`,
            body: (t) => \`\\n# \${t}\\n\`,
          },
        };
        export const root = 'docs';
      `);
      const r = run(['new', 'plan', 'opted-out', 'inline body']);
      strictEqual(r.status, 1, `should fail. stderr: ${r.stderr}`);
      ok(r.stderr.includes('does not accept body input'), `expected fail-fast error, got: ${r.stderr}`);
      // Improved error: names dotmd.config.mjs as the override cause and
      // gives the agent a concrete two-step fix.
      ok(r.stderr.includes('dotmd.config.mjs'), `error should name dotmd.config.mjs: ${r.stderr}`);
      ok(/overrides the built-in `plan`/.test(r.stderr), `error should call out the override: ${r.stderr}`);
      ok(r.stderr.includes('ctx?.bodyInput'), `error should show the bodyInput interpolation fix: ${r.stderr}`);
      // Resolved-set "accepting" list must not contradict the rejection by
      // listing `plan` itself as accepting.
      const hintMatch = r.stderr.match(/Templates that accept body input: ([^.\n]+)/);
      if (hintMatch) {
        ok(!hintMatch[1].split(',').map(s => s.trim()).includes('plan'),
          `accepting list must not contain 'plan' when 'plan' is the failing template: ${hintMatch[1]}`);
      }
    });

    it('rejects auto-piped stdin when a custom template opts out', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const templates = {
          'plan': {
            description: 'Override built-in plan, opted out of body input',
            defaultStatus: 'active',
            frontmatter: (s, d) => \`type: plan\\nstatus: \${s}\\ncreated: \${d}\\nupdated: \${d}\`,
            body: (t) => \`\\n# \${t}\\n\`,
          },
        };
        export const root = 'docs';
      `);
      const r = run(['new', 'plan', 'stdin-opted-out'], { input: 'heredoc body that must not disappear\n' });
      strictEqual(r.status, 1, `should fail. stderr: ${r.stderr}`);
      ok(r.stderr.includes('does not accept body input'), `expected fail-fast error, got: ${r.stderr}`);
      ok(r.stderr.includes('piped stdin'), `error should attribute input source: ${r.stderr}`);
      ok(!existsSync(path.join(tmpDir, 'docs', 'plans', 'stdin-opted-out.md')), 'should not scaffold when stdin body is rejected');
    });

    it('config override of built-in `plan` auto-inherits acceptsBody when body fn references ctx.bodyInput', () => {
      // Agent-first DX: a project copy-pastes a customized `plan` template
      // that DOES interpolate ctx.bodyInput, but forgets to set acceptsBody.
      // Smart-inherit treats body-aware overrides as body-accepting so
      // `dotmd new plan x -` works without surfacing internal plumbing.
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const templates = {
          'plan': {
            description: 'Body-aware override missing explicit acceptsBody',
            frontmatter: (s, d) => \`type: plan\\nstatus: \${s}\\ncreated: \${d}\\nupdated: \${d}\`,
            body: (t, ctx) => \`\\n# \${t}\\n\\n## Custom Section\\n\\n\${ctx?.bodyInput?.trim() ?? ''}\\n\`,
          },
        };
        export const root = 'docs';
      `);
      const r = run(['new', 'plan', 'piped-via-override', '-'], { input: 'heredoc problem from agent\n' });
      strictEqual(r.status, 0, `should succeed via smart-inherit. stderr: ${r.stderr}`);
      // Override didn't declare `dir` or `targetRoot` either — those come
      // from the built-in plan, landing the file under docs/plans/.
      const content = readFileSync(path.join(tmpDir, 'docs', 'plans', 'piped-via-override.md'), 'utf8');
      ok(/## Custom Section\s*\n\s*heredoc problem from agent/.test(content),
        `body should land in custom override section: ${content}`);
    });

    it('pure metadata override inherits acceptsBody, frontmatter, body from same-name built-in', () => {
      // Override declaring ONLY `description` should inherit everything else
      // (frontmatter, body, dir, targetRoot, defaultStatus, acceptsBody)
      // from the built-in plan template.
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const templates = {
          plan: { description: 'Project-branded plan description only' },
        };
        export const root = 'docs';
      `);
      const r = run(['new', 'plan', 'metadata-only', 'inline body for problem']);
      strictEqual(r.status, 0, `should succeed via inherited built-in body. stderr: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'plans', 'metadata-only.md'), 'utf8');
      ok(/## Problem\s*\n\s*inline body for problem/.test(content),
        `body should land in inherited built-in's Problem section: ${content}`);
    });

    it('status default falls back to first valid type status when template default is invalid', () => {
      // Project overrides doc statuses to exclude `active` (the built-in template
      // default). Previously, `dotmd new doc foo` errored with "Invalid status
      // `active` for type `doc`" — agents had to trial-and-error a valid status.
      // Now it auto-picks the first valid type status (`current` below).
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const root = 'docs';
        export const types = {
          doc: { statuses: ['current', 'draft', 'archived'] },
        };
      `);
      const r = run(['new', 'doc', 'copy-tiers']);
      strictEqual(r.status, 0, `expected success, got: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'copy-tiers.md'), 'utf8');
      ok(content.includes('status: current'), `expected status: current, got: ${content.match(/status: \w+/)?.[0]}`);
    });

    it('output shows chosen root + alternatives when >1 root and --root omitted', () => {
      // Multi-root project: dry-run output should surface which root was picked
      // and what the alternatives are, so an agent that lands in the wrong root
      // can see the fix without spelunking the config.
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs', 'business'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'engineering'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = ['docs/business', 'docs/engineering'];`,
      );
      const r = run(['new', 'doc', 'copy-tiers', '--dry-run']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(/Root:\s+business\s+\(others:\s+engineering/.test(r.stdout),
        `expected Root hint with alternatives, got: ${r.stdout}`);
    });

    it('root hint is omitted when only one root is configured', () => {
      const docsDir = setupProject();
      const r = run(['new', 'doc', 'solo', '--dry-run']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(!/Root:.+others:/.test(r.stdout), `single-root project should not print root hint: ${r.stdout}`);
      ok(docsDir);
    });

    it('root hint is omitted when --root is explicit', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs', 'business'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'engineering'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = ['docs/business', 'docs/engineering'];`,
      );
      const r = run(['new', 'doc', 'explicit', '--root', 'engineering', '--dry-run']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(!/Root:.+others:/.test(r.stdout), `explicit --root should suppress hint: ${r.stdout}`);
    });

    it('scaffold defaults modules to `- none` when taxonomy.modules is configured', () => {
      // When the project opts into module taxonomy, the scaffold writes
      // `modules:\n  - none` so the validator's modules-required check passes
      // out of the box; the author swaps in a real module when applicable.
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-modules-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = 'docs';\nexport const taxonomy = { modules: ['atrium', 'platform'], moduleRequiredFor: ['active', 'planned', 'blocked'] };`);
      const r = run(['new', 'plan', 'tooling-only']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'plans', 'tooling-only.md'), 'utf8');
      ok(/^modules:\n  - none$/m.test(content), `expected modules: - none in scaffold; got:\n${content}`);
      const check = run(['check', 'docs/plans/tooling-only.md']);
      ok(!/errors: [1-9]/.test(check.stdout), `fresh plan should validate cleanly; got: ${check.stdout}`);
    });

    it('scaffold omits the `- none` placeholder when taxonomy.modules is unset', () => {
      // When no module taxonomy is declared (the default), the validator's
      // modules-required gate is skipped — and scaffolding shouldn't sprinkle
      // a meaningless `- none` sentinel on every fresh plan.
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'no-modules-taxonomy']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'no-modules-taxonomy.md'), 'utf8');
      ok(/^modules:\s*$/m.test(content),
        `expected bare modules: line; got:\n${content}`);
      ok(!/^\s+- none$/m.test(content),
        `expected no placeholder - none entry; got:\n${content}`);
    });

    it('scaffold emits a modules-taxonomy comment when config has one', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-modules-comment-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = 'docs';\nexport const taxonomy = { modules: ['atrium', 'platform'] };`);
      const r = run(['new', 'plan', 'with-mod-taxonomy']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'plans', 'with-mod-taxonomy.md'), 'utf8');
      ok(content.includes('# modules — valid: atrium, platform'),
        `expected modules comment; got:\n${content}`);
    });

    it('scaffold emits a surfaces-taxonomy comment when config has one', () => {
      // Fix 1 from issue #12: surface taxonomy was undiscoverable. The scaffold
      // now lists valid values inline as a YAML comment so the author sees them
      // without leaving the file.
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-surface-comment-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = 'docs';\nexport const taxonomy = { surfaces: ['web', 'api', 'platform'] };`);
      const r = run(['new', 'plan', 'with-taxonomy']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'plans', 'with-taxonomy.md'), 'utf8');
      ok(content.includes('# surfaces — valid: web, api, platform'),
        `expected surfaces comment; got:\n${content}`);
    });

    it('scaffold omits surfaces comment when no taxonomy is configured', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'no-taxonomy']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'no-taxonomy.md'), 'utf8');
      ok(!content.includes('# surfaces —'),
        `expected no taxonomy comment when none configured; got:\n${content}`);
    });
  });

  describe('Fix 4: body input with leading frontmatter merges into scaffold', () => {
    it('@path body with leading --- block overlays scaffold frontmatter', () => {
      const docsDir = setupProject();
      const bodyFile = path.join(tmpDir, 'body.md');
      writeFileSync(bodyFile, [
        '---',
        'status: planned',
        'modules:',
        '  - atrium',
        'current_state: Drafted via @path with full frontmatter.',
        'next_step: Wire it up',
        '---',
        '',
        '# Real Title',
        '',
        '## Phases',
        '',
        '### Phase 1 — Setup ⬜',
        '',
        'real body',
      ].join('\n'));
      const r = run(['new', 'plan', 'merged-plan', `@${bodyFile}`]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'merged-plan.md'), 'utf8');
      // Only one frontmatter block — no duplicate `---`
      const fmBlocks = (content.match(/^---$/gm) ?? []).length;
      strictEqual(fmBlocks, 2, `expected exactly 2 --- markers (one fm block); got ${fmBlocks}\n${content}`);
      // Body's frontmatter keys landed in scaffold
      ok(content.includes('status: planned'), 'status overlaid');
      ok(/modules:\n  - atrium/.test(content), 'modules overlaid');
      ok(content.includes('current_state: Drafted via @path'), 'current_state overlaid');
      ok(content.includes('next_step: Wire it up'), 'next_step overlaid');
      // Body content (after second ---) is just the body, not the frontmatter
      const bodyStart = content.indexOf('\n---\n', 4) + 5;
      const bodyOnly = content.slice(bodyStart);
      ok(!bodyOnly.includes('status: planned'), 'body should not contain the frontmatter key');
      ok(bodyOnly.includes('Real Title'), 'body content preserved');
    });

    it('inline positional body with leading --- block overlays scaffold frontmatter', () => {
      const docsDir = setupProject();
      const body = [
        '---',
        'status: planned',
        'current_state: Scoped plan drafted inline.',
        'next_step: Run the scoped implementation.',
        '---',
        '',
        '## Problem',
        '',
        'real scoped plan body',
      ].join('\n');
      const r = run(['new', 'plan', 'inline-frontmatter', body]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'inline-frontmatter.md'), 'utf8');
      ok(content.includes('status: planned'), 'status overlaid');
      ok(content.includes('current_state: Scoped plan drafted inline.'), 'current_state overlaid');
      ok(content.includes('next_step: Run the scoped implementation.'), 'next_step overlaid');
      ok(content.includes('real scoped plan body'), 'body content preserved');
      const bodyStart = content.indexOf('\n---\n', 4) + 5;
      const bodyOnly = content.slice(bodyStart);
      ok(!bodyOnly.includes('current_state: Scoped plan drafted inline.'), 'frontmatter should not leak into body');
    });

    it('plain body without leading --- is unchanged (back-compat)', () => {
      const docsDir = setupProject();
      const r = run(['new', 'plan', 'plain-body', 'Just a problem statement.']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'plain-body.md'), 'utf8');
      // Default scaffold frontmatter still in place (status defaulted)
      ok(content.includes('status: planned'), 'status defaulted');
      // Inline body still slots into Problem
      ok(content.includes('Just a problem statement.'), 'body preserved');
    });

    it('body frontmatter `type:` cannot override the CLI type arg', () => {
      const docsDir = setupProject();
      const bodyFile = path.join(tmpDir, 'mismatched.md');
      writeFileSync(bodyFile, '---\ntype: doc\nstatus: active\n---\n\n# Body title\n');
      const r = run(['new', 'plan', 'cli-wins', `@${bodyFile}`]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'cli-wins.md'), 'utf8');
      ok(content.includes('type: plan'), `CLI type should win; got:\n${content}`);
      ok(!content.includes('type: doc'), 'doc type should not leak through');
    });

    it('body frontmatter does not override scaffold timestamps', () => {
      const docsDir = setupProject();
      const bodyFile = path.join(tmpDir, 'stale.md');
      writeFileSync(bodyFile, '---\ncreated: 2020-01-01T00:00:00Z\nupdated: 2020-01-01T00:00:00Z\n---\n\nbody\n');
      const r = run(['new', 'plan', 'fresh-dates', `@${bodyFile}`]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'plans', 'fresh-dates.md'), 'utf8');
      ok(!content.includes('2020-01-01'), `scaffold should own timestamps; got:\n${content}`);
    });

    it('body input with `---` only as horizontal rule (not at start) is body-as-is', () => {
      const docsDir = setupProject();
      const bodyFile = path.join(tmpDir, 'rule.md');
      writeFileSync(bodyFile, '# Title\n\nIntro paragraph.\n\n---\n\nSection after rule.\n');
      const r = run(['new', 'doc', 'with-rule', `@${bodyFile}`]);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(docsDir, 'with-rule.md'), 'utf8');
      // The body's --- (horizontal rule) survives
      ok(content.includes('Intro paragraph.'), 'pre-rule content kept');
      ok(content.includes('Section after rule.'), 'post-rule content kept');
    });
  });

  describe('legacy templates and customization', () => {
    it('custom template with acceptsBody:true accepts body without error', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        export const root = 'docs';
        export const templates = {
          note: {
            description: 'Quick note that includes body',
            defaultStatus: 'active',
            acceptsBody: true,
            frontmatter: (s, d) => \`type: doc\\nstatus: \${s}\\ncreated: \${d}\`,
            body: (t, ctx) => \`\\n# \${t}\\n\\n\${ctx?.bodyInput ?? ''}\\n\`,
          },
        };
      `);
      const r = run(['new', 'note', 'with-body', '--message', 'note body']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      const content = readFileSync(path.join(tmpDir, 'docs', 'with-body.md'), 'utf8');
      ok(content.includes('note body'), `custom template should receive body: ${content}`);
    });

    it('does not invoke custom template functions during --dry-run', () => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
      mkdirSync(path.join(tmpDir, '.git'));
      mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      const sentinel = path.join(tmpDir, 'template-sentinel');
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
        import { writeFileSync } from 'node:fs';
        export const root = 'docs';
        export const templates = {
          explosive: (name) => {
            writeFileSync(${JSON.stringify(sentinel)}, name);
            return '---\\ntype: doc\\nstatus: active\\n---\\n# ' + name;
          },
        };
      `);

      const r = run(['new', 'explosive', 'preview-only', '--dry-run']);
      strictEqual(r.status, 0, `stderr: ${r.stderr}`);
      ok(/Target:/.test(r.stdout), 'preview still describes the target');
      ok(/Custom template rendering skipped/.test(r.stdout), 'preview discloses that custom rendering was not validated');
      ok(!/Would create/.test(r.stdout), 'preview does not claim custom rendering will succeed');
      ok(!existsSync(sentinel), 'custom template function was not invoked');
      ok(!existsSync(path.join(tmpDir, 'docs', 'preview-only.md')), 'document was not created');
    });
  });
});

describe('dotmd new — runlist / coordination scaffolding', () => {
  it('rolls the hub and every child back when child publication fails', async () => {
    const docsDir = setupProject();
    const config = await resolveConfig(tmpDir, path.join(tmpDir, 'dotmd.config.mjs'));
    await rejects(runNew(['plan', 'atomic-hub', 'Atomic hub body.', '--runlist', 'one,two'], config, {
      testHooks: { afterSetCommit: count => { if (count === 2) throw new Error('child publication failure'); } },
    }), /child publication failure/);
    strictEqual(existsSync(path.join(docsDir, 'plans', 'atomic-hub.md')), false);
    strictEqual(existsSync(path.join(docsDir, 'plans', 'atomic-hub-01-one.md')), false);
    strictEqual(existsSync(path.join(docsDir, 'plans', 'atomic-hub-02-two.md')), false);
  });

  it('leaves pre-existing runlist children unchanged while atomically creating the hub and absent children', () => {
    const docsDir = setupProject();
    const plans = path.join(docsDir, 'plans');
    mkdirSync(plans, { recursive: true });
    const existing = path.join(plans, 'mixed-hub-01-one.md');
    writeFileSync(existing, 'existing-child\n');
    const result = run(['new', 'plan', 'mixed-hub', '--runlist', 'one,two']);
    strictEqual(result.status, 0, result.stderr);
    strictEqual(readFileSync(existing, 'utf8'), 'existing-child\n');
    ok(existsSync(path.join(plans, 'mixed-hub.md')));
    ok(existsSync(path.join(plans, 'mixed-hub-02-two.md')));
    ok(/left as-is/.test(result.stderr));
  });
  it('--runlist creates a sprint hub plus one child stub per slug', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'auth-revamp', '--runlist', 'extract,rewrite,cleanup']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);

    const hub = readFileSync(path.join(docsDir, 'plans', 'auth-revamp.md'), 'utf8');
    // Frontmatter carries the ordered runlist array (documented NN naming).
    ok(/runlist:\n\s+- auth-revamp-01-extract\.md\n\s+- auth-revamp-02-rewrite\.md\n\s+- auth-revamp-03-cleanup\.md/.test(hub),
      `hub must carry the runlist array; got:\n${hub}`);
    ok(hub.includes('## Order of Operations'), 'hub has Order of Operations');
    ok(hub.includes('[Extract](auth-revamp-01-extract.md)'), 'hub links child 01');

    // Three children, named NN, each a planned plan with a parent_plan back-ref.
    for (const [nn, slug, title] of [['01', 'extract', 'Extract'], ['02', 'rewrite', 'Rewrite'], ['03', 'cleanup', 'Cleanup']]) {
      const childPath = path.join(docsDir, 'plans', `auth-revamp-${nn}-${slug}.md`);
      ok(existsSync(childPath), `child ${nn} must exist`);
      const child = readFileSync(childPath, 'utf8');
      ok(child.includes('type: plan'), `child ${nn} is a plan`);
      ok(/status: planned/.test(child), `child ${nn} starts planned`);
      ok(child.includes('parent_plan: auth-revamp.md'), `child ${nn} back-refs the hub`);
      ok(child.includes(`# ${title}`), `child ${nn} titled from the bare slug`);
    }
  });

  it('routes the body into the hub Problem section', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'auth-revamp', '--runlist', 'extract', '--body', 'Rework auth end to end.']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const hub = readFileSync(path.join(docsDir, 'plans', 'auth-revamp.md'), 'utf8');
    ok(/## Problem\n\nRework auth end to end\./.test(hub), `body should land in Problem; got:\n${hub}`);
  });

  it('--coordination creates a coordination hub with no children', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'platform-map', '--coordination']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const hub = readFileSync(path.join(docsDir, 'plans', 'platform-map.md'), 'utf8');
    ok(hub.includes('execution_mode: coordination'), 'sets execution_mode');
    ok(hub.includes('## Ranked Queue'), 'has ranked-queue skeleton');
    ok(!hub.includes('runlist:'), 'no runlist array on a coordination hub');
    // No NN child files were scaffolded.
    const stray = readdirSync(path.join(docsDir, 'plans')).filter(f => /platform-map-\d\d-/.test(f));
    strictEqual(stray.length, 0, `coordination hub must not scaffold children; got: ${stray.join(', ')}`);
  });

  it('--dry-run previews hub + children and writes nothing', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'auth-revamp', '--runlist', 'extract,rewrite', '--dry-run']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    ok(/Would create child: docs\/plans\/auth-revamp-01-extract\.md/.test(r.stdout), `previews child 01; got:\n${r.stdout}`);
    ok(/Would create child: docs\/plans\/auth-revamp-02-rewrite\.md/.test(r.stdout), 'previews child 02');
    ok(!existsSync(path.join(docsDir, 'plans', 'auth-revamp.md')), 'hub not written under --dry-run');
    ok(!existsSync(path.join(docsDir, 'plans', 'auth-revamp-01-extract.md')), 'child not written under --dry-run');
  });

  it('--dry-run reports an existing runlist child as unchanged', () => {
    const docsDir = setupProject();
    const existing = path.join(docsDir, 'plans', 'auth-revamp-01-extract.md');
    mkdirSync(path.dirname(existing), { recursive: true });
    writeFileSync(existing, 'existing child\n');

    const r = run(['new', 'plan', 'auth-revamp', '--runlist', 'extract,rewrite', '--dry-run']);
    strictEqual(r.status, 0, r.stderr);
    ok(/Would leave existing child unchanged: docs\/plans\/auth-revamp-01-extract\.md/.test(r.stdout), r.stdout);
    ok(/Would create child: docs\/plans\/auth-revamp-02-rewrite\.md/.test(r.stdout), r.stdout);
    strictEqual(readFileSync(existing, 'utf8'), 'existing child\n');
  });

  it('rejects --runlist / --coordination on non-plan types', () => {
    setupProject();
    const r = run(['new', 'doc', 'foo', '--runlist', 'a,b']);
    ok(r.status !== 0, 'should exit non-zero');
    ok(/only applies to plans/.test(r.stderr), `expected plan-only error; got: ${r.stderr}`);
  });

  it('rejects --runlist together with --coordination', () => {
    setupProject();
    const r = run(['new', 'plan', 'bar', '--runlist', 'a', '--coordination']);
    ok(r.status !== 0, 'should exit non-zero');
    ok(/mutually exclusive/.test(r.stderr), `expected mutual-exclusion error; got: ${r.stderr}`);
  });

  it('rejects a path as a runlist child token', () => {
    setupProject();
    const r = run(['new', 'plan', 'mix', '--runlist', 'docs/plans/foo.md']);
    ok(r.status !== 0, 'should exit non-zero');
    ok(/must be a bare slug, not a path/.test(r.stderr), `expected path-rejection error; got: ${r.stderr}`);
  });
});

describe('dotmd new — plan body variants (--lite / --audit)', () => {
  it('--lite scaffolds a trimmed plan (Problem → Phases → Version History)', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'quick-fix', '--lite']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    ok(/\(lite plan\)/.test(r.stdout), `Created line should label the shape; got:\n${r.stdout}`);
    const plan = readFileSync(path.join(docsDir, 'plans', 'quick-fix.md'), 'utf8');
    // Keeps the essentials...
    ok(plan.includes('## Problem'), 'lite keeps Problem');
    ok(plan.includes('## Phases'), 'lite keeps Phases');
    ok(plan.includes('## Version History'), 'lite keeps Version History');
    // ...and drops the heavy build-up sections + Closeout.
    for (const dropped of ['## Goals', '## Non-Goals', '## What Exists Today', '## Constraints', '## Decisions', '## Deferred', '## Closeout']) {
      ok(!plan.includes(dropped), `lite drops ${dropped}; got:\n${plan}`);
    }
    // Still a normal plan in frontmatter (no hub markers).
    ok(plan.includes('type: plan'), 'lite is a plan');
    ok(!plan.includes('runlist:'), 'lite has no runlist array');
    ok(!plan.includes('execution_mode:'), 'lite has no execution_mode');
  });

  it('--minimal is an alias for --lite', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'tiny', '--minimal']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const plan = readFileSync(path.join(docsDir, 'plans', 'tiny.md'), 'utf8');
    ok(plan.includes('## Phases') && !plan.includes('## Goals'), 'minimal yields the lite shape');
  });

  it('--audit scaffolds a findings plan (Findings → Suggested order → Open Questions)', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'perf-audit', '--audit']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    ok(/\(audit plan\)/.test(r.stdout), `Created line should label the shape; got:\n${r.stdout}`);
    const plan = readFileSync(path.join(docsDir, 'plans', 'perf-audit.md'), 'utf8');
    ok(plan.includes('## Findings (Ranked)'), 'audit has Findings (Ranked)');
    ok(plan.includes('## Suggested Order'), 'audit has Suggested Order');
    ok(plan.includes('## Open Questions'), 'audit has Open Questions');
    // Audits don't use the build-up Phases shape.
    ok(!plan.includes('## Phases'), 'audit has no Phases section');
    ok(!plan.includes('## Goals'), 'audit has no Goals section');
  });

  it('--findings is an alias for --audit', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'sec-review', '--findings']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const plan = readFileSync(path.join(docsDir, 'plans', 'sec-review.md'), 'utf8');
    ok(plan.includes('## Findings (Ranked)'), 'findings yields the audit shape');
  });

  it('routes the body into the variant Problem section', () => {
    const docsDir = setupProject();
    const r = run(['new', 'plan', 'quick-fix', '--lite', '--body', 'Parser drops trailing commas.']);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const plan = readFileSync(path.join(docsDir, 'plans', 'quick-fix.md'), 'utf8');
    ok(/## Problem\n\nParser drops trailing commas\./.test(plan), `body should land in Problem; got:\n${plan}`);
  });

  it('rejects the body variants on non-plan types', () => {
    setupProject();
    const r = run(['new', 'doc', 'foo', '--lite']);
    ok(r.status !== 0, 'should exit non-zero');
    ok(/only applies to plans/.test(r.stderr), `expected plan-only error; got: ${r.stderr}`);
  });

  it('rejects --lite together with --audit', () => {
    setupProject();
    const r = run(['new', 'plan', 'bar', '--lite', '--audit']);
    ok(r.status !== 0, 'should exit non-zero');
    ok(/mutually exclusive/.test(r.stderr), `expected mutual-exclusion error; got: ${r.stderr}`);
  });

  it('rejects a body variant together with --runlist', () => {
    setupProject();
    const r = run(['new', 'plan', 'bar', '--lite', '--runlist', 'a,b']);
    ok(r.status !== 0, 'should exit non-zero');
    ok(/mutually exclusive/.test(r.stderr), `expected mutual-exclusion error; got: ${r.stderr}`);
  });

  it('full-body shortcut: a complete body wins over the coordination skeleton (no duplicate sections)', () => {
    const docsDir = setupProject();
    const body = '# Platform Map\n\n## Scope\n\nEverything platform.\n\n## Ranked queue\n\n| # | Plan |\n|---|------|\n| 1 | `a.md` |\n\n## Version History\n\n- Created.';
    const r = run(['new', 'plan', 'platform', '--coordination', body]);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const hub = readFileSync(path.join(docsDir, 'plans', 'platform.md'), 'utf8');
    // execution_mode frontmatter still set — the hub IS a coordination hub.
    ok(hub.includes('execution_mode: coordination'), 'still a coordination hub');
    // Each authored section appears exactly once: the skeleton's own Scope /
    // Ranked queue / Version History are NOT appended below the author's body.
    strictEqual((hub.match(/^## Scope$/gm) || []).length, 1, 'Scope once');
    strictEqual((hub.match(/^## Ranked queue$/gm) || []).length, 1, 'Ranked queue once');
    strictEqual((hub.match(/^## Version History$/gm) || []).length, 1, 'Version History once');
    // The author's own `# Title` is honored (no nested scaffold title).
    strictEqual((hub.match(/^# \S/gm) || []).length, 1, 'one top-level title');
    ok(hub.includes('# Platform Map'), 'author title preserved');
  });

  it('full-body shortcut: a complete body wins over the lite skeleton too', () => {
    const docsDir = setupProject();
    const body = '## Problem\n\nReal problem.\n\n## Phases\n\n### Phase 1 — go ⬜';
    const r = run(['new', 'plan', 'quick', '--lite', body]);
    strictEqual(r.status, 0, `stderr: ${r.stderr}`);
    const plan = readFileSync(path.join(docsDir, 'plans', 'quick.md'), 'utf8');
    strictEqual((plan.match(/^## Problem$/gm) || []).length, 1, 'Problem once');
    strictEqual((plan.match(/^## Phases$/gm) || []).length, 1, 'Phases once');
    // The lite skeleton's own Version History is dropped — author owns the body.
    ok(!plan.includes('## Version History'), 'skeleton Version History dropped');
  });
});

// A repo that overrides the plan template got its own outline appended after an
// authored body, and a draft opening `## Problem` came out with two of them.
describe('runlist new — authored body with an overridden plan template', () => {
  function setupOverride() {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
      export const root = ['docs/plans', 'docs'];
      export const templates = {
        plan: {
          targetRoot: 'plans',
          acceptsBody: true,
          frontmatter: (s, d) => \`type: plan\\nstatus: \${s}\\nkind: commitment\\ncreated: \${d}\\nupdated: \${d}\\nnext_step:\`,
          body: (t, ctx) => \`\\n# \${t}\\n\\n## Problem\\n\\n\${ctx?.bodyInput?.trim() ?? ''}\\n\\n## Goals\\n\\n1. Goal one\\n\\n## Closeout\\n\`,
        },
      };
    `);
  }

  it('an authored body replaces the override outline', () => {
    setupOverride();
    const r = run(['new', 'plan', 'authored', '-'], {
      input: '---\nstatus: active\nnext_step: Phase 1.\n---\n## Problem\n\nThe reason.\n\n## Phases\n\nOne.\n',
    });
    strictEqual(r.status, 0, r.stderr);
    const plan = readFileSync(path.join(tmpDir, 'docs', 'plans', 'authored.md'), 'utf8');
    strictEqual((plan.match(/^## Problem$/gm) || []).length, 1, plan);
    ok(!plan.includes('## Goals'), 'override outline not appended');
    ok(!plan.includes('## Closeout'), 'override outline not appended');
    ok(plan.includes('# Authored'), 'title added');
    ok(plan.includes('kind: commitment'), 'override frontmatter kept');
    ok(plan.includes('status: active'), 'draft frontmatter wins');
    ok(plan.includes('next_step: Phase 1.'), 'draft frontmatter wins');
  });

  it('a body with no headings still lands in the override first section', () => {
    setupOverride();
    const r = run(['new', 'plan', 'slotted', '-'], { input: 'Just the problem statement.\n' });
    strictEqual(r.status, 0, r.stderr);
    const plan = readFileSync(path.join(tmpDir, 'docs', 'plans', 'slotted.md'), 'utf8');
    ok(/## Problem\n\nJust the problem statement\.\n\n## Goals/.test(plan), plan);
    ok(!plan.includes('## Ownership and handoffs'), 'custom template keeps its own sections');
  });

  it('--help lists the repo types, starting statuses and destinations', () => {
    setupOverride();
    const r = run(['new', '--help']);
    strictEqual(r.status, 0, r.stderr);
    ok(/^Usage \(write the draft to a file first\):$/m.test(r.stdout), 'usage leads');
    ok(/^This repo:$/m.test(r.stdout), r.stdout);
    ok(/^  plan +→ docs\/plans\/<slug>\.md, starts planned \(this repo's template\)$/m.test(r.stdout), r.stdout);
    ok(/^ +statuses: .*in-session/m.test(r.stdout), r.stdout);
    ok(/roots \(for --root\): plans, docs/.test(r.stdout), r.stdout);
  });

  it('--help outside a runlist repo prints only the static help', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-new-'));
    const r = run(['new', '--help']);
    strictEqual(r.status, 0, r.stderr);
    ok(!r.stdout.includes('This repo:'), r.stdout);
  });
});


describe('authored frontmatter and explicit rendering', () => {
  it('preserves quoted array and scalar values through body-frontmatter merge', () => {
    const docsDir = setupProject();
    const values = ['> sibling.md', 'a: b', 'hash # value', 'first\nsecond', 'true', 'quote \" value'];
    const draft = `---\ntype: doc\nrelated_plans:\n${values.map(v => `  - ${JSON.stringify(v)}`).join('\n')}\nsummary: "a: b # c"\n---\n# Authored\n\nContent.\n`;
    const r = run(['new', 'doc', 'authored', draft]);
    strictEqual(r.status, 0, r.stderr);
    const content = readFileSync(path.join(docsDir, 'authored.md'), 'utf8');
    const parsed = parseSimpleFrontmatter(extractFrontmatter(content).frontmatter);
    deepStrictEqual(parsed.related_plans, values);
    strictEqual(parsed.summary, 'a: b # c');
  });
  it('explicit dry-run rendering prints the real custom template and creates no document', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(tmpDir,'dotmd.config.mjs'), `export const root='docs'; export const templates={note:{defaultStatus:'active',acceptsBody:true,frontmatter:(s)=>'type: doc\\nstatus: '+s,body:(t,c)=>'# '+t+'\\n'+c.bodyInput}};`);
    const r = run(['new','note','preview','Authored content','--dry-run','--render-preview']);
    strictEqual(r.status,0,r.stderr);
    ok(r.stdout.includes('# Preview\nAuthored content'),r.stdout);
    ok(!existsSync(path.join(docsDir,'preview.md')));
  });
});
