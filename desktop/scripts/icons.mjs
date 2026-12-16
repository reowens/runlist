// The CLI uses the same SVG for desktop, iOS and Android.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const desktop = resolve(import.meta.dirname, '..');
const {color} = JSON.parse(readFileSync(resolve(desktop, '../brand/tokens.json'), 'utf8'));
execFileSync(process.execPath, [
  'node_modules/@tauri-apps/cli/tauri.js', 'icon', '../brand/icon.svg',
  '--output', 'src-tauri/icons', '--ios-color', color.bg,
], {cwd: desktop, stdio: 'inherit'});

// Tauri emits ICNS entries in arbitrary order. Keep the same bytes on every run.
const path = resolve(desktop, 'src-tauri/icons/icon.icns');
const icon = readFileSync(path);
const entries = [];
for (let offset = 8; offset < icon.length;) {
  const length = icon.readUInt32BE(offset + 4);
  if (length < 8 || offset + length > icon.length) throw new Error('Invalid ICNS entry');
  entries.push(icon.subarray(offset, offset + length));
  offset += length;
}
writeFileSync(path, Buffer.concat([icon.subarray(0, 8), ...entries.sort(Buffer.compare)]));
