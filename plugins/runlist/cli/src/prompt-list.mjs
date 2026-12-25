import { stripVTControlCharacters } from 'node:util';
import { dim, green } from './color.mjs';

const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Piped output has no width; a next move past this is a paragraph, not a line.
const PIPED_COLUMNS = 120;

const width = text => stripVTControlCharacters(text).length;
// Text from a file goes to a terminal, so nothing in it may act on one. Node 22's stripVTControlCharacters
// also removes the words between a code and a later bell, so the codes are matched here.
const TERMINAL_CODES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const printable = text => text.replace(TERMINAL_CODES, '').replace(/\p{Cc}+/gu, ' ').trim();

function fit(text, room) {
  if (text.length <= room) return text;
  const cut = text.slice(0, Math.max(1, room - 1));
  const space = cut.lastIndexOf(' ');
  return `${(space > room / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}

function dayOf(stamp) {
  // A date with no time is that calendar day wherever it is read.
  const day = /^(\d{4})-(\d\d)-(\d\d)$/.exec(stamp ?? '');
  const date = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(stamp ?? NaN);
  return Number.isFinite(date.getTime()) ? new Date(date.getFullYear(), date.getMonth(), date.getDate()) : null;
}

/** Whole calendar days from a stamp to now, or null when it has no usable date. */
export function daysAgo(stamp, now = new Date()) {
  const day = dayOf(stamp);
  return day ? Math.max(0, Math.round((dayOf(now.toISOString()) - day) / DAY)) : null;
}

/** "today", "yesterday", "Dec 23", or "Dec 23, 2025" in another year. */
export function dayWords(stamp, now = new Date()) {
  const ago = daysAgo(stamp, now);
  if (ago === null) return null;
  if (ago < 2) return ago ? 'yesterday' : 'today';
  const day = dayOf(stamp);
  return `${MONTHS[day.getMonth()]} ${day.getDate()}${day.getFullYear() === now.getFullYear() ? '' : `, ${day.getFullYear()}`}`;
}

const GROUPS = [
  ['TODAY', ago => ago === 0],
  ['YESTERDAY', ago => ago === 1],
  ['LAST 7 DAYS', ago => ago !== null && ago <= 7],
  ['OLDER THAN A WEEK', ago => ago !== null],
  ['NO DATE', () => true],
];

// Null under a heading that already says the day.
function datesLine({ created, savedAt, ago }, now) {
  const started = dayWords(created, now);
  const saved = dayWords(savedAt, now);
  if (!saved) return 'no date';
  if (!started || started === saved) return ago < 2 ? null : `saved ${saved}`;
  return `started ${started} · updated ${saved}`;
}

/**
 * The waiting handoffs, newest first and grouped by age. Each entry is
 * `{ name, plan, next, created, savedAt, tags }`; the caller has read them.
 */
export function promptListLines(entries, { now = new Date(), columns } = {}) {
  const room = columns > 0 ? columns : PIPED_COLUMNS;
  const left = entries.map(entry => ({ ...entry, ago: daysAgo(entry.savedAt, now), at: Date.parse(entry.savedAt ?? '') || 0 }))
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  const pad = Math.min(40, Math.max(0, ...left.filter(entry => entry.plan).map(entry => entry.name.length)));
  const lines = [];
  for (const [label, holds] of GROUPS) {
    const group = left.filter(entry => !entry.grouped && holds(entry.ago));
    if (!group.length) continue;
    lines.push('', label);
    for (const entry of group) {
      entry.grouped = true;
      const tags = (entry.tags ?? []).map(tag => `  ${dim(printable(tag))}`).join('');
      const head = `  ${green(entry.name)}`;
      const plan = entry.plan ? printable(entry.plan) : null;
      const beside = plan ? `${head}${' '.repeat(Math.max(0, pad - entry.name.length))}  ${plan}${tags}` : `${head}${tags}`;
      if (plan && columns > 0 && width(beside) > columns) lines.push(`${head}${tags}`, `    ${fit(plan, room - 4)}`);
      else lines.push(beside);
      const next = entry.next ? printable(entry.next) : '';
      if (next) lines.push(`    ${fit(next, room - 4)}`);
      const dates = datesLine(entry, now);
      if (dates) lines.push(dim(`    ${dates}`));
    }
  }
  return lines.slice(1);
}
