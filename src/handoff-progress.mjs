// What a waiting handoff's plan says about the work it names: which boxes were
// ticked since it was saved, and whether any is left. "Finished" is only ever
// read from the plan (it is archived, or no box is open where the handoff
// points), never from the handoff's own words, and it is a flag for the reader:
// nothing is archived or refused because of it.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cutBoxText } from './blockers.mjs';
import { boxReader } from './boxes.mjs';
import { extractFrontmatter, normalizeEol } from './frontmatter.mjs';
import { spawnGit } from './git-process.mjs';
import { rankSections, walkChecklist, walkSections } from './section.mjs';
import { isArchivedPath } from './util.mjs';

const SHOWN_TICKS = 10;
// A list asks this for several handoffs, so a slow Git means "not known".
const GIT_TIMEOUT_MS = 2000;
// A session ticks its boxes, saves the handoff, then commits the plan. In one
// large project over half of the plans were committed within 5 minutes of the
// save, so a commit that soon is the saving session's own.
const OWN_COMMIT_MS = 5 * 60_000;

const bodyOf = raw => extractFrontmatter(normalizeEol(raw)).body;

/** The one section `part` names, or null when it names none or several. */
function sectionFor(body, part) {
  const sections = walkSections(body);
  // `§ Step 2 (2.3, part 1)` adds a note to the heading.
  for (const name of new Set([part, part.replace(/\s*\([^()]*\)\s*$/, '')])) {
    // The last tier only holds the words somewhere in a heading.
    const best = rankSections(sections, name).slice(0, 3).find(tier => tier.length);
    if (best) return best.length === 1 ? best[0] : null;
  }
  return null;
}

/** The boxes in the named part of a plan, or in all of it. Null when the part
 * is not found, so nothing is said about it. */
function boxesWhere(body, part) {
  const boxes = walkChecklist(body);
  if (!part) return { boxes, where: null };
  const section = sectionFor(body, part);
  return section && { boxes: boxes.filter(box => box.line >= section.lineStart && box.line <= section.lineEnd), where: part };
}

/** Where archive put a plan that is gone from `plan`: a handoff's own link is
 * not always repointed. The archive folder sits beside it or higher up. */
function archivedCopy(plan, config) {
  const folders = path.posix.dirname(plan).split('/');
  for (let depth = folders.length; depth > 0; depth--) {
    const candidate = path.posix.join(...folders.slice(0, depth), config.archiveDir, path.posix.basename(plan));
    if (existsSync(path.resolve(config.repoRoot, candidate))) return candidate;
  }
  return null;
}

/** The plan as the session that saved the handoff left it, null when Git holds
 * no version that old, or undefined when Git did not answer. */
function bodyAt(plan, since, repoRoot, runGit) {
  const ask = args => {
    const result = runGit(args, { cwd: repoRoot, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return result.error || result.status !== 0 ? null : result.stdout;
  };
  const found = ask(['log', '-1', '--format=%H', `--before=${since}`, '--', plan]);
  if (found === null) return undefined;
  if (!found.trim()) return null;
  const raw = ask(['show', `${found.trim()}:./${plan}`]);
  return raw === null ? undefined : bodyOf(raw);
}

/**
 * `{ finished, ticked }` for a handoff about `plan` (a repo path) saved at
 * `since`: why it looks finished, or null, and the boxes ticked since, or null
 * when Git cannot say. `finishedOnly` skips Git unless the plan already looks
 * finished, which is what a list needs.
 */
export function handoffProgress({ plan, part = null, since }, config, { finishedOnly = false, runGit = spawnGit } = {}) {
  const none = { finished: null, ticked: null };
  if (!plan) return none;
  if (isArchivedPath(plan, config)) return { finished: `its plan is archived (${plan})`, ticked: null };
  const file = path.resolve(config.repoRoot, plan);
  if (!existsSync(file)) {
    const archived = archivedCopy(plan, config);
    return archived ? { finished: `its plan is archived (${archived})`, ticked: null } : none;
  }
  const body = bodyOf(readFileSync(file, 'utf8'));
  const now = boxesWhere(body, part);
  const nothingLeft = Boolean(now?.boxes.length) && !now.boxes.some(box => box.open);
  if (finishedOnly && !nothingLeft) return none;

  const time = since ? new Date(since) : null;
  const then = time && !Number.isNaN(time.getTime()) ? bodyAt(plan, new Date(time.getTime() + OWN_COMMIT_MS).toISOString(), config.repoRoot, runGit) : null;
  if (then === undefined) return none;
  // Saved with nothing open there: what it asks for was never a box.
  const before = then === null ? null : boxesWhere(then, part);
  const hadNoneLeft = before && !before.boxes.some(box => box.open);
  const finished = nothingLeft && !hadNoneLeft ? `no open box is left in ${now.where ? `§ ${now.where} of ` : ''}${plan}` : null;
  if (then === null || finishedOnly) return { finished, ticked: null };

  const { read } = boxReader(null);
  const done = new Set(walkChecklist(then).filter(box => box.state === 'done').map(box => read(box.text)));
  const ticked = walkChecklist(body).filter(box => box.state === 'done' && !done.has(read(box.text))).map(box => ({ line: box.line, text: box.text }));
  return { finished, ticked };
}

export function formatHandoffProgress({ finished, ticked }) {
  const lines = [];
  if (ticked?.length) {
    lines.push(`  ${ticked.length} box${ticked.length === 1 ? '' : 'es'} ticked in the plan since then:`);
    for (const box of ticked.slice(0, SHOWN_TICKS)) lines.push(`    ${cutBoxText(box.text)}`);
    if (ticked.length > SHOWN_TICKS) lines.push(`    +${ticked.length - SHOWN_TICKS} more`);
  }
  if (finished) lines.push(`→ This handoff looks finished: ${finished}. Check what is left with the user before starting on it.`);
  return lines;
}
