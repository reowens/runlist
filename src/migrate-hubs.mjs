import { readFileSync } from 'node:fs';
import { extractFrontmatter, parseSimpleFrontmatter, replaceFrontmatter, rewriteFrontmatterField } from './frontmatter.mjs';
import { hubOrderConflict } from './hub.mjs';
import { publishRepairs, resolveRepairSources } from './repair-sources.mjs';
import { die, isArchivedPath, toRepoPath } from './util.mjs';

export function runMigrateHubs(config, opts = {}) {
  const { dryRun = true, json = false, out = process.stdout } = opts;
  const files = resolveRepairSources(opts.files ?? [], config);
  const repairs = [];
  const conflicts = [];

  for (const path of files) {
    const repoPath = toRepoPath(path, config.repoRoot);
    if (isArchivedPath(repoPath, config)) continue;
    const raw = readFileSync(path, 'utf8');
    const { frontmatter } = extractFrontmatter(raw);
    const warnings = [];
    const fm = parseSimpleFrontmatter(frontmatter, warnings);
    if (fm.type !== 'plan' || config.lifecycle.archiveStatuses.has(fm.status) || !Object.hasOwn(fm, 'runlist')) continue;
    if (hubOrderConflict(fm) || warnings.some(w => w.key === 'hub' || w.key === 'runlist')) {
      conflicts.push(repoPath);
      continue;
    }

    const migrated = Object.hasOwn(fm, 'hub')
      ? rewriteFrontmatterField(frontmatter, 'runlist', null)
      : frontmatter.replace(/^runlist:/m, 'hub:');
    repairs.push({ path, repoPath, expectedContent: raw, content: replaceFrontmatter(raw, migrated) });
  }

  if (conflicts.length) {
    die(`No hubs migrated. Reconcile conflicting or duplicate hub: and runlist: membership in:\n  ${conflicts.join('\n  ')}`);
  }
  publishRepairs(repairs, config, { ...opts, dryRun });
  if (json) {
    out.write(JSON.stringify({ dryRun, files: repairs.map(item => item.repoPath) }, null, 2) + '\n');
  } else if (repairs.length) {
    out.write(`${dryRun ? 'Would migrate' : 'Migrated'} ${repairs.length} ordered hub(s):\n  ${repairs.map(item => item.repoPath).join('\n  ')}\n`);
  } else {
    out.write('No ordered hub fields to migrate.\n');
  }
}
