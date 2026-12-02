import { describe, it, afterEach } from 'node:test';
import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { computeChecklistCompletionRate, validatePlanShape, validatePlanSize } from '../src/validate.mjs';
import { parseDocFile, buildIndex } from '../src/index.mjs';
import { resolveConfig } from '../src/config.mjs';

describe('computeChecklistCompletionRate', () => {
  it('returns ratio for non-empty checklist', () => {
    strictEqual(computeChecklistCompletionRate({ completed: 3, open: 1, total: 4 }), 0.75);
  });

  it('returns null for empty checklist', () => {
    strictEqual(computeChecklistCompletionRate({ completed: 0, open: 0, total: 0 }), null);
  });

  it('returns 1 for fully complete', () => {
    strictEqual(computeChecklistCompletionRate({ completed: 5, open: 0, total: 5 }), 1);
  });

  it('returns 0 for nothing complete', () => {
    strictEqual(computeChecklistCompletionRate({ completed: 0, open: 3, total: 3 }), 0);
  });
});

let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function setupProject() {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-validate-'));
  mkdirSync(path.join(tmpDir, '.git'));
  const docsDir = path.join(tmpDir, 'docs');
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';`);
  return docsDir;
}

function run(args) {
  const bin = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
  return spawnSync('node', [bin, ...args, '--config', path.join(tmpDir, 'dotmd.config.mjs')], {
    cwd: tmpDir,
    encoding: 'utf8',
  });
}

describe('phase conflict source coordinates', () => {
  it('keeps body coordinates for callers without stripped frontmatter', async () => {
    setupProject();
    const config = await resolveConfig(tmpDir);
    const doc = { type: 'plan', status: 'active', path: 'example.md', warnings: [] };
    validatePlanShape(doc, '\n## Phases\n\n### Phase 1: Work ✅\n- [~] Partial', {}, config);
    const conflict = doc.warnings.find(w => w.message.startsWith('Phase marker contradicts'));
    ok(conflict.message.includes('(line 4)'), conflict.message);
  });

  for (const eol of ['\n', '\r\n']) {
    it(`reports actual file lines through the parser and CLI for ${eol === '\n' ? 'LF' : 'CRLF'}`, async () => {
      const dir = setupProject();
      mkdirSync(path.join(tmpDir, '.runlist'));
      const raw = [
        '---', 'type: plan', 'status: active', `updated: ${new Date().toISOString()}`,
        'current_state: |', '  Work is underway.', '  Acceptance remains open.',
        'next_step: Finish acceptance.', '---', '# Example', '', '## Phases', '',
        '### Phase 1: Work ✅', '- [x] Done', '- [~] Partial',
      ].join(eol);
      const expectedLine = raw.split(eol).indexOf('### Phase 1: Work ✅') + 1;
      const file = path.join(dir, 'example.md');
      writeFileSync(file, raw);
      const config = await resolveConfig(tmpDir);
      const parsed = parseDocFile(file, config, { source: raw });
      const conflicts = doc => doc.warnings.filter(w => w.message.startsWith('Phase marker contradicts'));
      strictEqual(conflicts(parsed).length, 1);
      ok(conflicts(parsed)[0].message.includes(`(line ${expectedLine})`));
      ok(conflicts(parsed)[0].message.includes('1/2 boxes are checked'));
      ok(!Object.hasOwn(parsed, 'bodyLineOffset'), 'source offsets are internal parser state');
      // A full build must read coordinates even when text extraction was cached by a fast build.
      buildIndex(config, { fast: true });
      const full = buildIndex(config);
      deepStrictEqual(conflicts(full.docs[0]), conflicts(parsed));

      const json = run(['check', '--json']);
      strictEqual(json.status, 0, json.stderr);
      const warnings = JSON.parse(json.stdout).warnings.filter(w => w.message.startsWith('Phase marker contradicts'));
      deepStrictEqual(warnings, conflicts(parsed));
      const text = run(['check', '--verbose']);
      strictEqual(text.status, 0, text.stderr);
      ok(text.stdout.includes(`(line ${expectedLine})`), text.stdout);
    });
  }
});

describe('modules-required gate (opt-in via taxonomy.modules)', () => {
  it('skips the modules-required error when taxonomy.modules is unset', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-mod-off-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `export const root = 'docs';`);
    // Plan with `partial` (a moduleRequiredFor status) and no modules — must
    // NOT trip the validator when the project doesn't enumerate modules.
    writeFileSync(path.join(tmpDir, 'docs', 'plans', 'p.md'),
      '---\ntype: plan\nstatus: partial\nupdated: 2026-05-28\n---\n# P\n');
    const r = run(['check', '--verbose']);
    ok(!r.stdout.includes('is required'),
      `no modules-required error expected in no-taxonomy mode. stdout: ${r.stdout}`);
  });

  it('fires the modules-required error when taxonomy.modules IS set', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-mod-on-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
      `export const root = 'docs';\nexport const taxonomy = { modules: ['kiosk', 'catalog'] };`);
    writeFileSync(path.join(tmpDir, 'docs', 'plans', 'p.md'),
      '---\ntype: plan\nstatus: partial\nupdated: 2026-05-28\n---\n# P\n');
    const r = run(['check', '--verbose']);
    ok(r.stdout.includes('`modules` is required'),
      `modules-required error expected when taxonomy.modules is set. stdout: ${r.stdout}`);
  });
});

describe('body link validation', () => {
  it('fails on broken body links', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\nSee [broken](nonexistent.md) for details.\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, `stderr: ${result.stderr}`);
    ok(result.stdout.includes('body link'), 'shows body link error');
    ok(result.stdout.includes('nonexistent.md'), 'shows broken link path');
  });

  it('does not warn about valid body links', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\nSee [B](b.md) for details.\n');
    writeFileSync(path.join(docsDir, 'b.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# B\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `stderr: ${result.stderr}`);
    ok(!result.stdout.includes('body link'), 'no body link warning for valid link');
  });

  it('validates existing files and directories outside the docs root but inside the repo', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(tmpDir, 'assets'));
    writeFileSync(path.join(tmpDir, 'assets', 'my file.png'), 'image');
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n[asset](<../assets/my file.png?raw=1#preview>) [folder](../assets/)\n');

    const result = run(['check', '--json']);
    const json = JSON.parse(result.stdout);
    strictEqual(result.status, 0, `stderr: ${result.stderr}`);
    ok(!json.errors.some(issue => issue.meta?.kind === 'body-link-resolution'));
  });

  it('reports missing non-document targets as manual file findings', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n[asset](../assets/missing.png)\n');

    const result = run(['check', '--json']);
    const json = JSON.parse(result.stdout);
    const issue = json.errors.find(entry => entry.meta?.kind === 'body-link-resolution');
    strictEqual(result.status, 1);
    strictEqual(issue?.meta?.targetKind, 'file');
    strictEqual(issue?.meta?.reason, 'missing');
  });

  it('does not use the frontmatter repo-root fallback for Markdown links', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(tmpDir, 'target.md'), '# Wrong fallback target\n');
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n[target](target.md)\n');

    const result = run(['check', '--json']);
    const json = JSON.parse(result.stdout);
    ok(json.errors.some(issue => issue.meta?.kind === 'body-link-resolution'));
  });

  it('rejects lexical and symlink escapes from the repository', () => {
    const docsDir = setupProject();
    const outside = mkdtempSync(path.join(os.tmpdir(), 'dotmd-outside-'));
    try {
      writeFileSync(path.join(outside, 'secret.txt'), 'secret');
      symlinkSync(path.join(outside, 'secret.txt'), path.join(docsDir, 'linked-secret.txt'));
      writeFileSync(path.join(docsDir, 'a.md'),
        '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n[lexical](../../secret.txt) [symlink](linked-secret.txt)\n');

      const result = run(['check', '--json']);
      const json = JSON.parse(result.stdout);
      const escapes = json.errors.filter(issue => issue.meta?.reason === 'outside-repo');
      strictEqual(result.status, 1);
      strictEqual(escapes.length, 2);
      ok(escapes.every(issue => issue.message.includes('escapes the repository')));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('accepts links through configured external roots', () => {
    const docsDir = setupProject();
    const outside = mkdtempSync(path.join(os.tmpdir(), 'dotmd-external-'));
    try {
      writeFileSync(path.join(outside, 'target.md'), '# Target\n');
      symlinkSync(outside, path.join(docsDir, 'linked'), 'dir');
      writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
        `export const root = 'docs';\nexport const externalBodyLinkRoots = [${JSON.stringify(outside)}];`);
      const externalLink = path.relative(docsDir, path.join(outside, 'target.md'));
      writeFileSync(path.join(docsDir, 'a.md'),
        `---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n[external](${externalLink}) [linked](linked/target.md) [missing](linked/gone.md)\n`);

      const result = run(['check', '--json']);
      const errors = JSON.parse(result.stdout).errors.filter(issue => issue.meta?.kind === 'body-link-resolution');
      strictEqual(errors.length, 1);
      strictEqual(errors[0].meta.reason, 'missing');
      ok(errors[0].message.includes('gone.md'));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('skips links inside fenced code blocks', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n```\n[fake](nonexistent.md)\n```\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `stderr: ${result.stderr}`);
    ok(!result.stdout.includes('body link'), 'no warning for link inside code block');
  });

  it('unknown status does not also trigger missing-updated error', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: implemented\n---\n# A\n');

    const result = run(['check', '--verbose']);
    // Unknown status itself is now an error, so exit 1 — but the missing-updated
    // check is gated on knownStatus, so we should NOT see that error compound on top.
    strictEqual(result.status, 1, `should fail on unknown status. stderr: ${result.stderr}`);
    ok(!result.stdout.includes('Missing frontmatter `updated`'), 'no updated error for unknown status');
  });

  it('known status without updated is still an error', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\n---\n# A\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, 'should fail for known status missing updated');
    ok(result.stdout.includes('Missing frontmatter `updated`'), 'shows updated error');
  });

  it('unknown status is an error', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: implemented\nupdated: 2025-01-01\n---\n# A\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, `should fail for unknown status. stderr: ${result.stderr}`);
    ok(result.stdout.includes('Unknown status'), 'shows error about unknown status');
  });

  it('keeps broken body links visible with --errors-only', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\n[broken](gone.md)\n');

    const result = run(['check', '--errors-only']);
    strictEqual(result.status, 1, `stderr: ${result.stderr}`);
    ok(result.stdout.includes('body link'), 'body link error remains visible with --errors-only');
  });
});

describe('type-scoped status validation (strict)', () => {
  // When a doc declares a known type, its status MUST come from that type's vocab.
  // Falling through to the global union would let `type: prompt, status: active`
  // pass just because `active` is valid for plans — defeating the purpose of
  // type-scoped status vocabularies.

  it('rejects type: prompt with status from another type (e.g. active)', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'mis-statused.md'),
      '---\ntype: prompt\nstatus: active\nupdated: 2025-01-01\n---\n# bad\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, `should fail. stderr: ${result.stderr}\nstdout: ${result.stdout}`);
    ok(result.stdout.includes('Unknown status `active`'), 'flags the bad status');
    ok(result.stdout.includes('type `prompt`'), 'error message names the type');
    ok(result.stdout.includes('pending'), 'hint lists the type-scoped vocab');
    ok(!result.stdout.includes('in-session'), 'hint does NOT include plan-only statuses');
  });

  it('rejects type: plan with status from prompt vocab (e.g. pending)', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'plans'), { recursive: true });
    writeFileSync(path.join(docsDir, 'plans', 'wrong-vocab.md'),
      '---\ntype: plan\nstatus: pending\nupdated: 2025-01-01\nmodule: foo\n---\n# bad\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, `should fail. stderr: ${result.stderr}\nstdout: ${result.stdout}`);
    ok(result.stdout.includes('Unknown status `pending`'), 'flags the bad status');
    ok(result.stdout.includes('type `plan`'), 'error message names the type');
  });

  it('accepts type: plan with a valid plan status (regression)', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'plans'), { recursive: true });
    writeFileSync(path.join(docsDir, 'plans', 'good.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\nmodule: foo\n---\n# good\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `should pass. stderr: ${result.stderr}\nstdout: ${result.stdout}`);
  });

  it('accepts type: prompt with status: pending (regression)', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'good.md'),
      '---\ntype: prompt\nstatus: pending\nupdated: 2025-01-01\n---\n# good\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `should pass. stderr: ${result.stderr}\nstdout: ${result.stdout}`);
  });

  it('untyped doc uses global validStatuses (regression)', () => {
    const docsDir = setupProject();
    // No `type:` field. `status: active` should be accepted via the global union.
    writeFileSync(path.join(docsDir, 'untyped.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# untyped\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `should pass. stderr: ${result.stderr}\nstdout: ${result.stdout}`);
  });

  it('unknown type falls through to global validStatuses', () => {
    const docsDir = setupProject();
    // `type: spike` isn't in defaults — no typeSet exists, so we fall through.
    writeFileSync(path.join(docsDir, 'unknown-type.md'),
      '---\ntype: spike\nstatus: active\nupdated: 2025-01-01\n---\n# unknown\n');

    const result = run(['check', '--verbose']);
    // Unknown-type warning fires, but the status itself is accepted via global.
    ok(!result.stdout.includes('Unknown status'), `status should not error: ${result.stdout}`);
  });
});

describe('archive drift (#8)', () => {
  // A doc with status: archived whose path is a direct child of a configured
  // root is misplaced — `dotmd archive` would have moved it under
  // <root>/archived/. Without this check, default `dotmd plans` / `dotmd
  // prompts` views silently drop it from sight.

  it('flags status: archived prompt sitting as direct child of prompts root', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'drift.md'),
      '---\ntype: prompt\nstatus: archived\ncreated: 2025-01-01\n---\nbody\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, `should fail. stdout: ${result.stdout}`);
    ok(result.stdout.includes('status: `archived`') || result.stdout.includes('`status: archived`'),
       `error names the bad status: ${result.stdout}`);
    ok(result.stdout.includes('runlist archive'), 'suggests runlist archive');
    ok(result.stdout.includes('docs/prompts/drift.md'), 'mentions the file path');
  });

  it('flags status: archived plan sitting as direct child of plans root', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'plans'), { recursive: true });
    writeFileSync(path.join(docsDir, 'plans', 'drift-plan.md'),
      '---\ntype: plan\nstatus: archived\nupdated: 2025-01-01\nmodule: foo\n---\n# drift\n');

    const result = run(['check', '--verbose']);
    strictEqual(result.status, 1, `should fail. stdout: ${result.stdout}`);
    ok(result.stdout.includes('docs/plans/drift-plan.md'), 'mentions the file path');
    ok(result.stdout.includes('runlist archive'), 'suggests runlist archive');
  });

  it('does NOT flag status: archived in a nested non-archive subdir (e.g., audit/)', () => {
    // Intentional pattern: topic-clustered legacy content lives in a non-archive
    // subdir but is marked archived. Drift check should exempt this.
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'plans', 'audit'), { recursive: true });
    writeFileSync(path.join(docsDir, 'plans', 'audit', 'catalog-audit.md'),
      '---\ntype: plan\nstatus: archived\nupdated: 2025-01-01\nmodule: catalog\n---\n# audit\n');

    const result = run(['check', '--verbose']);
    // Should NOT trip the drift error (other validation may still fail, but not this).
    ok(!result.stdout.includes('not in `docs/plans/archived/`'),
       `nested subdir should be exempt: ${result.stdout}`);
    ok(!result.stdout.includes('direct child'),
       `error message not emitted for nested file: ${result.stdout}`);
  });

  it('does NOT flag properly-archived doc in archived/ subdir', () => {
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts', 'archived'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'archived', 'done.md'),
      '---\ntype: prompt\nstatus: archived\ncreated: 2025-01-01\n---\nbody\n');

    const result = run(['check', '--verbose']);
    // No drift error for correctly-placed archived files.
    ok(!result.stdout.includes('direct child'),
       `properly archived file should not trip drift: ${result.stdout}`);
  });

  it('does NOT flag a status: pending file directly under prompts root', () => {
    // Regression — only archive-flagged statuses trigger drift.
    const docsDir = setupProject();
    mkdirSync(path.join(docsDir, 'prompts'), { recursive: true });
    writeFileSync(path.join(docsDir, 'prompts', 'live.md'),
      '---\ntype: prompt\nstatus: pending\ncreated: 2025-01-01\nupdated: 2025-01-01\n---\n# live\n\n> blurb\n\nbody\n');

    const result = run(['check', '--verbose']);
    // Only assert the drift error specifically — other validation warnings/errors
    // are out of scope for this test.
    ok(!result.stdout.includes('direct child'),
       `drift error should not fire for live status: ${result.stdout}`);
  });
});

describe('reference path resolution', () => {
  function setupRefProject() {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-refresolve-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs', 'plans'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'docs', 'modules', 'catalog'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
      export const root = 'docs';
      export const referenceFields = { bidirectional: ['related_plans'], unidirectional: [] };
    `);
    return tmpDir;
  }

  it('accepts repo-root-relative paths in related_plans frontmatter', () => {
    const root = setupRefProject();
    // a.md is nested two deep; the repo-root form (docs/plans/b.md) should resolve.
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/b.md\n---\n# A\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'b.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/a.md\n---\n# B\n');
    const result = run(['check', '--verbose']);
    ok(!result.stdout.includes('does not resolve'),
      `repo-root-relative path should resolve. stdout: ${result.stdout}`);
  });

  it('rejects repo-root-relative paths in body links when they are not document-relative', () => {
    const root = setupRefProject();
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n\nSee [catalog](docs/modules/catalog/catalog.md).\n');
    writeFileSync(path.join(root, 'docs', 'modules', 'catalog', 'catalog.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# Catalog\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('body link'),
      `Markdown paths must resolve from their containing document. stdout: ${result.stdout}`);
  });

  it('still flags genuinely missing reference targets', () => {
    const root = setupRefProject();
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/missing.md\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('does not resolve'),
      `missing target should still be flagged. stdout: ${result.stdout}`);
  });

  it('treats both styles as the same target for bidirectional check', () => {
    const root = setupRefProject();
    // a.md uses repo-root style; b.md uses doc-relative style. Both should resolve
    // to the same canonical key, so the bidirectional pair is satisfied.
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/b.md\n---\n# A\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'b.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - ./a.md\n---\n# B\n');
    const result = run(['check', '--verbose']);
    ok(!result.stdout.includes('does not reference back'),
      `bidirectional pair should be satisfied across both path styles. stdout: ${result.stdout}`);
  });

  it('appends `Did you mean` suggestions when a ref typo is close to a real basename', () => {
    const root = setupRefProject();
    writeFileSync(path.join(root, 'docs', 'plans', 'authn-revamp.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# Authn\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/authn-revam.md\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('does not resolve'));
    ok(result.stdout.includes('Did you mean'),
      `expected suggestion line, got: ${result.stdout}`);
    ok(result.stdout.includes('authn-revamp.md'),
      `expected real basename in suggestion, got: ${result.stdout}`);
  });

  it('omits the `Did you mean` line when nothing in the index is close', () => {
    const root = setupRefProject();
    writeFileSync(path.join(root, 'docs', 'plans', 'authn-revamp.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# Authn\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/zzzz-nothing-like-it.md\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('does not resolve'));
    ok(!result.stdout.includes('Did you mean'),
      `should not suggest when nothing close. got: ${result.stdout}`);
  });

  it('computes `Did you mean` suggestions only for output that prints issue messages', async () => {
    const root = setupRefProject();
    writeFileSync(path.join(root, 'docs', 'plans', 'authn-revamp.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# Authn\n');
    for (const name of ['a', 'b']) {
      writeFileSync(path.join(root, 'docs', 'plans', `${name}.md`),
        `---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/authn-revam.md\n---\n# ${name}\n`);
    }
    const config = await resolveConfig(root, path.join(root, 'dotmd.config.mjs'));
    const brokenRefs = index => index.errors.filter(e => e.meta?.kind === 'ref-resolution');

    const enriched = brokenRefs(buildIndex(config, { gitStaleness: false }));
    strictEqual(enriched.length, 2);
    for (const e of enriched) ok(e.message.endsWith('Did you mean: authn-revamp.md?'), e.message);

    const plain = brokenRefs(buildIndex(config, { gitStaleness: false, suggestions: false }));
    strictEqual(plain.length, 2);
    for (const e of plain) {
      ok(!e.message.includes('Did you mean'), e.message);
      strictEqual(e._suggested, undefined);
    }

    for (const args of [['json'], ['agent-context'], ['overview', '--json'], ['check']]) {
      ok(run(args).stdout.includes('Did you mean'), `${args.join(' ')} should print the suggestion`);
    }
  });

  it('does not warn about missing back-ref when the outbound entry uses `>` prefix (A4)', () => {
    const root = setupRefProject();
    // a.md → b.md is one-way via the `>` prefix; b.md doesn't reference a back.
    // The reciprocity check should skip the warning entirely.
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - "> docs/plans/b.md"\n---\n# A\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'b.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# B\n');
    const result = run(['check', '--verbose']);
    ok(!result.stdout.includes('does not reference back'),
      `one-way ref should suppress reciprocity warning. stdout: ${result.stdout}`);
  });

  it('still warns when an unprefixed sibling in a mixed list lacks a back-ref (A4)', () => {
    const root = setupRefProject();
    // a.md → b.md is one-way (silent); a.md → c.md is two-way (must reciprocate, but c.md doesn't).
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - "> docs/plans/b.md"\n  - docs/plans/c.md\n---\n# A\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'b.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# B\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'c.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# C\n');
    const result = run(['check', '--verbose']);
    const backRefLines = result.stdout.split('\n').filter(l => l.includes('does not reference back'));
    strictEqual(backRefLines.length, 1,
      `expected exactly one reciprocity warning, got: ${backRefLines.join(' | ')}`);
    ok(backRefLines[0].includes('docs/plans/c.md'),
      `reciprocity warning should target the unprefixed entry. got: ${backRefLines[0]}`);
    ok(!backRefLines[0].includes('docs/plans/b.md'),
      `reciprocity warning should not target the prefixed entry. got: ${backRefLines[0]}`);
  });

  it('filters suggestions by ref-field type (related_plans → plans only)', () => {
    // Set up a doc-typed file with a similar basename and a plan-typed file. A
    // `related_plans` typo should suggest the plan, not the doc.
    const root = setupRefProject();
    writeFileSync(path.join(root, 'docs', 'plans', 'payments.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\n---\n# Payments plan\n');
    writeFileSync(path.join(root, 'docs', 'payment.md'),
      '---\ntype: doc\nstatus: active\nupdated: 2025-01-01\n---\n# Payment doc\n');
    writeFileSync(path.join(root, 'docs', 'plans', 'a.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\nrelated_plans:\n  - docs/plans/paymentz.md\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('Did you mean'),
      `expected suggestion line, got: ${result.stdout}`);
    ok(result.stdout.includes('payments.md'),
      `should suggest the plan-typed file. got: ${result.stdout}`);
  });
});

// Archived docs suppress taxonomy noise and keep their dead links as dated records.
describe('archived status validation', () => {
  function setupArchivedProject() {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-archnoise-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs', 'archived'), { recursive: true });
    // Use a config that mirrors custom shape: archived status has quiet:true
    // (sugar for skipStale + skipWarnings), and a surfaces taxonomy is set.
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
      export const root = 'docs';
      export const taxonomy = { surfaces: ['frontend', 'backend'] };
      export const referenceFields = { bidirectional: ['related_plans'], unidirectional: [] };
    `);
    return tmpDir;
  }

  it('does NOT warn about Unknown surface for archived docs', () => {
    const root = setupArchivedProject();
    // Archived plan with a surface that's NOT in the taxonomy.
    writeFileSync(path.join(root, 'docs', 'archived', 'old.md'),
      '---\ntype: plan\nstatus: archived\nupdated: 2025-01-01\nsurface: legacy-thing\n---\n# Old\n');
    const result = run(['check', '--verbose']);
    ok(!result.stdout.includes('Unknown surface'),
      `archived plan with unknown surface should not warn. stdout: ${result.stdout}`);
  });

  it('still warns about Unknown surface for live docs', () => {
    const root = setupArchivedProject();
    writeFileSync(path.join(root, 'docs', 'live.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\nmodule: foo\nsurface: legacy-thing\ncurrent_state: x\nnext_step: y\n---\n# Live\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('Unknown surface'),
      `live plan with unknown surface should warn. stdout: ${result.stdout}`);
    ok(result.stdout.includes('runlist surfaces'),
      `unknown-surface warning should hint at the lookup command. stdout: ${result.stdout}`);
  });

  it('unknown-surface warning suggests close matches via did-you-mean', () => {
    const root = setupArchivedProject();
    writeFileSync(path.join(root, 'docs', 'live.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\nmodule: foo\nsurface: frontent\ncurrent_state: x\nnext_step: y\n---\n# Live\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('Did you mean'),
      `unknown-surface warning should include did-you-mean. stdout: ${result.stdout}`);
    ok(result.stdout.includes('frontend'),
      `did-you-mean should propose 'frontend' for typo 'frontent'. stdout: ${result.stdout}`);
  });

  it('counts broken references in archived docs apart and passes', () => {
    const root = setupArchivedProject();
    writeFileSync(path.join(root, 'docs', 'archived', 'old.md'),
      '---\ntype: plan\nstatus: archived\nupdated: 2025-01-01\nrelated_plans:\n  - ./gone-forever.md\n---\n# Old\n\nSee [gone](./deleted.md).\n');
    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `archived dead links must not fail. stdout: ${result.stdout}`);
    ok(!result.stdout.includes('does not resolve'), result.stdout);
    ok(result.stdout.includes('- errors: 0'), result.stdout);
    ok(result.stdout.includes('2 broken references in archived documents, not checked'), result.stdout);

    const json = run(['check', '--json']);
    strictEqual(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    strictEqual(parsed.errorCount, 0);
    strictEqual(parsed.archivedBrokenRefCount, 2);
    strictEqual(parsed.passed, true);
  });

  it('treats an archive status outside the archive folder, and an archived prompt, as archived', () => {
    const root = setupArchivedProject();
    writeFileSync(path.join(root, 'docs', 'closed.md'),
      '---\ntype: plan\nstatus: archived\nupdated: 2025-01-01\n---\n# Closed\n\nSee [gone](./deleted.md).\n');
    mkdirSync(path.join(root, 'docs', 'prompts', 'archived'), { recursive: true });
    writeFileSync(path.join(root, 'docs', 'prompts', 'archived', 'old-prompt.md'),
      '---\ntype: prompt\nstatus: archived\ncreated: 2025-01-01\n---\n# Old prompt\n\nSee [gone](../../deleted.md).\n');
    const parsed = JSON.parse(run(['check', '--json']).stdout);
    strictEqual(parsed.errors.filter(e => /does not resolve/.test(e.message)).length, 0, JSON.stringify(parsed.errors));
    strictEqual(parsed.archivedBrokenRefCount, 2);
  });

  it('still fails a live doc broken link, and a live link to an archived doc is unchanged', () => {
    const root = setupArchivedProject();
    writeFileSync(path.join(root, 'docs', 'archived', 'old.md'),
      '---\ntype: plan\nstatus: archived\nupdated: 2025-01-01\n---\n# Old\n');
    writeFileSync(path.join(root, 'docs', 'live.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\ncurrent_state: x\nnext_step: y\nrelated_plans:\n  - ./archived/old.md\n  - ./archived/missing.md\n---\n# Live\n\nSee [old](./archived/old.md) and [gone](./deleted.md).\n');
    const result = run(['check', '--json']);
    strictEqual(result.status, 1, result.stdout);
    const parsed = JSON.parse(result.stdout);
    const broken = parsed.errors.filter(e => e.path === 'docs/live.md' && /does not resolve/.test(e.message)).map(e => e.message);
    strictEqual(broken.length, 2, JSON.stringify(broken));
    ok(broken.some(m => m.includes('./archived/missing.md')), JSON.stringify(broken));
    ok(broken.some(m => m.includes('./deleted.md')), JSON.stringify(broken));
    ok(!broken.some(m => m.includes('`./archived/old.md`')), JSON.stringify(broken));
    strictEqual(parsed.archivedBrokenRefCount, 0);
    const text = run(['check']);
    strictEqual(text.status, 1);
    ok(!text.stdout.includes('in archived documents, not checked'), text.stdout);
  });

  it('still errors on unresolved ref-field entries in live docs', () => {
    const root = setupArchivedProject();
    writeFileSync(path.join(root, 'docs', 'live.md'),
      '---\ntype: plan\nstatus: active\nupdated: 2025-01-01\nmodule: foo\ncurrent_state: x\nnext_step: y\nrelated_plans:\n  - ./missing.md\n---\n# Live\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('does not resolve'),
      `live doc with missing ref-field target should error. stdout: ${result.stdout}`);
  });
});

describe('reference validation coverage ratchet', () => {
  function setupTypeScopedProject() {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-refcoverage-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
      export const root = 'docs';
      export const referenceFields = { bidirectional: [], unidirectional: ['related_docs'] };
      export const types = {
        doc: { statuses: {
          current: { context: 'expanded', quiet: true },
          outdated: { context: 'counted', terminal: true, quiet: true },
        } },
        research: { statuses: {
          current: { context: 'listed', quiet: true },
          outdated: { context: 'listed', quiet: true },
        } },
        journey: { statuses: {
          current: { context: 'listed', quiet: true },
        } },
        plan: { statuses: {
          partial: { context: 'counted', quiet: true },
        } },
      };
    `);
    return tmpDir;
  }

  it('checks quiet live refs and body links as errors', () => {
    const root = setupTypeScopedProject();
    const cases = [
      ['doc', 'current'],
      ['journey', 'current'],
      ['research', 'current'],
      ['plan', 'partial'],
    ];
    for (const [type, status] of cases) {
      writeFileSync(path.join(root, 'docs', `${type}.md`),
        `---\ntype: ${type}\nstatus: ${status}\nupdated: 2026-08-24\nrelated_docs:\n  - ./missing-ref.md\n---\n# ${type}\n`);
    }
    writeFileSync(path.join(root, 'docs', 'doc.md'),
      '---\ntype: doc\nstatus: current\nupdated: 2026-08-24\nrelated_docs:\n  - ./missing-ref.md\n---\n# doc\n\n[missing body](./missing-body.md)\n');
    const result = run(['check', '--json']);
    const json = JSON.parse(result.stdout);
    strictEqual(result.status, 1);
    strictEqual(json.errorCount, 5);
    strictEqual(json.referenceValidation.checkedDocs, 4);
    strictEqual(json.referenceValidation.terminalDocsSkipped, 0);
    for (const [type] of cases) {
      ok(json.errors.some(issue => issue.path === `docs/${type}.md` && issue.meta?.kind === 'ref-resolution'));
    }
    ok(json.errors.some(issue => issue.meta?.field === 'body-link'));
  });

  it('checks links in terminal docs while keeping status scoped to its type', () => {
    const root = setupTypeScopedProject();
    writeFileSync(path.join(root, 'docs', 'history.md'),
      '---\ntype: doc\nstatus: outdated\nupdated: 2026-08-24\nrelated_docs:\n  - ./gone.md\n---\n# History\n\n[gone](./gone.md)\n');
    writeFileSync(path.join(root, 'docs', 'research.md'),
      '---\ntype: research\nstatus: outdated\nupdated: 2026-08-24\nrelated_docs:\n  - ./missing.md\n---\n# Research\n\n[missing](./missing.md)\n');
    const result = run(['check', '--json']);
    const json = JSON.parse(result.stdout);
    strictEqual(result.status, 1);
    strictEqual(json.referenceValidation.checkedDocs, 2);
    strictEqual(json.referenceValidation.terminalDocsSkipped, 0);
    ok(json.errors.some(issue => issue.path === 'docs/history.md' && issue.meta?.kind === 'ref-resolution'));
    ok(json.errors.some(issue => issue.path === 'docs/history.md' && issue.meta?.kind === 'body-link-resolution'));
    ok(json.errors.some(issue => issue.path === 'docs/research.md' && issue.meta?.kind === 'ref-resolution'));
    ok(json.errors.some(issue => issue.path === 'docs/research.md' && issue.meta?.field === 'body-link'));

    const text = run(['check']);
    ok(text.stdout.includes('reference validation: 2 docs checked; 0 terminal docs skipped'));
  });
});

describe('rootStatuses validation', () => {
  function setupMultiRootProject() {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-rootstatus-'));
    mkdirSync(path.join(tmpDir, '.git'));
    mkdirSync(path.join(tmpDir, 'plans'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'modules'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), `
      export const root = ['plans', 'modules'];
      export const statuses = {
        rootStatuses: {
          'modules': ['implemented', 'partial'],
        },
      };
    `);
    return { plans: path.join(tmpDir, 'plans'), modules: path.join(tmpDir, 'modules') };
  }

  function run(args) {
    const bin = path.resolve(import.meta.dirname, '..', 'bin', 'dotmd.mjs');
    return spawnSync('node', [bin, ...args, '--config', path.join(tmpDir, 'dotmd.config.mjs')], {
      cwd: tmpDir, encoding: 'utf8',
    });
  }

  it('accepts root-specific status without warning', () => {
    const dirs = setupMultiRootProject();
    writeFileSync(path.join(dirs.modules, 'a.md'),
      '---\nstatus: implemented\nupdated: 2025-01-01\n---\n# A\n');
    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `stderr: ${result.stderr}`);
    ok(!result.stdout.includes('Unknown status'), 'no unknown status warning for root-allowed status');
  });

  it('warns when root-specific status used in wrong root', () => {
    const dirs = setupMultiRootProject();
    writeFileSync(path.join(dirs.plans, 'a.md'),
      '---\nstatus: implemented\nupdated: 2025-01-01\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('Unknown status'), 'warns about implemented in plans root');
  });

  it('global statuses valid in all roots', () => {
    const dirs = setupMultiRootProject();
    writeFileSync(path.join(dirs.modules, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# A\n');
    writeFileSync(path.join(dirs.plans, 'b.md'),
      '---\nstatus: active\nupdated: 2025-01-01\n---\n# B\n');
    const result = run(['check', '--verbose']);
    strictEqual(result.status, 0, `stderr: ${result.stderr}`);
    ok(!result.stdout.includes('Unknown status'), 'global status valid everywhere');
  });

  it('treats root-specific status as known for lifecycle field enforcement', () => {
    const dirs = setupMultiRootProject();
    // implemented without updated — should get error because it's now a known status
    writeFileSync(path.join(dirs.modules, 'a.md'),
      '---\nstatus: implemented\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(result.stdout.includes('Missing frontmatter `updated`'), 'enforces updated for known root status');
  });
});

describe('F18: singular module/surface deprecation warning', () => {
  it('warns when only singular `module:` is set, names the migration target', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nmodule: catalog\n---\n# A\n');
    const result = run(['check', '--verbose']);
    const matches = result.stdout.split('\n').filter(l => l.includes('`module:` (singular) is deprecated'));
    strictEqual(matches.length, 1, `expected exactly one deprecation warning, got: ${result.stdout}`);
    ok(matches[0].includes('modules: ["catalog"]'), `expected migration target in message: ${matches[0]}`);
  });

  it('warns when singular + plural agree (target shows single value, no dup)', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nmodule: catalog\nmodules:\n  - catalog\n---\n# A\n');
    const result = run(['check', '--verbose']);
    const matches = result.stdout.split('\n').filter(l => l.includes('`module:` (singular) is deprecated'));
    strictEqual(matches.length, 1, `expected exactly one deprecation warning, got: ${result.stdout}`);
    ok(matches[0].includes('modules: ["catalog"]'), `target should be deduped to one value: ${matches[0]}`);
  });

  it('warns when singular + plural diverge (target shows merged list)', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nmodule: catalog\nmodules:\n  - other\n---\n# A\n');
    const result = run(['check', '--verbose']);
    const matches = result.stdout.split('\n').filter(l => l.includes('`module:` (singular) is deprecated'));
    strictEqual(matches.length, 1, `expected exactly one deprecation warning, got: ${result.stdout}`);
    ok(matches[0].includes('modules: ["catalog", "other"]'), `target should merge: ${matches[0]}`);
  });

  it('no longer emits the old "both module/modules set with different values" message', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nmodule: catalog\nmodules:\n  - other\n---\n# A\n');
    const result = run(['check', '--verbose']);
    ok(!result.stdout.includes('set with different values'),
      `F3 divergence message should be subsumed: ${result.stdout}`);
  });

  it('warns for singular surface: too', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nsurface: web\n---\n# A\n');
    const result = run(['check', '--verbose']);
    const matches = result.stdout.split('\n').filter(l => l.includes('`surface:` (singular) is deprecated'));
    strictEqual(matches.length, 1, `expected exactly one deprecation warning, got: ${result.stdout}`);
    ok(matches[0].includes('surfaces: ["web"]'), `expected migration target in message: ${matches[0]}`);
  });

  it('gives manual guidance for a non-string singular value', () => {
    const docsDir = setupProject();
    writeFileSync(path.join(docsDir, 'a.md'),
      '---\nstatus: active\nupdated: 2025-01-01\nsurface: false\n---\n# A\n');
    const result = run(['check', '--verbose']);
    const matches = result.stdout.split('\n').filter(l => l.includes('`surface:` (singular) is deprecated'));
    strictEqual(matches.length, 1, `expected exactly one deprecation warning, got: ${result.stdout}`);
    ok(matches[0].includes('manually') && !matches[0].includes('lint --fix'), matches[0]);
  });
});

describe('scan floor (minDocs)', () => {
  function seed(docsDir, n) {
    for (let i = 0; i < n; i++) {
      writeFileSync(path.join(docsDir, `d${i}.md`),
        `---\nstatus: active\nupdated: 2025-01-01\n---\n# D${i}\n`);
    }
  }

  it('is off by default — a tiny corpus is not an error', () => {
    const docsDir = setupProject();
    seed(docsDir, 2);
    const r = run(['check']);
    strictEqual(r.status, 0, `stdout: ${r.stdout}`);
    ok(!r.stdout.includes('scan surface'), r.stdout);
  });

  it('fails when the corpus is under the configured floor', () => {
    const docsDir = setupProject();
    seed(docsDir, 2);
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
      `export const root = 'docs';\nexport const minDocs = 50;\n`);
    const r = run(['check']);
    strictEqual(r.status, 1, `stdout: ${r.stdout}`);
    ok(r.stdout.includes('only 2 docs in the scan surface (expected at least 50)'), r.stdout);
  });

  it('passes when the floor is met', () => {
    const docsDir = setupProject();
    seed(docsDir, 4);
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
      `export const root = 'docs';\nexport const minDocs = 4;\n`);
    const r = run(['check']);
    strictEqual(r.status, 0, `stdout: ${r.stdout}`);
  });

  it('--min-docs overrides config for one run', () => {
    const docsDir = setupProject();
    seed(docsDir, 2);
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
      `export const root = 'docs';\nexport const minDocs = 50;\n`);
    strictEqual(run(['check', '--min-docs', '1']).status, 0);
    ok(run(['check', '--min-docs', '99']).stdout.includes('expected at least 99'));
  });

  // A single-file check is a deliberate subset, not a claim about corpus size.
  it('never fires on a path-scoped check', () => {
    const docsDir = setupProject();
    seed(docsDir, 2);
    const r = run(['check', '--min-docs', '999', path.join(docsDir, 'd0.md')]);
    strictEqual(r.status, 0, `stdout: ${r.stdout}`);
    ok(!r.stdout.includes('scan surface'), r.stdout);
  });

  // The `--min-docs` VALUE is not a path, but a real path must survive in either
  // order — an earlier cut dropped the first positional whenever the flag was
  // absent, silently widening every scoped check to the whole repo.
  it('keeps the path target whichever side of the flag it sits on', () => {
    const docsDir = setupProject();
    seed(docsDir, 3);
    for (const args of [
      ['check', path.join(docsDir, 'd0.md'), '--min-docs', '999'],
      ['check', '--min-docs', '999', path.join(docsDir, 'd0.md')],
      ['check', path.join(docsDir, 'd0.md')],
    ]) {
      const r = run(args);
      ok(r.stdout.includes('docs scanned: 1'), `${args.join(' ')} → ${r.stdout}`);
    }
  });

  it('reports the floor breach in --json with a machine-readable kind', () => {
    const docsDir = setupProject();
    seed(docsDir, 2);
    const r = run(['check', '--min-docs', '50', '--json']);
    strictEqual(r.status, 1);
    const out = JSON.parse(r.stdout);
    const floor = out.errors.find(e => e.meta?.kind === 'scan-floor');
    ok(floor, `expected a scan-floor error: ${r.stdout}`);
    strictEqual(floor.meta.found, 2);
    strictEqual(floor.meta.floor, 50);
    strictEqual(out.passed, false);
  });

  it('rejects a non-numeric --min-docs instead of silently ignoring it', () => {
    setupProject();
    const r = run(['check', '--min-docs', 'lots']);
    strictEqual(r.status, 1);
    ok(r.stderr.includes('--min-docs'), r.stderr);
  });

  it('warns and stays off for an invalid configured value', () => {
    const docsDir = setupProject();
    seed(docsDir, 2);
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
      `export const root = 'docs';\nexport const minDocs = -3;\n`);
    const r = run(['check', '--verbose']);
    strictEqual(r.status, 0, `stdout: ${r.stdout}`);
    const all = r.stdout + r.stderr;
    ok(all.includes('minDocs must be a positive integer'), all);
    ok(!all.includes("unknown key 'minDocs'"), 'minDocs must be a recognized config key');
  });
});

describe('plan size', () => {
  const KB = 1024;
  // A plan of about `kb` KB: three sections, the first holding half the bulk.
  function sizedPlan(kb, status = 'active') {
    const filler = n => `${'w'.repeat(99)}\n`.repeat(Math.max(1, Math.round(n * KB / 100)));
    return [
      '---', 'type: plan', `status: ${status}`, `updated: ${new Date().toISOString().slice(0, 10)}`,
      'current_state: Underway.', 'next_step: Continue.', '---',
      '# Lantern', '',
      '## Wicks', filler(kb / 2),
      '## Glass', filler(kb / 3),
      '## Oil', filler(kb / 6),
    ].join('\n');
  }
  function sizeIssues(doc) {
    return [...doc.errors, ...doc.warnings].filter(i => i.meta?.kind === 'plan-size');
  }
  async function check(raw, status = 'active') {
    setupProject();
    const config = await resolveConfig(tmpDir);
    const doc = { type: 'plan', status, path: 'docs/lantern.md', warnings: [], errors: [] };
    validatePlanSize(doc, raw, config);
    return doc;
  }

  it('says nothing about a plan under the warning limit', async () => {
    const doc = await check(sizedPlan(40));
    deepStrictEqual(sizeIssues(doc), []);
  });

  it('groups thousands in sizes over 999 KB', async () => {
    const [issue] = sizeIssues(await check(sizedPlan(1100)));
    ok(issue.message.startsWith('Plan is 1,100 KB, over the 100 KB limit'), issue.message);
    ok(issue.message.includes('(line 10, 550 KB)'), issue.message);
  });

  it('warns over 50 KB and names the largest sections, largest first', async () => {
    const raw = sizedPlan(70);
    const lineOf = heading => raw.split('\n').indexOf(heading) + 1;
    const doc = await check(raw);
    strictEqual(doc.errors.length, 0);
    const [issue] = sizeIssues(doc);
    strictEqual(issue.level, 'warning');
    strictEqual(issue.meta.tier, 'warning');
    ok(issue.message.includes('over the 50 KB limit'), issue.message);
    deepStrictEqual(issue.meta.sections.map(s => [s.heading, s.line]),
      [['Wicks', 10], ['Glass', lineOf('## Glass')], ['Oil', lineOf('## Oil')], ['Lantern', 8]]);
    ok(issue.meta.sections[0].bytes > issue.meta.sections[1].bytes);
    ok(issue.message.includes('`## Wicks` (line 10, 35 KB)'), issue.message);
  });

  it('warns over 100 KB, never an error, and suggests consolidating or splitting', async () => {
    const doc = await check(sizedPlan(130));
    strictEqual(doc.errors.length, 0);
    const [issue] = sizeIssues(doc);
    strictEqual(issue.level, 'warning');
    strictEqual(issue.meta.tier, 'problem');
    strictEqual(issue.meta.limitBytes, 100 * KB);
    ok(issue.message.includes('over the 100 KB limit'), issue.message);
    ok(issue.message.includes('Consider consolidating it, or splitting it into child plans'), issue.message);
    ok(issue.message.includes('a history record (`runlist split --to record`)'), issue.message);
  });

  it('skips archived plans', async () => {
    deepStrictEqual(sizeIssues(await check(sizedPlan(130, 'archived'), 'archived')), []);
  });

  it('takes its limits and section count from config', async () => {
    setupProject();
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'),
      "export const root = 'docs';\nexport const planSize = { warnKB: 5, problemKB: 20, sections: 1 };");
    const config = await resolveConfig(tmpDir);
    const small = { type: 'plan', status: 'active', path: 'docs/lantern.md', warnings: [], errors: [] };
    validatePlanSize(small, sizedPlan(10), config);
    const [warning] = sizeIssues(small);
    strictEqual(warning.meta.tier, 'warning');
    ok(warning.message.includes('over the 5 KB limit'), warning.message);
    deepStrictEqual(warning.meta.sections.map(s => s.heading), ['Wicks']);
    const large = { type: 'plan', status: 'active', path: 'docs/lantern.md', warnings: [], errors: [] };
    validatePlanSize(large, sizedPlan(30), config);
    strictEqual(sizeIssues(large)[0].meta.tier, 'problem');
  });

  it('is off when config sets planSize to false', async () => {
    setupProject();
    writeFileSync(path.join(tmpDir, 'dotmd.config.mjs'), "export const root = 'docs';\nexport const planSize = false;");
    const config = await resolveConfig(tmpDir);
    const off = { type: 'plan', status: 'active', path: 'docs/lantern.md', warnings: [], errors: [] };
    validatePlanSize(off, sizedPlan(130), config);
    deepStrictEqual(sizeIssues(off), []);
  });

  it('shows in check --verbose and does not fail check', () => {
    const dir = setupProject();
    writeFileSync(path.join(dir, 'lantern.md'), sizedPlan(130));
    const checked = run(['check', '--dry-run', '--json']);
    const report = JSON.parse(checked.stdout);
    const issue = report.warnings.find(i => i.meta?.kind === 'plan-size');
    ok(issue, checked.stdout);
    strictEqual(issue.path, 'docs/lantern.md');
    ok(!report.errors.some(i => i.meta?.kind === 'plan-size'), checked.stdout);
    const verbose = run(['check', '--dry-run', '--verbose']);
    ok(verbose.stdout.includes('docs/lantern.md: Plan is'), verbose.stdout + verbose.stderr);
  });
});
