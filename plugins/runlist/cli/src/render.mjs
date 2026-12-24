import { readFileSync } from 'node:fs';
import path from 'node:path';
import { capitalize, toSlug, truncate, warn, isArchivedPath } from './util.mjs';
import { extractFrontmatter } from './frontmatter.mjs';
import { summarizeDocBody } from './ai.mjs';
import { bold, red, yellow, green, dim } from './color.mjs';
import { categorizeWarnings } from './check-collapse.mjs';
import { buildCoordinationIndex, isRoadmapHub } from './hub-commands.mjs';
import { resolveStatusMetadata, statusMetadataFor } from './status-metadata.mjs';
import { readPlanStage } from './stages.mjs';
import { archivedBrokenRefCount } from './validate.mjs';
import { scopeFilingCoverage } from './filing.mjs';

// Render `currentState` with an `(auto)` prefix when the value was body-scraped
// rather than read from frontmatter. Lets a reader see at a glance which docs
// have an explicit `current_state:` line versus a string inferred from the body
// — and that overriding it is as simple as adding the field to frontmatter.
export function formatCurrentState(doc) {
  if (!doc.currentState) return null;
  return doc.currentStateOrigin === 'body'
    ? `(auto) ${doc.currentState}`
    : doc.currentState;
}

export function renderCompactList(index, config) {
  const defaultRenderer = (idx) => _renderCompactList(idx, config);
  if (!config._execution?.suppressSideEffects && config.hooks.renderCompactList) {
    try { return config.hooks.renderCompactList(index, defaultRenderer); }
    catch (err) { warn(`Hook 'renderCompactList' threw: ${err.message}`); }
  }
  return defaultRenderer(index);
}

function _renderCompactList(index, config) {
  const lines = ['Index', ''];
  const maxWidth = config.display.lineWidth || process.stdout.columns || 120;
  const hidden = config.lifecycle.archiveStatuses;

  for (const status of config.statusOrder) {
    if (hidden.has(status)) continue;
    const docs = index.docs.filter(d => d.status === status);
    if (!docs.length) continue;

    lines.push(bold(`${capitalize(status)} (${docs.length})`));
    const maxTitle = Math.min(config.display.truncateTitle || 30, Math.max(...docs.map(d => d.title.length)));

    for (const doc of docs) {
      const title = doc.title.length > maxTitle
        ? doc.title.slice(0, maxTitle - 3) + '...'
        : doc.title.padEnd(maxTitle);
      const days = doc.daysSinceUpdate != null ? `${doc.daysSinceUpdate}d` : '';
      const progress = renderProgressBar(doc.checklist);
      const next = doc.nextStep ? `next: ${doc.nextStep}` : '';
      const parts = [`  ${title}  ${days.padStart(4)}`];
      if (progress) parts.push(progress);
      if (next) parts.push(next);
      const line = parts.join('  ');
      lines.push(line.length > maxWidth ? line.slice(0, maxWidth - 3) + '...' : line);
    }
    lines.push('');
  }

  // Render docs with statuses not in statusOrder
  const knownStatuses = new Set(config.statusOrder);
  const otherStatuses = [...new Set(index.docs.filter(d => d.status && !knownStatuses.has(d.status) && !hidden.has(d.status)).map(d => d.status))].sort();
  for (const status of otherStatuses) {
    const docs = index.docs.filter(d => d.status === status);
    if (!docs.length) continue;

    lines.push(bold(`${capitalize(status)} (${docs.length})`));
    const maxTitle = Math.min(config.display.truncateTitle || 30, Math.max(...docs.map(d => d.title.length)));

    for (const doc of docs) {
      const title = doc.title.length > maxTitle
        ? doc.title.slice(0, maxTitle - 3) + '...'
        : doc.title.padEnd(maxTitle);
      const days = doc.daysSinceUpdate != null ? `${doc.daysSinceUpdate}d` : '';
      const progress = renderProgressBar(doc.checklist);
      const next = doc.nextStep ? `next: ${doc.nextStep}` : '';
      const parts = [`  ${title}  ${days.padStart(4)}`];
      if (progress) parts.push(progress);
      if (next) parts.push(next);
      const line = parts.join('  ');
      lines.push(line.length > maxWidth ? line.slice(0, maxWidth - 3) + '...' : line);
    }
    lines.push('');
  }

  // Surface docs without a status (untagged — either no frontmatter at all,
  // or frontmatter present but no `status:` key). Pre-fix these were silently
  // dropped because every section filtered by status, so `runlist list` on a
  // freshly-init'd brownfield repo with N existing .md files showed just
  // "Index" and looked like the tool didn't see them. Now they get their own
  // section with the path so the user can find them and add frontmatter.
  const untagged = index.docs.filter(d => !d.status);
  if (untagged.length > 0) {
    lines.push(bold(`Untagged (${untagged.length})  ${dim('— missing `status:` in frontmatter')}`));
    for (const doc of untagged) {
      lines.push(`  ${doc.path}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderVerboseList(index, config) {
  const lines = ['Index', ''];
  const hidden = config.lifecycle.archiveStatuses;

  for (const status of config.statusOrder) {
    if (hidden.has(status)) continue;
    const docs = index.docs.filter(doc => doc.status === status);
    if (docs.length === 0) continue;

    lines.push(`${capitalize(status)} (${docs.length})`);
    for (const doc of docs) {
      const stateValue = formatCurrentState(doc);
      const stateLabel = stateValue
        ? `${capitalize(status)}: ${stateValue}`
        : capitalize(status);
      const parts = [`- ${doc.title}`, stateLabel, `(${doc.path})`];
      if (doc.nextStep) {
        parts.push(`next: ${doc.nextStep}`);
      }
      lines.push(parts.join(' — '));
    }
    lines.push('');
  }

  // Render docs with statuses not in statusOrder
  const knownStatuses = new Set(config.statusOrder);
  const otherStatuses = [...new Set(index.docs.filter(d => d.status && !knownStatuses.has(d.status) && !hidden.has(d.status)).map(d => d.status))].sort();
  for (const status of otherStatuses) {
    const docs = index.docs.filter(doc => doc.status === status);
    if (docs.length === 0) continue;

    lines.push(`${capitalize(status)} (${docs.length})`);
    for (const doc of docs) {
      const stateValue = formatCurrentState(doc);
      const stateLabel = stateValue
        ? `${capitalize(status)}: ${stateValue}`
        : capitalize(status);
      const parts = [`- ${doc.title}`, stateLabel, `(${doc.path})`];
      if (doc.nextStep) {
        parts.push(`next: ${doc.nextStep}`);
      }
      lines.push(parts.join(' — '));
    }
    lines.push('');
  }

  // Surface untagged docs (no `status:` in frontmatter, or no frontmatter at
  // all) — see _renderCompactList for the why.
  const untagged = index.docs.filter(d => !d.status);
  if (untagged.length > 0) {
    lines.push(`Untagged (${untagged.length}) — missing \`status:\` in frontmatter`);
    for (const doc of untagged) {
      lines.push(`- ${doc.title} — (${doc.path})`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderContext(index, config, opts = {}) {
  const defaultRenderer = (idx) => _renderContext(idx, config, opts);
  if (!config._execution?.suppressSideEffects && config.hooks.renderContext) {
    try { return config.hooks.renderContext(index, defaultRenderer); }
    catch (err) { warn(`Hook 'renderContext' threw: ${err.message}`); }
  }
  return defaultRenderer(index);
}

function _renderContextSection(docs, ctx, opts, config, lines) {
  const byStatus = {};
  for (const doc of docs) {
    const s = doc.status ?? 'unknown';
    if (!byStatus[s]) byStatus[s] = [];
    byStatus[s].push(doc);
  }

  for (const status of (ctx.expanded || [])) {
    const sdocs = byStatus[status];
    if (!sdocs?.length) continue;
    lines.push(bold(`${capitalize(status)} (${sdocs.length}):`));
    const maxSlug = Math.min(24, Math.max(...sdocs.map(d => toSlug(d).length)));
    for (const doc of sdocs) {
      const slug = toSlug(doc).padEnd(maxSlug);
      const age = doc.created ? Math.floor((Date.now() - new Date(doc.created).getTime()) / 86400000) : null;
      const ageTag = age !== null ? dim(` (${age}d)`) : '';
      const next = doc.nextStep
        ? truncate(doc.nextStep, ctx.truncateNextStep || 80)
        : '(no next step)';
      lines.push(`  ${slug}${ageTag}  next: ${next}`);
      if (opts.summarize && !config._execution?.suppressSideEffects) {
        try {
          const absPath = path.resolve(config.repoRoot, doc.path);
          const raw = readFileSync(absPath, 'utf8');
          const { body } = extractFrontmatter(raw);
          const meta = { title: doc.title, status: doc.status, path: doc.path };
          const summary = config.hooks.summarizeDoc
            ? config.hooks.summarizeDoc(body, meta)
            : summarizeDocBody(body, meta, { model: opts.model });
          if (summary) {
            lines.push(`  ${''.padEnd(maxSlug)}  ${dim('ai: ' + truncate(summary, 120))}`);
          }
        } catch (err) { warn(`AI summary failed for ${doc.path}: ${err.message}`); }
      }
    }
    lines.push('');
  }

  for (const status of (ctx.listed || [])) {
    const sdocs = byStatus[status];
    if (!sdocs?.length) continue;
    lines.push(`${capitalize(status)} (${sdocs.length}): ${sdocs.map(toSlug).join(', ')}`);
  }

  const counts = (ctx.counted || [])
    .filter(s => byStatus[s]?.length)
    .map(s => `${capitalize(s)} (${byStatus[s].length})`);
  if (counts.length) {
    lines.push(counts.join('  |  '));
  }
}

function _renderContext(index, config, opts = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [`BRIEFING (${today})`, ''];
  if (opts.summarize && config._execution?.suppressSideEffects) {
    lines.push(dim('[preview] AI summaries skipped; models and custom summarizeDoc hooks are not invoked.'), '');
  }

  // Group docs by type
  const typeOrder = ['plan', 'doc', 'research'];
  const byType = {};
  const untyped = [];
  for (const doc of index.docs) {
    if (doc.type) {
      if (!byType[doc.type]) byType[doc.type] = [];
      byType[doc.type].push(doc);
    } else {
      untyped.push(doc);
    }
  }

  const hasTypedDocs = Object.keys(byType).length > 0;
  const typeLabels = { plan: 'PLANS', doc: 'DOCS', research: 'RESEARCH' };

  if (hasTypedDocs) {
    for (const typeName of typeOrder) {
      const docs = byType[typeName];
      if (!docs?.length) continue;
      const typeCtx = config.typeContextConfig?.get(typeName) ?? config.context;
      lines.push(bold(typeLabels[typeName] ?? typeName.toUpperCase()));
      _renderContextSection(docs, typeCtx, opts, config, lines);
      lines.push('');
    }
    // Any types not in typeOrder
    for (const typeName of Object.keys(byType)) {
      if (typeOrder.includes(typeName)) continue;
      const docs = byType[typeName];
      if (!docs?.length) continue;
      const typeCtx = config.typeContextConfig?.get(typeName) ?? config.context;
      lines.push(bold(typeName.toUpperCase()));
      _renderContextSection(docs, typeCtx, opts, config, lines);
      lines.push('');
    }
  }

  // Render untyped docs (backward compat) or all docs if no types present
  if (untyped.length > 0) {
    if (hasTypedDocs) lines.push(bold('OTHER'));
    _renderContextSection(untyped, config.context, opts, config, lines);
    lines.push('');
  } else if (!hasTypedDocs) {
    // No types at all — fall back to original flat rendering
    _renderContextSection(index.docs, config.context, opts, config, lines);
    lines.push('');
  }

  const stale = index.docs.filter(d => d.isStale && !config.lifecycle.skipStaleFor.has(d.status));
  if (stale.length) {
    const cap = config.context?.staleTailLimit ?? 8;
    const shown = stale.slice(0, cap).map(d => `${toSlug(d)} (${d.daysSinceUpdate}d)`).join(', ');
    const overflow = stale.length - cap;
    const tail = overflow > 0
      ? `${shown}, …and ${overflow} more (run \`runlist stale\` for the full list)`
      : shown;
    lines.push(`Stale: ${tail}`);
  } else {
    lines.push('Stale: none');
  }

  const withErrors = index.docs.filter(d => d.errors.length > 0 && !config.lifecycle.skipsWarnings(d.status, d.type));
  const withWarnings = index.docs.filter(d => d.warnings.length > 0 && !config.lifecycle.skipsWarnings(d.status, d.type));
  if (withErrors.length || withWarnings.length) {
    const parts = [];
    if (withErrors.length) parts.push(`${withErrors.length} with errors`);
    if (withWarnings.length) parts.push(`${withWarnings.length} with warnings`);
    lines.push(`Non-compliant: ${parts.join(', ')} (run \`runlist check\` for details)`);
  }

  const ctx = config.context;
  const recentStatuses = new Set(ctx.recentStatuses || ['active', 'ready', 'planned']);
  const recentDays = ctx.recentDays ?? 3;
  const recentLimit = ctx.recentLimit ?? 10;
  const recent = index.docs
    .filter(d => d.daysSinceUpdate != null && d.daysSinceUpdate <= recentDays && recentStatuses.has(d.status))
    .sort((a, b) => (a.daysSinceUpdate ?? 99) - (b.daysSinceUpdate ?? 99))
    .slice(0, recentLimit);
  if (recent.length) {
    const items = recent.map(d => {
      const label = d.daysSinceUpdate === 0 ? 'today' : `${d.daysSinceUpdate}d ago`;
      return `${toSlug(d)} (${label})`;
    });
    lines.push(`Recently updated: ${items.join(', ')}`);
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderBriefing(index, config) {
  const lines = [];

  const plans = index.docs.filter(d => d.type === 'plan');
  const docs = index.docs.filter(d => d.type === 'doc');
  const research = index.docs.filter(d => d.type === 'research');
  const untyped = index.docs.filter(d => !d.type);

  // Coordination hubs (prose-first runlists) are navigation maps, not units of
  // work — so lift them out of the live-plan status breakdown into their own
  // `runlists` bucket and drop them from the actionable `>` list, mirroring
  // `runlist plans` / `runlist hubs`. (Sprint `runlist:` hubs stay as ordinary
  // plans here; their folding treatment is scoped to `runlist plans`.) On a repo
  // with no coordination hubs this is a no-op and the output is unchanged.
  const coordination = buildCoordinationIndex(index, config);
  const isHub = (p) => coordination.has(p.path);

  if (plans.length) {
    // Headline counts LIVE plans first — "30 plans: 25 archived, …" skims as
    // 30 open work items when zero are. "Live" mirrors the `runlist plans`
    // filter: not in an archive/terminal status and not filed under archived/.
    const closed = new Set([
      ...(config.lifecycle?.archiveStatuses ?? []),
      ...(config.lifecycle?.terminalStatuses ?? []),
    ]);
    const live = plans.filter(p => !closed.has(p.status) && !isArchivedPath(p.path, config));
    const liveHubs = live.filter(isHub);
    // Roadmaps (tier-3) are held out like runlists but pointed at separately.
    const liveRoadmaps = live.filter(p => isRoadmapHub(p));
    const liveRunlists = liveHubs.length - liveRoadmaps.length;
    const liveLeaves = live.length - liveHubs.length;
    const bySt = {};
    for (const p of live) { if (isHub(p)) continue; bySt[p.status] = (bySt[p.status] ?? 0) + 1; }
    // Coordination hubs are navigation maps, not units of work — held OUT of the
    // headline plan count entirely (they get their own `N runlists · runlist
    // runlists` pointer line below). The breakdown is leaf statuses only and sums
    // back to the leaf count, so "N live plans" means N things to actually work on.
    const planStatusOrder = (resolveStatusMetadata(config).byType.plan ?? []).map(item => item.name);
    const orderedStatuses = [
      ...planStatusOrder.filter(status => bySt[status]),
      ...Object.keys(bySt).filter(status => !planStatusOrder.includes(status)).sort(),
    ];
    const counts = orderedStatuses.map(status => `${bySt[status]} ${status}`).join(', ');
    const closedCount = plans.length - live.length;
    const closedPart = closedCount ? ` (${closedCount} archived)` : '';
    lines.push(liveLeaves ? `${liveLeaves} live plans${closedPart}: ${counts}` : `0 live plans${closedPart}`);
    const show = plans.filter(p => statusMetadataFor(config, 'plan', p.status)?.context === 'expanded' && !isHub(p));
    for (const p of show) {
      const next = p.nextStep ? `next: ${p.nextStep}` : '(no next step)';
      lines.push(`  > ${path.basename(p.path, '.md')} (${p.status}) ${next}`);
    }
    if (liveRoadmaps.length) {
      lines.push(`  ${liveRoadmaps.length} roadmap${liveRoadmaps.length === 1 ? '' : 's'} ${dim('· runlist roadmaps')}`);
    }
    if (liveRunlists) {
      lines.push(`  ${liveRunlists} runlist${liveRunlists === 1 ? '' : 's'} ${dim('· runlist hubs')}`);
    }
  }

  const parts = [];
  if (docs.length) {
    const active = docs.filter(d => !config.lifecycle.terminalStatuses.has(d.status)).length;
    const rest = docs.length - active;
    parts.push(`${active} docs active` + (rest ? `, ${rest} other` : ''));
  }
  if (research.length) {
    const active = research.filter(d => d.status === 'active').length;
    parts.push(`${active} research active`);
  }
  if (untyped.length) parts.push(`${untyped.length} untyped`);
  if (parts.length) lines.push(parts.join(' | '));

  const stale = index.docs.filter(d => d.isStale && !statusMetadataFor(config, d.type, d.status)?.skipStale).length;
  // Append a hint when errors are present — otherwise the user sees `Errors: 1`
  // with no clue what or where. `runlist check` is the canonical detail view.
  const errorCount = index.errors.length;
  const errorPart = errorCount > 0
    ? `Errors: ${errorCount} ${dim('(run `runlist check` to see)')}`
    : `Errors: ${errorCount}`;
  lines.push(`Stale: ${stale} | ${errorPart} | Warnings: ${index.warnings.length}`);

  return lines.join('\n') + '\n';
}

export function renderCheck(index, config, opts = {}) {
  const defaultRenderer = (idx) => _renderCheck(idx, config, opts);
  if (!config._execution?.suppressSideEffects && config.hooks.renderCheck) {
    try { return config.hooks.renderCheck(index, defaultRenderer); }
    catch (err) { warn(`Hook 'renderCheck' threw: ${err.message}`); }
  }
  return defaultRenderer(index);
}

export function classifyIssueAction(issue) {
  const message = issue?.message ?? '';
  const file = issue?.path ?? '<file>';

  // Hub status rows carry a `meta.kind`, so classify them by that rather than by
  // re-matching their prose. Drift is mechanically fixable; an unreadable cell
  // is not — nothing can guess which word in it was meant to be the status.
  if (issue?.meta?.kind === 'hub-status-drift') {
    return { action: 'runlist sync-status', fixable: true, label: 'hub status drift' };
  }
  if (issue?.meta?.kind === 'hub-status-unreadable') {
    return { action: `edit ${file}: lead the status cell with the status word, or wrap it in <!--s-->…<!--/s-->`, fixable: false, label: 'hub status rows' };
  }
  if (issue?.meta?.kind === 'plan-size') {
    return { action: `edit ${file}: consolidate it, or split it into child plans or a history record`, fixable: false, label: 'plan size' };
  }
  if (issue?.meta?.kind === 'hub-membership-backref') {
    return { action: 'runlist fix-membership', fixable: true, label: 'membership back-references' };
  }
  if (issue?.meta?.kind === 'hub-membership-orphan') {
    return { action: `edit ${file}: add the child to the hub's meaningful list, or correct the child's parent_plan`, fixable: false, label: 'orphan membership claims' };
  }
  if (issue?.meta?.kind === 'hub-membership-conflict') {
    return { action: `edit ${file}: reconcile its existing parent_plan with ${issue.meta.hub}`, fixable: false, label: 'membership parent conflicts' };
  }

  if (/Missing frontmatter `status`/.test(message)) {
    return { action: `runlist bulk-tag ${file}`, fixable: false, label: 'missing status' };
  }
  if (/Missing frontmatter `updated`/.test(message) || /frontmatter `updated: .*` is behind git history/.test(message)) {
    return { action: 'runlist touch --git', fixable: true, label: 'dates' };
  }
  if ((/`(?:module|surface):` \(singular\) is deprecated/.test(message) && /Run `runlist lint --fix`/.test(message))
    || /camelCase|nextStep|currentState|auditLevel/.test(message)) {
    return { action: 'runlist lint --fix', fixable: true, label: 'frontmatter migrations' };
  }
  if (/Unknown surface/.test(message)) {
    return { action: 'runlist surfaces', fixable: false, label: 'taxonomy' };
  }
  if (/Glossary config points at section|Glossary file configured/.test(message)) {
    return { action: 'edit runlist.config.mjs glossary.path/glossary.section', fixable: false, label: 'glossary config' };
  }
  if (/under `.*\/` but `status: .*` is not an archive status/.test(message)) {
    return { action: message.match(/Run `([^`]+)`/)?.[1] ?? `runlist set archived ${file}`, fixable: true, label: 'archive drift' };
  }
  if (/`status: .*` but file is a direct child/.test(message)) {
    return { action: `runlist archive ${file}`, fixable: true, label: 'archive drift' };
  }
  if (/`current_state` is \d+ chars|`next_step` is \d+ chars/.test(message)) {
    return { action: 'runlist doctor --frontmatter-fix', fixable: true, label: 'long frontmatter' };
  }
  if (/`modules` is required/.test(message)) {
    return { action: `edit ${file} modules: or run runlist lint --fix if scaffolded empty`, fixable: false, label: 'module metadata' };
  }
  if (issue?.meta?.kind === 'body-link-resolution') {
    if (issue.meta.targetKind === 'document' && issue.meta.reason === 'missing') {
      return { action: 'runlist fix-refs --dry-run', fixable: true, label: 'document links' };
    }
    return { action: `edit ${file}: correct the linked file, asset, or directory`, fixable: false, label: 'file links' };
  }
  if (/entry `.*` does not resolve/.test(message)) {
    return { action: 'runlist fix-refs --dry-run', fixable: true, label: 'references' };
  }

  return { action: `edit ${file}`, fixable: false, label: 'manual review' };
}

export function renderManualFixes(index) {
  const issues = [...(index.errors ?? []), ...(index.warnings ?? [])];
  const groups = new Map();
  for (const issue of issues) {
    const item = classifyIssueAction(issue);
    const key = `${item.fixable ? 'fixable' : 'manual'}:${item.action}`;
    if (!groups.has(key)) groups.set(key, { ...item, paths: new Set(), reasons: new Set() });
    groups.get(key).paths.add(issue.path);
    groups.get(key).reasons.add(issue.message);
  }
  if (groups.size === 0) return '';

  const manual = [...groups.values()].filter(g => !g.fixable);
  const fixable = [...groups.values()].filter(g => g.fixable);
  const lines = [];

  if (fixable.length > 0) {
    lines.push('Fixable actions');
    for (const group of fixable) {
      const count = group.paths.size;
      lines.push(`- ${group.action} (${count} ${count === 1 ? 'file' : 'files'}: ${[...group.paths].slice(0, 3).join(', ')}${count > 3 ? ', ...' : ''})`);
    }
    lines.push('');
  }

  if (manual.length > 0) {
    lines.push('Manual fixes remaining');
    for (const group of manual) {
      const count = group.paths.size;
      const reasons = [...group.reasons];
      const reason = reasons.slice(0, 2).join('; ') + (reasons.length > 2 ? '; ...' : '');
      lines.push(`- ${group.action}: ${reason} (${count} ${count === 1 ? 'file' : 'files'}: ${[...group.paths].slice(0, 3).join(', ')}${count > 3 ? ', ...' : ''})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function buildReferenceValidationCoverage(index, config) {
  return { checkedDocs: index.docs.length, terminalDocsSkipped: 0 };
}

function _renderCheck(index, config, opts = {}) {
  const { errorsOnly, noCollapse, verbose } = opts;
  const referenceValidation = buildReferenceValidationCoverage(index, config);
  const lines = ['Check', ''];
  lines.push(`- docs scanned: ${index.docs.length}`);
  const stages = index.docs.filter(doc=>doc.type==='plan').map(doc=>readPlanStage(doc.ships));
  if(stages.length)lines.push(`- plan stages: ${stages.filter(stage=>stage.word).length} set; ${stages.filter(stage=>!stage.word&&!stage.invalid).length} Unset; ${stages.filter(stage=>stage.invalid).length} invalid`);
  const filing = scopeFilingCoverage(index.filingCoverage, index.docs);
  if (filing && !errorsOnly) lines.push(`- plan filing: ${filing.totals.unfiled} unfiled; ${filing.totals.multiplyFiled} multiply filed; ${filing.totals.noCategory} under no category; ${filing.totals.filedThroughParent} through parent${filing.complete ? '' : ' (incomplete scan)'}`);
  lines.push(`- errors: ${index.errors.length}`);
  lines.push(`- warnings: ${index.warnings.length}`);
  lines.push(`- reference validation: ${referenceValidation.checkedDocs} docs checked; ${referenceValidation.terminalDocsSkipped} terminal docs skipped`);
  const archivedBroken = archivedBrokenRefCount(index.docs);
  if (archivedBroken > 0) lines.push(`- ${archivedBroken} broken reference${archivedBroken === 1 ? '' : 's'} in archived documents, not checked`);
  lines.push('');

  if (index.errors.length > 0) {
    lines.push(red('Errors'));
    for (const issue of index.errors) {
      // Repo-level findings (e.g. the scan floor) carry no path.
      lines.push(issue.path ? `- ${issue.path}: ${issue.message}` : `- ${issue.message}`);
    }
    lines.push('');
    const actions = renderManualFixes({ errors: index.errors, warnings: [] }).trimEnd();
    if (actions) {
      lines.push(actions);
    }
  }

  // Warnings: terse by default — print count + pointer. The full per-doc list
  // grew long enough on real projects that it drowned the summary; agents now
  // see warnings as a single line and opt in to detail when they need it.
  // --verbose / --no-collapse expand to the full list (with collapse-by-category
  // still applied unless --no-collapse is set).
  if (!errorsOnly && index.warnings.length > 0) {
    if (verbose || noCollapse) {
      lines.push(yellow('Warnings'));
      if (noCollapse) {
        for (const issue of index.warnings) {
          lines.push(`- ${issue.path}: ${issue.message}`);
        }
      } else {
        const { passthrough, collapsed } = categorizeWarnings(index.warnings);
        for (const issue of passthrough) {
          lines.push(`- ${issue.path}: ${issue.message}`);
        }
        for (const sum of collapsed) {
          lines.push(`- ${sum.count} ${sum.label} — run \`${sum.fix}\` to bulk-fix`);
        }
      }
      lines.push('');
    } else {
      lines.push(dim(`Run \`runlist check --verbose\` for per-doc detail. \`runlist doctor --apply\` auto-fixes supported issues (bare \`runlist doctor\` previews only); remaining issues need the suggested manual command.`));
      lines.push('');
    }
  }

  if (index.errors.length === 0 && index.warnings.length === 0) {
    lines.push(green('No issues found.'));
  } else if (index.errors.length === 0) {
    lines.push(green('Check passed with warnings.'));
  } else {
    lines.push(red('Check failed.'));
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderCoverage(index, config) {
  const coverage = buildCoverage(index, config);
  const lines = ['Coverage', ''];
  lines.push(`- scoped docs: ${coverage.totals.scopedDocs}`);
  lines.push(`- missing surface: ${coverage.totals.missingSurface}`);
  lines.push(`- missing module: ${coverage.totals.missingModule}`);
  lines.push(`- module:platform: ${coverage.totals.modulePlatform}`);
  lines.push(`- module:none: ${coverage.totals.moduleNone}`);
  lines.push(`- audit_level:none: ${coverage.totals.auditLevelNone}`);
  lines.push(`- audited (pass1/pass2/deep): ${coverage.totals.audited}`);
  if (coverage.filing) {
    const filing = coverage.filing;
    lines.push(`- plan filing: ${filing.totals.filedDirect} direct, ${filing.totals.filedThroughParent} through parent, ${filing.totals.unfiled} unfiled, ${filing.totals.multiplyFiled} multiply filed, ${filing.totals.noCategory} under no category${filing.complete ? '' : ' (incomplete scan)'}`);
    lines.push('');
    lines.push('Plan homes');
    for (const plan of filing.plans) {
      const via = plan.filing === 'parent' ? ` through parent ${plan.filedThrough}` : '';
      const homes = plan.rows.map(row => `${row.hub}:${row.line} [${row.categories.join(', ') || 'no category'}]`).join('; ');
      lines.push(`- ${plan.path}: ${plan.filing}${via}${homes ? ` — ${homes}` : ''}`);
    }
  }
  lines.push('');

  for (const [label, list] of [['Missing surface', coverage.missingSurface], ['Missing module', coverage.missingModule], ['module:platform', coverage.modulePlatform], ['module:none', coverage.moduleNone], ['audit_level:none', coverage.auditLevelNone]]) {
    if (list.length) {
      lines.push(label);
      for (const doc of list) lines.push(`- ${doc.path}`);
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function buildCoverage(index, config) {
  const scope = [...new Set(index.docs.map(d => d.status).filter(s => s && !config.lifecycle.terminalStatuses.has(s)))];
  const scoped = index.docs.filter(doc => doc.status && !config.lifecycle.terminalStatuses.has(doc.status));
  const missingSurface = scoped.filter(doc => !doc.surfaces?.length);
  const missingModule = scoped.filter(doc => !doc.modules?.length);
  const modulePlatform = scoped.filter(doc => doc.modules?.includes('platform'));
  const moduleNone = scoped.filter(doc => doc.modules?.includes('none'));
  const auditLevelNone = scoped.filter(doc => doc.auditLevel === 'none');
  const audited = scoped.filter(doc => ['pass1', 'pass2', 'deep'].includes(doc.auditLevel));

  return {
    generatedAt: index.generatedAt, scope,
    filing: scopeFilingCoverage(index.filingCoverage, index.docs),
    totals: { scopedDocs: scoped.length, missingSurface: missingSurface.length, missingModule: missingModule.length, modulePlatform: modulePlatform.length, moduleNone: moduleNone.length, auditLevelNone: auditLevelNone.length, audited: audited.length },
    missingSurface, missingModule, modulePlatform, moduleNone, auditLevelNone, audited,
  };
}

export function renderProgressBar(checklist) {
  if (!checklist?.total) return '';
  const ratio = checklist.completed / checklist.total;
  const filled = Math.round(ratio * 10);
  const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
  return `${bar} ${checklist.completed}/${checklist.total}`;
}

export function formatSnapshot(doc, config) {
  const defaultFormatter = (d) => _formatSnapshot(d, config);
  if (!config._execution?.suppressSideEffects && config.hooks.formatSnapshot) {
    try { return config.hooks.formatSnapshot(doc, defaultFormatter); }
    catch (err) { warn(`Hook 'formatSnapshot' threw: ${err.message}`); }
  }
  return defaultFormatter(doc);
}

function _formatSnapshot(doc, config) {
  // For terminal statuses (archived, reference, deprecated, etc.) a missing
  // `current_state` is fine — these are settled docs, no one's expected to be
  // tracking what they're "currently doing." Pre-fix, the bare-status fallback
  // rendered as `Reference: No current_state set` everywhere, which looked
  // like a noisy hint to add a field that the templates never scaffolded.
  // Now: bare-status line when terminal AND no current_state.
  // Paired with src/index.mjs's body-scrape suppression for terminal docs —
  // both layers drop body-derived state when frontmatter is silent.
  const terminal = config?.lifecycle?.terminalStatuses;
  const isTerminal = doc.status && terminal && terminal.has(doc.status);
  if (isTerminal && !doc.currentState) {
    return capitalize(doc.status);
  }
  const state = formatCurrentState(doc) ?? 'No current_state set';
  if (/^active:|^ready:|^planned:|^scoping:|^blocked:|^archived:/i.test(state)) {
    return state;
  }
  return `${capitalize(doc.status ?? 'unknown')}: ${state}`;
}
