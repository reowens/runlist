import path from 'node:path';
import { readFileSync } from 'node:fs';
import { extractFrontmatter, parseSimpleFrontmatter, replaceFrontmatter } from './frontmatter.mjs';
import { PARENT_GUIDANCE, parentConflict, upsertFrontmatterField } from './parent-plan.mjs';
import { mutateFileSet } from './atomic-mutation.mjs';
import { authorizeManagedSource } from './managed-path.mjs';
import { buildIndex, resolveDocArg } from './index.mjs';
import { dim, bold } from './color.mjs';
import { die, isArchivedPath, normalizeStringList, nowIso, resolveRefPath, toRepoPath } from './util.mjs';

// A plan's children are the live plans whose `parent_plan` names it. This is
// the relationship plans are filed by; a hub's `runlist:` array and its body
// order list are read beside it by `runlist children`.

const STATUS_RANK = ['in-session', 'active', 'planned', 'partial', 'awaiting', 'queued-after', 'paused', 'blocked'];
const rank = status => {
  const i = STATUS_RANK.indexOf(status);
  return i === -1 ? STATUS_RANK.length : i;
};

/** Children by status, then the most recently updated first. */
export function byStatusThenAge(a, b) {
  return rank(a.status) - rank(b.status) || (a.daysSinceUpdate ?? 0) - (b.daysSinceUpdate ?? 0) || a.path.localeCompare(b.path);
}

function archiveSet(config) {
  return config.lifecycle?.archiveStatuses ?? new Set(['archived']);
}

export function isLivePlan(doc, config) {
  return doc.type === 'plan' && !archiveSet(config).has(doc.status) && !isArchivedPath(doc.path, config);
}

/** The repo path a document's `parent_plan` resolves to, or null. */
export function parentPathOf(doc, config) {
  const refs = normalizeStringList(doc.refFields?.parent_plan);
  if (refs.length !== 1) return null;
  const [ref] = refs;
  const clean = String(ref).replace(/^>\s*/, '').replace(/#.*$/, '').trim();
  if (!clean) return null;
  const abs = resolveRefPath(clean, path.dirname(path.join(config.repoRoot, doc.path)), config.repoRoot);
  // A parent that does not resolve is still named, so the tree can list it.
  return abs ? toRepoPath(abs, config.repoRoot) : path.posix.normalize(path.posix.join(path.posix.dirname(doc.path), clean));
}

/** Map of parent repo path → its live child plans, each list sorted. */
export function childrenByParent(index, config) {
  const map = new Map();
  for (const doc of index.docs) {
    if (!isLivePlan(doc, config)) continue;
    const parent = parentPathOf(doc, config);
    if (!parent || parent === doc.path) continue;
    if (!map.has(parent)) map.set(parent, []);
    map.get(parent).push(doc);
  }
  for (const list of map.values()) list.sort(byStatusThenAge);
  return map;
}

export function loadIndex(config) {
  return buildIndex(config, { fast: true });
}

export function childRow(doc) {
  return {
    ref: doc.path,
    path: doc.path,
    status: doc.status ?? null,
    type: doc.type ?? 'plan',
    title: doc.title ?? path.basename(doc.path, '.md'),
    parentPlan: normalizeStringList(doc.refFields?.parent_plan)[0] ?? null,
    missing: false,
    daysSinceUpdate: doc.daysSinceUpdate ?? null,
    nextStep: doc.nextStep ?? null,
    via: 'parent_plan',
  };
}

const cut = (text, width) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > width ? `${one.slice(0, width - 3)}...` : one;
};

/** One line per child: status, age, slug and the start of its next step. */
export function childLine(doc, indent = '  ') {
  const age = doc.daysSinceUpdate == null ? '' : `${doc.daysSinceUpdate}d`;
  const next = doc.nextStep ? `  ${dim(cut(doc.nextStep, 70))}` : '';
  return `${indent}${path.basename(doc.path, '.md')}  [${doc.status ?? 'no status'}]  ${age}${next}`;
}

// --- runlist plans --tree ---------------------------------------------------

export function renderPlanTree(index, config) {
  const live = index.docs.filter(d => isLivePlan(d, config));
  const byPath = new Map(live.map(d => [d.path, d]));
  const kids = childrenByParent(index, config);
  const lines = [];
  const seen = new Set();
  const walk = (doc, depth) => {
    if (seen.has(doc.path)) return;
    seen.add(doc.path);
    const children = kids.get(doc.path) ?? [];
    const count = children.length ? dim(`  ${children.length} ${children.length === 1 ? 'child' : 'children'}`) : '';
    lines.push(`${childLine(doc, '  '.repeat(depth + 1))}${count}`);
    for (const child of children) walk(child, depth + 1);
  };
  // A root is a live plan with children whose own parent is not a live plan.
  const roots = live
    .filter(d => kids.has(d.path) && !byPath.has(parentPathOf(d, config)))
    .sort(byStatusThenAge);
  for (const root of roots) walk(root, 0);
  lines.unshift(bold(`Plans by parent (${roots.length} lead plans, ${seen.size - roots.length} children)`));
  const orphans = live.filter(d => !seen.has(d.path) && !parentPathOf(d, config)).sort(byStatusThenAge);
  const strays = live.filter(d => !seen.has(d.path) && parentPathOf(d, config));
  if (strays.length) {
    lines.push('', bold(`Parent not a live plan (${strays.length})`));
    for (const d of strays.sort(byStatusThenAge)) lines.push(`${childLine(d)}  ${dim(`parent: ${parentPathOf(d, config)}`)}`);
  }
  lines.push('', bold(`No parent (${orphans.length})`));
  for (const d of orphans) lines.push(childLine(d));
  return lines.join('\n') + '\n';
}

// --- runlist parent <plan> <parent> | --clear -------------------------------

export async function runParent(argv, config, { dryRun = false } = {}) {
  const clear = argv.includes('--clear');
  const json = argv.includes('--json');
  const positional = argv.filter(a => !a.startsWith('-'));
  const usage = 'Usage: runlist parent <plan> <parent-plan>  |  runlist parent <plan> --clear';
  if (positional.length !== (clear ? 1 : 2)) die(usage);

  const childFound = resolveDocArg(positional[0], config, { dieOnMiss: true });
  const childAbs = authorizeManagedSource(childFound, config, { kind: 'Parent child source' }).path;
  const childPath = toRepoPath(childAbs, config.repoRoot);
  let parentAbs = null;
  let ref = null;
  if (!clear) {
    parentAbs = resolveDocArg(positional[1], config, { dieOnMiss: true });
    if (parentAbs === childAbs) die(`${childPath} cannot be its own parent.`);
    const parentRaw = readFileSync(parentAbs, 'utf8');
    const parentType = parseSimpleFrontmatter(extractFrontmatter(parentRaw).frontmatter ?? '').type;
    if (parentType && parentType !== 'plan') die(`${toRepoPath(parentAbs, config.repoRoot)} is a ${parentType}, not a plan.`);
    // A parent under its own child would loop the tree.
    const index = loadIndex(config);
    const byPath = new Map(index.docs.map(d => [d.path, d]));
    let cursor = toRepoPath(parentAbs, config.repoRoot);
    for (let hops = 0; cursor && hops < 50; hops++) {
      if (cursor === childPath) die(`${toRepoPath(parentAbs, config.repoRoot)} sits under ${childPath}; that would make a loop.`);
      const doc = byPath.get(cursor);
      cursor = doc ? parentPathOf(doc, config) : null;
    }
    ref = path.relative(path.dirname(childAbs), parentAbs).split(path.sep).join('/');
  }

  const raw = readFileSync(childAbs, 'utf8');
  const { frontmatter: fmRaw } = extractFrontmatter(raw);
  if (fmRaw == null) die(`${childPath} has no frontmatter.`);
  const warnings = [];
  const fm = parseSimpleFrontmatter(fmRaw, warnings);
  if (parentConflict(fm, warnings)) die(`${childPath}: ${PARENT_GUIDANCE}`);
  const before = normalizeStringList(fm.parent_plan)[0] ?? null;
  const after = clear ? null : ref;
  const parentPath = parentAbs ? toRepoPath(parentAbs, config.repoRoot) : null;
  const result = { plan: childPath, parent: parentPath, previous: before, changed: before !== after, dryRun };

  if (result.changed && !dryRun) {
    mutateFileSet({ updates: [{
      path: childAbs,
      expectedContent: raw,
      render: current => {
        const { frontmatter: currentFm } = extractFrontmatter(current);
        let next = upsertFrontmatterField(currentFm, 'parent_plan', after ? `parent_plan: ${after}` : 'parent_plan:');
        next = upsertFrontmatterField(next, 'updated', `updated: ${nowIso()}`);
        return replaceFrontmatter(current, next);
      },
    }] }, { repoRoot: config.repoRoot });
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const prefix = dryRun ? `${dim('[dry-run]')} ` : '';
  if (!result.changed) {
    process.stdout.write(`${childPath} ${clear ? 'has no parent' : `is already under ${parentPath}`}; nothing changed.\n`);
  } else if (clear) {
    process.stdout.write(`${prefix}${childPath} has no parent now (was ${before}).\n`);
  } else {
    process.stdout.write(`${prefix}${childPath} is under ${parentPath}${before ? ` (was ${before})` : ''}.\n`);
  }
}
