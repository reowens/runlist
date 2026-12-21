import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mutateFileSet } from './atomic-mutation.mjs';
import { fileLineCount, sectionMeasurements } from './brief.mjs';
import { matchesAnyGlob } from './code-refs.mjs';
import { extractFrontmatter, parseSimpleFrontmatter } from './frontmatter.mjs';
import { collectDocFiles } from './index.mjs';
import { authorizeRepoGeneratedPath, findLexicalDocsRoot } from './managed-path.mjs';
import { asString, isArchivedPath, toRepoPath } from './util.mjs';
import { applyScanFloor } from './validate.mjs';

const schema = 'runlist.plan-caps/v1';

function excludedFromCaps(repoPath, config) {
  const patterns = config.planCapExcludes;
  if (!patterns?.length) return false;
  if (matchesAnyGlob(repoPath, patterns)) return true;
  const file = path.resolve(config.repoRoot, repoPath);
  const root = findLexicalDocsRoot(file, config);
  return Boolean(root && root !== config.repoRoot && matchesAnyGlob(toRepoPath(file, root), patterns));
}

export function planOverages(doc, raw, config) {
  if (!config.planCaps?.length || doc.type !== 'plan' || isArchivedPath(doc.path, config)) return [];
  if (doc.status === 'archived' || config.lifecycle.isArchive(doc.status, doc.type)
    || config.lifecycle.isTerminal(doc.status, doc.type)) return [];
  if (excludedFromCaps(doc.path, config)) return [];
  const overages = [];
  for (const { unit, limit } of config.planCaps) {
    const count = unit === 'lines' ? fileLineCount(raw) : Buffer.byteLength(raw);
    if (count > limit) overages.push({ unit, limit, count, over: count - limit });
  }
  return overages;
}

export function formatCount(count, unit) {
  if (unit === 'lines') return `${count} ${count === 1 ? 'line' : 'lines'}`;
  if (count < 1024) return `${Number(count.toFixed(3))} B`;
  return `${Number((count / 1024).toFixed(3))} KB`;
}

function readBaseline(config, { baseline, unit }) {
  if (!baseline) return { plans: new Map() };
  const file = path.join(config.repoRoot, baseline);
  authorizeRepoGeneratedPath(file, config, { kind: 'Plan cap baseline' });
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { file, plans: new Map() };
    throw err;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid plan cap baseline ${baseline}: ${err.message}`);
  }
  if (data?.schema !== schema || data.unit !== unit || !data.plans
    || typeof data.plans !== 'object' || Array.isArray(data.plans)) {
    throw new Error(`Invalid plan cap baseline ${baseline}. Expected ${schema} with counts in ${unit}.`);
  }
  const plans = new Map(Object.entries(data.plans));
  for (const [key, count] of plans) {
    if (!key.endsWith('.md') || path.posix.normalize(key) !== key || path.isAbsolute(key)
      || key.startsWith('../') || !Number.isSafeInteger(count) || count < 1) {
      throw new Error(`Invalid plan cap baseline entry in ${baseline}: ${key}`);
    }
  }
  return { file, raw, plans };
}

// An existing baseline with zero entries still enforces the cap. Only the
// first creation can admit overages. Each later write can only tighten it.
function prepareBaseline(cap, baseline, plans, changes, dryRun) {
  const next = new Map();
  for (const plan of plans) {
    if (baseline.raw === undefined) next.set(plan.path, plan.count);
    else if (plan.baseline != null) next.set(plan.path, Math.min(plan.count, plan.baseline));
  }
  const sorted = Object.fromEntries([...next.keys()].sort().map(key => [key, next.get(key)]));
  const content = JSON.stringify({ schema, unit: cap.unit, plans: sorted }, null, 2) + '\n';
  const changed = baseline.raw !== content;
  if (changed) {
    const item = { path: baseline.file, content };
    if (baseline.raw === undefined) changes.creations.push(item);
    else changes.updates.push({ ...item, expectedContent: baseline.raw });
  }
  const removed = [...baseline.plans.keys()].filter(key => !next.has(key));
  return { path: cap.baseline, dryRun, changed, entries: next.size, removed };
}

function scanCaps(config, write, dryRun) {
  const caps = config.planCaps ?? [];
  if (write && !caps.some(cap => cap.baseline)) {
    throw new Error('Set a cap and its limits.planLinesBaseline or limits.planKBBaseline path first.');
  }
  if (!caps.length) return [];
  const baselines = new Map(caps.map(cap => [cap.unit, readBaseline(config, cap)]));
  const reports = new Map(caps.map(({ unit, limit }) => [unit, { unit, limit, plans: [] }]));
  const changes = { updates: [], creations: [], guards: [] };
  const files = collectDocFiles(config, { onError(directory, err) {
    throw new Error(`Incomplete plan scan at ${directory}: ${err.message}`);
  } });
  const { errors } = applyScanFloor({ docs: files, errors: [] }, config);
  if (errors.length) throw new Error(errors[0].message);

  for (const file of files) {
    const name = toRepoPath(file, config.repoRoot);
    const raw = readFileSync(file, 'utf8');
    const { frontmatter } = extractFrontmatter(raw);
    const { type, status } = parseSimpleFrontmatter(frontmatter, []);
    const doc = { path: name, type: asString(type), status: asString(status) };
    const overages = planOverages(doc, raw, config);
    if (write && !dryRun && (overages.length || caps.some(cap => baselines.get(cap.unit).plans.has(name)))) {
      changes.guards.push({ path: file, expectedContent: raw });
    }
    if (!overages.length) continue;
    const sections = sectionMeasurements(raw);
    for (const { unit, count, over } of overages) {
      const baseline = baselines.get(unit).plans.get(name) ?? null;
      sections.sort((a, b) => b[unit] - a[unit] || a.line - b.line);
      reports.get(unit).plans.push({
        path: name, count, over, baseline, violation: baseline == null || count > baseline,
        sections: sections.slice(0, 3),
      });
    }
  }
  if (write) {
    for (const cap of caps) {
      if (!cap.baseline) continue;
      const report = reports.get(cap.unit);
      report.baseline = prepareBaseline(cap, baselines.get(cap.unit), report.plans, changes, dryRun);
    }
    if (!dryRun && (changes.updates.length || changes.creations.length)) {
      mutateFileSet(changes, { repoRoot: config.repoRoot, config });
    }
  }
  return [...reports.values()];
}

function renderCaps(reports, check) {
  if (!reports.length) return 'Plan caps are off. Set limits.planLines or limits.planKB to enable them.\n';
  const out = [];
  for (const { unit, limit, plans, baseline } of reports) {
    const label = unit === 'lines' ? 'line' : 'KB';
    const violations = plans.filter(plan => plan.violation).length;
    const summary = check ? `, ${violations} failing` : '';
    out.push(`Plan ${label} cap: ${formatCount(limit, unit)}, ${plans.length} over cap${summary}`);
    for (const plan of plans) {
      const allowance = plan.baseline == null ? '' : ` (baseline ${formatCount(plan.baseline, unit)})`;
      const excess = unit === 'lines' ? plan.over : formatCount(plan.over, unit);
      const mark = check && plan.violation ? 'FAIL ' : '';
      out.push(`${mark}${plan.path} — ${formatCount(plan.count, unit)}, ${excess} over cap${allowance}`);
      for (const section of plan.sections) {
        out.push(`  ${section.heading} — ${formatCount(section[unit], unit)} (line ${section.line})`);
      }
    }
    if (baseline) {
      const action = baseline.dryRun ? 'Would write' : 'Wrote';
      out.push(`${baseline.changed ? action : 'Already current'} ${baseline.path} (${baseline.entries} entries)`);
      for (const name of baseline.removed) out.push(`  Remove allowance for ${name}`);
    }
  }
  if (reports.some(report => report.plans.length)) {
    out.push("Move dated receipts and history to the plan's assets folder or Git history.",
      'Move deferred work to a deferred child plan.');
  }
  return out.join('\n') + '\n';
}

export function runPlanCaps(argv, config, { dryRun = true } = {}) {
  const check = argv.includes('--check');
  const reports = scanCaps(config, argv.includes('--write-baseline'), dryRun);
  process.stdout.write(argv.includes('--json') ? JSON.stringify({ caps: reports }, null, 2) + '\n' : renderCaps(reports, check));
  if (check && reports.some(report => report.plans.some(plan => plan.violation))) {
    process.exitCode = 1;
  }
}
