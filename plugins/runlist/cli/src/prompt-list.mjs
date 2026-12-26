import { stripVTControlCharacters } from 'node:util';
import { dim, green } from './color.mjs';

const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const width = text => stripVTControlCharacters(text).length;
// Text from a file goes to a terminal, so nothing in it may act on one. Node 22's stripVTControlCharacters
// also removes the words between a code and a later bell, so the codes are matched here.
const TERMINAL_CODES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const printable = text => text.replace(TERMINAL_CODES, '').replace(/\p{Cc}+/gu, ' ').trim();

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

/**
 * The waiting handoffs, newest first and grouped by age, 1 line each. Each entry
 * is `{ name, plan, savedAt, tags }`; the caller has read them. A terminal too
 * narrow for the plan drops it: a name is what `use` takes, so it is never cut.
 */
export function promptListLines(entries, { now = new Date(), columns } = {}) {
  const left = entries.map(entry => ({ ...entry, ago: daysAgo(entry.savedAt, now), at: Date.parse(entry.savedAt ?? '') || 0 }))
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  const lines = [];
  for (const [label, holds] of GROUPS) {
    const group = left.filter(entry => !entry.grouped && holds(entry.ago));
    if (!group.length) continue;
    lines.push('', label);
    const rows = group.map(entry => ({
      name: entry.name,
      // The other headings already say the day, or that there is none.
      day: entry.ago >= 2 ? dayWords(entry.savedAt, now) : '',
      tags: (entry.tags ?? []).map(printable).join('  '),
      plan: entry.plan ? printable(entry.plan) : '',
    }));
    const pad = Math.max(...rows.map(row => row.name.length));
    const dayPad = Math.max(...rows.map(row => row.day.length));
    for (const { name, day, tags, plan } of rows) {
      const line = (parts, aligned = true) => {
        const rest = [day && dim(aligned ? day.padEnd(dayPad) : day), ...parts].filter(Boolean);
        return `  ${green(name)}${rest.length && aligned ? ' '.repeat(pad - name.length) : ''}${rest.map(part => `  ${part}`).join('')}`;
      };
      const forms = [line([plan, tags && dim(tags)]), line([tags && dim(tags)]), line([tags && dim(tags)], false)];
      lines.push((columns > 0 ? forms.find(form => width(form) <= columns) : forms[0]) ?? forms.at(-1));
    }
    for (const entry of group) entry.grouped = true;
  }
  return lines.slice(1);
}
