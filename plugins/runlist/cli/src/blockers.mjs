import path from 'node:path';
import { readFileSync } from 'node:fs';
import { extractFrontmatter, normalizeEol } from './frontmatter.mjs';
import { walkChecklist } from './section.mjs';
import { BLOCKED_RE } from './validate.mjs';
import { buildIndex } from './index.mjs';
import { isArchivedPath } from './util.mjs';
import { dim, bold } from './color.mjs';

export function isLiveDoc(doc, config) {
  return !isArchivedPath(doc.path, config)
    && !config.lifecycle.terminalStatuses.has(doc.status) && !config.lifecycle.archiveStatuses.has(doc.status);
}

// The boxes of a document's text, with the line each is on in the file.
export function boxesIn(raw) {
  const { body, bodyLineOffset } = extractFrontmatter(raw);
  return walkChecklist(body).map(box => ({ ...box, line: box.line + bodyLineOffset }));
}

// Every box in the live documents among `docs`, as { doc, box }. `mayHold`
// reads the raw text and skips a document before it is parsed.
export function* liveBoxes(docs, config, mayHold = () => true) {
  for (const doc of docs) {
    if (!isLiveDoc(doc, config)) continue;
    let raw;
    try { raw = normalizeEol(readFileSync(path.join(config.repoRoot, doc.path), 'utf8')); } catch { continue; }
    if (!mayHold(raw)) continue;
    for (const box of boxesIn(raw)) yield { doc, box };
  }
}

export const cutBoxText = text => (text.length > 100 ? `${text.slice(0, 99)}…` : text);

// Every `[!]` box in a live document, grouped by what blocks it, the blocker
// with the most boxes first: the one to clear to free the most work.
export function collectBlockers(config) {
  const groups = new Map();
  for (const { doc, box } of liveBoxes(buildIndex(config, { fast: true }).docs, config, raw => raw.includes('[!]'))) {
    if (box.mark !== '!') continue;
    const m = box.text.match(BLOCKED_RE);
    const key = m ? `${m[1]}: ${m[2].trim()}` : '(no blocker named)';
    if (!groups.has(key)) groups.set(key, { blocker: key, kind: m?.[1] ?? null, boxes: [] });
    groups.get(key).boxes.push({ path: doc.path, line: box.line, text: box.text });
  }
  return [...groups.values()].sort((a, b) => b.boxes.length - a.boxes.length || a.blocker.localeCompare(b.blocker));
}

export function runBlockers(args, config) {
  const blockers = collectBlockers(config);
  const count = blockers.reduce((n, g) => n + g.boxes.length, 0);
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ count, blockers }, null, 2)}\n`);
    return;
  }
  if (!count) {
    process.stdout.write('No blocked boxes: no live document has a [!] box.\n');
    return;
  }
  const out = [bold(`Blockers (${blockers.length}, holding ${count} box${count === 1 ? '' : 'es'})`)];
  for (const g of blockers) {
    out.push(`  ${g.blocker}  ${dim(`${g.boxes.length} box${g.boxes.length === 1 ? '' : 'es'}`)}`);
    for (const b of g.boxes) out.push(`    ${b.path}:${b.line}  ${cutBoxText(b.text)}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
}
