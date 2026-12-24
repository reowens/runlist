// What `runlist update` shows: one line per thing it updates, with the versions
// before and after. The commands behind a line, and what they printed, appear
// only under a line that failed, or as they run with --verbose.
import { bold, dim, green, red, yellow } from './color.mjs';
import { startLiveView } from './update-live.mjs';

const DETAIL_LINES = 6;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

function versionText(row) {
  const { before, after } = row;
  if (row.failures.length) return row.text ?? (after ? `still on ${after}` : before ? `was on ${before}` : 'not updated');
  if (row.text) return row.text;
  if (before && after && before !== after) return `${before} → ${bold(after)}`;
  return after ? `already on ${after}` : 'updated';
}

export function formatUpdateRows(rows) {
  const width = Math.max(...rows.map(row => row.label.length));
  return rows.map(row => {
    const mark = row.failures.length ? red('✗') : row.left ? dim('–') : green('✓');
    const text = versionText(row);
    const lines = [`  ${mark} ${row.label.padEnd(width)}   ${row.left ? dim(text) : text}`];
    for (const failure of row.failures) for (const line of failure.split('\n')) lines.push(`      ${line}`);
    for (const note of row.notes) for (const line of note.replace(/^Warning: /gm, '').split('\n')) lines.push(`      ${yellow(line)}`);
    return lines.join('\n') + '\n';
  }).join('');
}

// The end of what a failed command printed: its reason is nearly always there.
export function outputTail(result) {
  const text = [result.stdout, result.stderr].map(part => String(part ?? '').trim()).filter(Boolean).join('\n');
  return text.replace(ANSI, '').split(/\r?\n|\r/).map(line => line.trimEnd()).filter(Boolean).slice(-DETAIL_LINES).map(line => `  ${line}`).join('\n');
}

// The view while it runs: every line is there from the start. Plain text on
// purpose, because each line is cut to the terminal's width.
export function liveLines(rows, active, doing) {
  const width = Math.max(0, ...rows.map(row => row.label.length));
  return ['Runlist update', '', ...rows.map(row => {
    const label = row.label.padEnd(width);
    if (row === active) return { key: row.key, before: '  ', after: ` ${label}   ${doing}` };
    if (row.failures.length) return `  ✗ ${label}   ${versionText(row).replace(ANSI, '')}`;
    if (row.left) return `  – ${label}   ${row.text}`;
    if (row.done) return `  ✓ ${label}   ${row.after ? versionText(row).replace(ANSI, '') : 'done'}`;
    return `  · ${label}   waiting`;
  }), ...(active ? [] : [{ key: doing, before: '  ', after: ` ${doing}` }])];
}

export function createUpdateReport({ verbose = false, out = process.stdout, view = startLiveView } = {}) {
  const rows = new Map();
  let live = !verbose && out.isTTY ? view({ fd: out.fd, columns: out.columns }) : null;
  const clear = () => {
    const drawn = live?.stop();
    if (drawn) out.write(`\x1b[${drawn}A\x1b[J`);
    live = null;
  };
  return {
    verbose,
    row(key, label) {
      if (!rows.has(key)) rows.set(key, { key, label: label ?? key, before: null, after: null, text: null, left: false, failures: [], notes: [] });
      return rows.get(key);
    },
    has: key => rows.has(key),
    // What is happening now, on a row's line or, before there are any, on its own.
    working(row, doing) { live?.show(liveLines([...rows.values()], row, doing)); },
    failed: () => [...rows.values()].filter(row => row.failures.length).length,
    succeeded: () => [...rows.values()].some(row => !row.failures.length && !row.left),
    changed: () => [...rows.values()].some(row => row.before !== row.after && row.after),
    log(text) { if (verbose) out.write(text); },
    finish() {
      clear();
      const all = [...rows.values()];
      if (!all.length) return;
      out.write(`${verbose ? '\n' : ''}${bold('Runlist update')}\n\n${formatUpdateRows(all)}`);
    },
  };
}
