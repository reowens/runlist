import { deepStrictEqual, doesNotMatch, match, strictEqual } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createDocumentLibrary } from '../src/app-library.mjs';
import { resolveConfig } from '../src/config.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from '../src/frontmatter.mjs';
import { buildIndex } from '../src/index.mjs';

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
const planPath = name => `docs/plans/${name}.md`;

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'runlist-hub-compatibility-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  mkdirSync(path.join(root, 'docs/plans/archived'), { recursive: true });
  writeFileSync(path.join(root, 'runlist.config.mjs'), `
    export const root = 'docs';
    export const referenceFields = {
      bidirectional: ['related_plans'],
      unidirectional: ['parent_plan', 'runlist'],
    };
  `);
  function run(...argv) {
    return spawnSync(process.execPath, [bin, ...argv], { cwd: root, encoding: 'utf8' });
  }
  function succeed(...argv) {
    const result = run(...argv);
    strictEqual(result.status, 0, result.stderr);
    return result.stdout;
  }
  function write(name, fields = '') {
    const raw = `---\ntype: plan\nstatus: planned\ntitle: ${name}\nupdated: 2026-12-06\n${fields}\n---\n# ${name}\n`;
    writeFileSync(path.join(root, planPath(name)), raw);
    return raw;
  }
  const read = name => readFileSync(path.join(root, planPath(name)), 'utf8');
  const frontmatter = name => parseSimpleFrontmatter(extractFrontmatter(read(name)).frontmatter);
  const children = name => JSON.parse(succeed('lists', 'show', name, '--json')).children.map(child => child.path);
  write('alpha');
  write('beta');
  return { root, run, succeed, write, read, frontmatter, children };
}

it('reads either key in order, previews migration by default, and reapplies as a no-op', t => {
  const { succeed, write, read, children } = fixture(t);
  const old = write('legacy', 'runlist:\n  - beta.md\n  # Keep the ordered list.\n  - alpha.md');
  const archived = write('archived/old', 'runlist: [alpha.md, beta.md]');
  const current = write('current', 'hub: [beta.md, alpha.md]');
  const expected = [planPath('beta'), planPath('alpha')];
  deepStrictEqual(children('legacy'), expected);
  deepStrictEqual(children('current'), expected);

  deepStrictEqual(JSON.parse(succeed('doctor', '--migrate-hubs', '--json')), { dryRun: true, files: [planPath('legacy')] });
  deepStrictEqual(JSON.parse(succeed('doctor', '--migrate-hubs', '--apply', '--dry-run', '--json')), { dryRun: true, files: [planPath('legacy')] });
  strictEqual(read('legacy'), old);
  deepStrictEqual(JSON.parse(succeed('doctor', '--migrate-hubs', '--apply', '--json')), { dryRun: false, files: [planPath('legacy')] });
  strictEqual(read('legacy'), old.replace('runlist:', 'hub:'));
  strictEqual(read('current'), current);
  strictEqual(read('archived/old'), archived);
  deepStrictEqual(children('legacy'), expected);
  deepStrictEqual(JSON.parse(succeed('doctor', '--migrate-hubs', '--apply', '--json')), { dryRun: false, files: [] });
  strictEqual(read('legacy'), old.replace('runlist:', 'hub:'));
});

it('keeps legacy and equal dual fields synchronized until explicitly migrated', t => {
  const { succeed, write, read, frontmatter, children } = fixture(t);
  write('legacy', 'runlist: [alpha.md, beta.md]');
  write('both', 'hub:\n  - alpha.md\n\n  # Keep this comment.\n  - beta.md\nrunlist: [alpha.md, beta.md]');
  for (const name of ['legacy', 'both']) {
    succeed('list', 'reorder', name, 'beta', 'alpha');
    deepStrictEqual(children(name), [planPath('beta'), planPath('alpha')]);
    deepStrictEqual(frontmatter(name).runlist, ['beta.md', 'alpha.md']);
  }
  doesNotMatch(read('legacy'), /^hub:/m);
  deepStrictEqual(frontmatter('both').hub, ['beta.md', 'alpha.md']);
  match(read('both'), /# Keep this comment\./);
  succeed('doctor', '--migrate-hubs', 'both', '--apply');
  doesNotMatch(read('both'), /^runlist:/m);
  deepStrictEqual(frontmatter('both').hub, ['beta.md', 'alpha.md']);
  match(read('both'), /# Keep this comment\./);
  match(read('legacy'), /^runlist:/m);
});

it('rejects conflicting schedules before any file is migrated or reordered', t => {
  const { run, write, read } = fixture(t);
  const migratable = write('aaa-migratable', 'runlist: [alpha.md, beta.md]');
  const conflict = write('zzz-conflict', 'hub: [beta.md, alpha.md]\nrunlist: [alpha.md, beta.md]');
  const migration = run('doctor', '--migrate-hubs', '--apply');
  strictEqual(migration.status, 1);
  match(migration.stderr, /conflicting or duplicate hub: and runlist: membership/);
  match(migration.stderr, /zzz-conflict\.md/);
  strictEqual(read('aaa-migratable'), migratable);
  strictEqual(read('zzz-conflict'), conflict);

  const reorder = run('lists', 'reorder', 'zzz-conflict', 'beta', 'alpha');
  strictEqual(reorder.status, 1);
  match(reorder.stderr, /conflicting hub: and runlist: membership/);
  strictEqual(read('zzz-conflict'), conflict);
});

it('scaffolds canonical hubs, preserves the legacy flag, and honors explicit execution modes', async t => {
  const { root, succeed, write, frontmatter, children } = fixture(t);
  succeed('new', 'plan', 'sample', '--hub', 'beta,alpha');
  succeed('new', 'plan', 'legacy', '--runlist', 'beta,alpha');
  deepStrictEqual(frontmatter('sample').hub, ['sample-01-beta.md', 'sample-02-alpha.md']);
  strictEqual(frontmatter('sample').runlist, undefined);
  deepStrictEqual(frontmatter('legacy').runlist, ['legacy-01-beta.md', 'legacy-02-alpha.md']);
  write('implicit-hub');
  write('implicit-runlist');
  write('feature-hub', 'execution_mode: implementation');
  write('feature-runlist', 'execution_mode: implementation');

  const config = await resolveConfig(root);
  const index = buildIndex(config, { fast: true });
  const library = createDocumentLibrary(config);
  const rows = await library.all();
  for (const [name, field] of [['sample', 'hub'], ['legacy', 'runlist']]) {
    const expected = [`${name}-01-beta.md`, `${name}-02-alpha.md`];
    deepStrictEqual(index.docs.find(doc => doc.path === planPath(name)).refFields[field], expected);
    const pathName = planPath(name);
    strictEqual(rows.find(row => row.path === pathName).kind, 'hub');
    const memberPaths = expected.map(ref => `docs/plans/${ref}`);
    const relations = library.relations(pathName, frontmatter(name), '');
    deepStrictEqual(relations.filter(relation => relation.label === 'Hub members').map(relation => relation.target.path), memberPaths);
    deepStrictEqual(children(name), memberPaths);
  }
  const { lists } = JSON.parse(succeed('lists', '--json'));
  const paths = lists.map(hub => hub.path).sort();
  deepStrictEqual(paths, ['implicit-hub', 'implicit-runlist'].map(planPath));
});

it('rewrites ordered references on rename with explicitly legacy configuration', t => {
  const { root, succeed, write, frontmatter } = fixture(t);
  write('current', 'hub: [beta.md, alpha.md]');
  write('legacy', 'runlist: [beta.md, alpha.md]');
  strictEqual(spawnSync('git', ['add', '--all'], { cwd: root }).status, 0);
  succeed('rename', planPath('alpha'), 'renamed-member');
  deepStrictEqual(frontmatter('current').hub, ['beta.md', 'renamed-member.md']);
  deepStrictEqual(frontmatter('legacy').runlist, ['beta.md', 'renamed-member.md']);
});
