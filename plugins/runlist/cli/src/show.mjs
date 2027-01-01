import { gateDeclarations } from './gate-source.mjs';
import { createGateReader, gateSummary, gateLines } from './gates.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, normalizeEol, parseSimpleFrontmatter } from './frontmatter.mjs';
import { buildBrief, collapseFrontmatter, cut, LIMITS, readFrom, readSection, SURVEY_LIMITS } from './brief.mjs';
import { parseDocFile, resolveDocArg } from './index.mjs';
import { formatCount, planOverages } from './plan-caps.mjs';
import { childLine, childrenByParent, loadIndex } from './children.mjs';
import { resolveBodyLinkTarget } from './body-link.mjs';
import { stripTally } from './section.mjs';
import { holds, openQuestionRows, questionSettings } from './questions.mjs';
import { bareBrief, sectionBrief } from './agent-brief.mjs';
import { die, normalizeStringList, resolveRefPath, shellQuote, toRepoPath } from './util.mjs';

// `runlist show <file...>` — one document's card as data: its title, status,
// next step, blockers and checklist, the plans and docs its frontmatter names,
// and the documents its body links to, followed by its brief (outline and open
// boxes with line numbers; src/brief.mjs). `--section` reads one section in
// place of the whole file; with `--agent-brief` it quotes that section in a
// brief for a sub-agent (src/agent-brief.mjs). Read-only; nothing is claimed.

// Frontmatter lists that name other documents. The configured reference fields
// are read too; `related_docs` is read whether or not a repo configures it.
const RELATED = ['related_plans', 'related_docs', 'supports_plans', 'parent_plan', 'runlist'];

function relatedFields(config) {
  const configured = [...(config.referenceFields?.bidirectional ?? []), ...(config.referenceFields?.unidirectional ?? [])];
  return [...new Set([...RELATED, ...configured])].filter(f=>f!==(config.dependencyField ?? 'depends_on'));
}

function brief(abs, config) {
  try {
    const d = parseDocFile(abs, config, { fast: true });
    return { title: d.title, status: d.status, type: d.type };
  } catch {
    return { title: null, status: null, type: null };
  }
}

/**
 * The card for one document, by absolute path. `readIndex` gives the index a
 * gated plan needs, so a caller that has one or wants it again builds it once.
 */
export function showDoc(abs, config, readIndex = () => loadIndex(config)) {
  const raw = readFileSync(abs, 'utf8');
  const doc = parseDocFile(abs, config, { fast: true, source: raw });
  const overages = planOverages(doc, raw, config);
  const fm = parseSimpleFrontmatter(extractFrontmatter(raw).frontmatter ?? '', []);
  const dir = path.dirname(abs);
  const seen = new Set([doc.path]);

  const parentIssue = doc.errors.find(e => e.meta?.kind === 'multiple-parents');
  const related = [];
  for (const field of relatedFields(config)) {
    if (field === 'parent_plan' && parentIssue) continue;
    for (const entry of normalizeStringList(fm[field])) {
      const ref = String(entry).replace(/^>\s*/, '').replace(/#.*$/, '').trim();
      if (!ref) continue;
      const target = resolveRefPath(ref, dir, config.repoRoot);
      const rel = target ? toRepoPath(target, config.repoRoot) : null;
      if (rel && seen.has(`${field}:${rel}`)) continue;
      if (rel) seen.add(`${field}:${rel}`);
      related.push({ field, ref, path: rel, exists: Boolean(target), ...(target ? brief(target, config) : { title: null, status: null, type: null }) });
    }
  }

  const named = new Set(related.map(r => r.path).filter(Boolean));
  const links = [];
  for (const link of doc.bodyLinks ?? []) {
    if (link.targetKind !== 'document') continue;
    const target = resolveBodyLinkTarget(link.href, dir, config.repoRoot);
    if (!target.ok) continue;
    const rel = toRepoPath(target.path, config.repoRoot);
    if (seen.has(rel) || named.has(rel)) continue;
    seen.add(rel);
    links.push({ path: rel, ...brief(target.path, config) });
  }

  return {
    path: doc.path,
    ...(overages.length && { overages }),
    ...(parentIssue && { parentIssue: parentIssue.message }),
    type: doc.type,
    title: doc.title,
    status: doc.status,
    summary: doc.summary,
    currentState: doc.currentState === 'No current_state set' ? null : doc.currentState,
    nextStep: doc.nextStep,
    blockers: doc.blockers,
    gates: gateSummary(createGateReader(gateDeclarations(raw, config).entries.length ? readIndex().docs : [doc], config)(doc.path)),
    checklist: doc.checklist,
    questions: openQuestionRows(doc.path, raw, questionSettings(config.raw?.questions))
      .map(({ id, number, title, line, nextStep, boxes, held }) => ({ id, number, title, line, nextStep, boxes, held })),
    updated: doc.updated,
    related,
    links,
  };
}

// A long next step is cut in the brief, as the pickup card cuts it.
const NEXT_STEP_WIDTH = 300;

// Fields the text card prints. Everything else non-empty is named on one line
// so a reader knows it is there without printing the frontmatter.
const CARD_FIELDS = new Set(['title', 'status', 'next_step', 'blockers']);

function otherFields(abs, config) {
  const raw = readFileSync(abs, 'utf8');
  const fm = parseSimpleFrontmatter(extractFrontmatter(raw).frontmatter ?? '', []);
  const shown = new Set([...CARD_FIELDS, ...relatedFields(config)]);
  return Object.keys(fm).filter(k => !shown.has(k) && normalizeStringList(fm[k]).some(v => String(v).trim()));
}

function parseShowArgs(args) {
  const opts = { json: false, card: false, all: false, frontmatter: false, agentBrief: false, section: null, from: null, targets: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') opts.json = true;
    else if (a === '--card') opts.card = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--frontmatter') opts.frontmatter = true;
    else if (a === '--agent-brief') opts.agentBrief = true;
    else if (a === '--section' || a === '-s') opts.section = args[++i] ?? die('--section needs a heading');
    else if (a === '--from') opts.from = args[++i];
    else if (a.startsWith('-')) die(`Unknown option for show: ${a}`);
    else opts.targets.push(a);
  }
  if (opts.from != null) {
    const n = Number(opts.from);
    if (!Number.isInteger(n) || n < 1) die(`--from takes a line number, got: ${opts.from}`);
    opts.from = n;
  }
  return opts;
}

const pad = (n, width) => String(n).padStart(width);

function runFrom(target, opts, config) {
  const abs = resolveDocArg(target, config);
  const rel = toRepoPath(abs, config.repoRoot);
  const r = readFrom(readFileSync(abs, 'utf8'), opts.from);
  const again = from => `runlist show ${shellQuote(rel)} --from ${from}`;
  if (opts.json) {
    const out = r.past ? { path: rel, error: 'past the end', from: r.from, total: r.total } : { path: rel, ...r, ...(r.next ? { continue: again(r.next) } : {}) };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    if (r.past) process.exitCode = 1;
    return;
  }
  if (r.past) {
    process.stderr.write(`${rel} has ${r.total} lines; --from ${r.from} is past its end.\n`);
    process.exitCode = 1;
    return;
  }
  const width = String(r.to).length;
  const out = [`${rel} lines ${r.from} to ${r.to} of ${r.total}:`];
  for (const row of r.rows) out.push(`${pad(row.line, width)}\t${row.text}`);
  if (r.next) out.push(`(cut at line ${r.to}; the file runs to ${r.total}. Next: ${again(r.next)})`);
  process.stdout.write(out.join('\n') + '\n');
}

// A heading that matches none or more than one, reported as a section read
// reports it. True when it was.
function sectionMiss(r, rel, opts) {
  if (r.found) return false;
  if (opts.json) {
    const brief = ({ line, level, heading }) => ({ line, level, heading });
    const out = r.ambiguous
      ? { path: rel, error: 'more than one heading matches', query: r.query, candidates: r.candidates.map(brief) }
      : { path: rel, error: 'no heading matches', query: r.query, headings: r.headings.map(brief) };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exitCode = 1;
    return true;
  }
  if (r.ambiguous) {
    const list = r.candidates.slice(0, 20).map(h => `  ${h.line}  ${cut(`${'#'.repeat(h.level)} ${h.heading}`)}`);
    if (r.candidates.length > 20) list.push(`  (+${r.candidates.length - 20} more)`);
    process.stderr.write([`"${opts.section}" matches ${r.candidates.length} headings in ${rel}; name one:`, ...list,
      `Then: runlist show ${shellQuote(rel)} --section ${shellQuote(sectionQuery(r.candidates[0].heading))}`].join('\n') + '\n');
    process.exitCode = 1;
    return true;
  }
  const list = r.headings.slice(0, 20).map(h => `  ${h.line}  ${cut(`${'#'.repeat(h.level)} ${h.heading}`)}`);
  if (r.headings.length > 20) list.push(`  (+${r.headings.length - 20} more)`);
  process.stderr.write([`No heading in ${rel} matches "${opts.section}". Headings:`, ...list].join('\n') + '\n');
  process.exitCode = 1;
  return true;
}

function runSection(target, opts, config) {
  const abs = resolveDocArg(target, config);
  const rel = toRepoPath(abs, config.repoRoot);
  const r = readSection(readFileSync(abs, 'utf8'), opts.section, { from: opts.from });
  const again = from => `runlist show ${shellQuote(rel)} --section ${shellQuote(opts.section)} --from ${from}`;
  if (sectionMiss(r, rel, opts)) return;
  if (opts.json) {
    const { headings, ...rest } = r;
    process.stdout.write(`${JSON.stringify({ path: rel, ...rest, ...(r.next ? { continue: again(r.next) } : {}) }, null, 2)}\n`);
    if (r.past) process.exitCode = 1;
    return;
  }
  const h = r.heading;
  if (r.past) {
    process.stderr.write(`${rel}: "${h.heading}" runs ${h.line} to ${h.end}; --from ${r.from} is past its end.\n`);
    process.exitCode = 1;
    return;
  }
  const width = String(r.to).length;
  const span = r.from === h.line && !r.next ? `${h.line} to ${h.end}` : `${r.from} to ${r.to} of ${h.line} to ${h.end}`;
  const out = [`${rel} lines ${span} (${'#'.repeat(h.level)} ${h.heading}):`];
  for (const row of r.rows) out.push(`${pad(row.line, width)}\t${row.text}`);
  if (r.next) out.push(`(cut at line ${r.to}; the section runs to ${h.end}. Next: ${again(r.next)})`);
  if (r.others.length) out.push(`Also matching: ${r.others.map(o => `${o.line} ${cut(o.heading, 60)}`).join('; ')}`);
  process.stdout.write(out.join('\n') + '\n');
}

// `[3/7]` for a phase with boxes, and the contradiction between its marker and
// its boxes when there is one.
// A heading that already ends in the same tally does not get a second one.
function phaseNote(phase, heading = '') {
  if (!phase) return '';
  const own = heading.match(/\[(\d+)\/(\d+)\]\s*$/);
  const sameTally = own && Number(own[1]) === phase.done && Number(own[2]) === phase.total;
  let note = phase.total && !sameTally ? `  [${phase.done}/${phase.total}]` : '';
  if (phase.conflict) {
    note += phase.conflict.declared === 'shipped'
      ? `  (marked shipped; ${phase.total - phase.done} open)`
      : '  (marked todo; every box checked)';
  }
  return note;
}

// The open questions, each with the boxes it holds, as `runlist questions` reads them.
function questionLines(questions, cap) {
  const width = Math.max(...questions.map(q => String(q.line).length));
  const out = [`Open questions: ${questions.length} (line, ID, title)`];
  for (const q of questions.slice(0, cap)) {
    const note = holds(q);
    out.push(`  ${pad(q.line, width)}  ${q.id}  ${cut(q.title, 100)}${note.length ? `  (${note.join('; ')})` : ''}`);
  }
  if (questions.length > cap) out.push(`  (+${questions.length - cap} more: add --all)`);
  return out;
}

// A heading as a --section query: trailing markers and box tallies dropped,
// which the matcher ignores anyway, so the suggested command reads cleanly.
const sectionQuery = heading => stripTally(heading).replace(/[^\w\s]+$/u, '').trim() || heading;

function renderBrief(card, brief) {
  const out = [];
  const width = String(brief.lines).length;
  const kb = Math.max(1, Math.round(brief.bytes / 1024));
  const boxTotal = brief.boxes.open + brief.boxes.done;
  if (boxTotal) out.push('', `Open boxes: ${brief.boxes.open} of ${boxTotal}, listed after the outline`);
  out.push(...(boxTotal ? [] : ['']), `Outline: ${brief.lines.toLocaleString('en-US')} lines, ${kb} KB (line, heading)`);
  if (!brief.outline.length) out.push('  (no headings)');
  for (const h of brief.outline) {
    const gutter = h.phase?.active ? '→ ' : '  ';
    out.push(`${gutter}${pad(h.line, width)}  ${cut(`${'#'.repeat(h.level)} ${h.heading}`)}${phaseNote(h.phase, h.heading)}`);
  }
  if (brief.outlineOmitted) out.push(`  (+${brief.outlineOmitted} deeper headings not shown; a --section read shows them)`);
  const total = brief.boxes.open + brief.boxes.done;
  if (total) {
    out.push(`Open boxes: ${brief.boxes.open} of ${total} (line, text)`);
    // Grouped under the phase each box sits in, so the list reads as what is
    // left, phase by phase.
    let group;
    for (const b of brief.open) {
      if (b.phase !== group && (b.phase || group)) out.push(`  ${b.phase ? cut(b.phase) : '(not in a phase)'}`);
      group = b.phase;
      const tag = b.state === 'started' || b.state === 'blocked' ? `${b.state}: ` : '';
      out.push(`${group ? '    ' : '  '}${pad(b.line, width)}  ${cut(tag + b.text)}`);
    }
    if (brief.openOmitted) out.push(`  (+${brief.openOmitted} more: add --all)`);
  }
  if (brief.frontmatter) {
    out.push(`Frontmatter (lines 1 to ${brief.frontmatterLines}):`, ...brief.frontmatter.map(l => `  ${l}`));
  } else if (card.otherFields?.length) {
    out.push(`Other fields: ${card.otherFields.join(', ')} (--frontmatter prints them)`);
  }
  return out;
}

const AGENT_BRIEF_FORM = 'runlist show <file> --section "<heading>" --agent-brief';

function runAgentBrief(opts, config) {
  for (const flag of ['card', 'all', 'frontmatter']) {
    if (opts[flag]) die(`--agent-brief does not take --${flag}. Use ${AGENT_BRIEF_FORM}, or runlist show --agent-brief for the bare outline.`);
  }
  if (opts.from != null) die(`--agent-brief does not take --from: it quotes a section from its heading. Use ${AGENT_BRIEF_FORM}.`);
  if (opts.targets.length > 1) die(`--agent-brief quotes one file; name one: ${AGENT_BRIEF_FORM}.`);
  if (opts.targets.length && opts.section == null) die(`--agent-brief --json with a file quotes one section of it: ${AGENT_BRIEF_FORM}. For the bare outline: runlist show --agent-brief.`);
  if (!opts.targets.length && opts.section != null) die(`--section needs the file it is in: ${AGENT_BRIEF_FORM}.`);
  let out;
  if (!opts.targets.length) out = bareBrief(config);
  else {
    const abs = resolveDocArg(opts.targets[0], config);
    const rel = toRepoPath(abs, config.repoRoot);
    const r = readSection(readFileSync(abs, 'utf8'), opts.section);
    if (sectionMiss(r, rel, opts)) return;
    out = sectionBrief(config, rel, opts.section, r);
  }
  process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : out.brief);
}

export function runShow(args, config) {
  const opts = parseShowArgs(args);
  // A brief needs a section. A file named without one gets its outline, which is
  // where the section is chosen, with the command that then writes the brief.
  const chooseSection = opts.agentBrief && opts.targets.length === 1 && opts.section == null && opts.from == null
    && !opts.json && !opts.card && !opts.all && !opts.frontmatter;
  if (opts.agentBrief && !chooseSection) { runAgentBrief(opts, config); return; }
  if (!opts.targets.length) die('Usage: runlist show <file...> [--section "<heading>"] [--from <line>] [--all] [--card] [--frontmatter] [--json]\n       runlist show [<file> --section "<heading>"] --agent-brief [--json]');
  if (opts.section != null) {
    if (opts.targets.length > 1) die('--section reads one file; name one');
    runSection(opts.targets[0], opts, config);
    return;
  }
  if (opts.from != null) {
    if (opts.targets.length > 1) die('--from reads one file; name one');
    runFrom(opts.targets[0], opts, config);
    return;
  }
  const limits = opts.targets.length > 1 ? SURVEY_LIMITS : LIMITS;
  const cards = [];
  let built = null;
  const readIndex = () => (built ??= loadIndex(config));
  for (const t of opts.targets) {
    const abs = resolveDocArg(t, config, { dieOnMiss: !opts.json });
    if (!abs) { cards.push({ path: t, error: 'not found' }); continue; }
    const card = showDoc(abs, config, readIndex);
    if (card.type === 'plan' && opts.targets.length === 1) {
      const index = readIndex();
      card.children = (childrenByParent(index, config).get(card.path) ?? [])
        .map(d => ({ path: d.path, title: d.title ?? null, status: d.status ?? null, daysSinceUpdate: d.daysSinceUpdate ?? null, nextStep: d.nextStep ?? null }));
    }
    if (!opts.card) {
      const raw = readFileSync(abs, 'utf8');
      card.brief = buildBrief(raw, { all: opts.all, limits });
      if (opts.frontmatter) card.brief.frontmatter = collapseFrontmatter(extractFrontmatter(normalizeEol(raw)).frontmatter, limits);
      card.otherFields = otherFields(abs, config);
    }
    cards.push(card);
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(cards, null, 2)}\n`);
    return;
  }
  // One card's pointer to its next section sits under the card's own lines,
  // above the outline, so a reader that keeps only the top still gets it.
  const single = cards.length === 1 && !opts.card;
  const pointer = card => {
    const active = card.brief?.activePhase;
    const file = shellQuote(card.path);
    if (chooseSection) return `A brief quotes one section, so name one: runlist show ${file} --section ${active ? shellQuote(sectionQuery(active.heading)) : '"<heading>"'} --agent-brief`;
    return active
      ? `Next: runlist show ${file} --section ${shellQuote(sectionQuery(active.heading))}`
      : `One section: runlist show ${file} --section "<heading>"`;
  };
  cards.forEach((c, n) => {
    if (n) process.stdout.write('\n');
    const out = [`${c.title}  (${c.status ?? 'no status'})`, c.path];
    for (const { unit, count, over } of c.overages ?? []) {
      const excess = unit === 'lines' ? `line cap by ${over}` : `KB cap by ${formatCount(over, unit)}`;
      out.push(`${formatCount(count, unit)}, over the ${excess}`);
    }
    if (c.parentIssue) out.push(c.parentIssue);
    if (c.nextStep) out.push(`Next: ${c.brief ? cut(c.nextStep, NEXT_STEP_WIDTH) : c.nextStep}`);
    for (const b of c.blockers) out.push(`Blocker: ${b}`);
    if (single && c.brief) out.push(pointer(c));
    // The brief's open-box line carries the same count, read outside code fences.
    if (c.checklist?.total && !c.brief) out.push(`Checklist: ${c.checklist.completed} of ${c.checklist.total} done`);
    // With the brief, each related field and the body links show their first
    // few entries and a count: a hub's dozens of related plans outweighed the
    // brief itself. --card and --json list every one.
    const cap = c.brief ? limits.listItems : Infinity;
    const perField = new Map();
    for (const r of c.related) {
      const n = (perField.get(r.field) ?? 0) + 1;
      perField.set(r.field, n);
      if (n <= cap) out.push(`${r.field}: ${r.path ?? `${r.ref} (missing)`}${r.status ? `  (${r.status})` : ''}`);
    }
    for (const [field, n] of perField) if (n > cap) out.push(`${field}: +${n - cap} more (--card lists all)`);
    if (c.children?.length) {
      out.push(`Children (${c.children.length}):`);
      for (const child of c.children.slice(0, cap)) out.push(childLine(child));
      if (c.children.length > cap) out.push(`  +${c.children.length - cap} more  ·  runlist children ${shellQuote(c.path)}`);
    }
    if (c.links.length) {
      const shown = c.links.slice(0, cap).map(l => l.path).join(', ');
      out.push(`Linked from the body: ${shown}${c.links.length > cap ? ` (+${c.links.length - cap} more)` : ''}`);
    }
    if (c.questions?.length) out.push(...questionLines(c.questions, c.brief && !opts.all ? limits.listItems : Infinity));
    if (c.brief) out.push(...renderBrief(c, c.brief));
    if (c.brief || c.gates.review !== 'unreviewed') out.push(...gateLines(c.gates));
    if (c.gates.omitted) out.push(`  +${c.gates.omitted} gates omitted; runlist deps ${c.path} --json`);
    process.stdout.write(out.join('\n') + '\n');
  });
  if (!opts.card && !(single && cards[0].brief)) {
    process.stdout.write('\nOne section: runlist show <file> --section "<heading>"\n');
  }
}
