// The CLI uses the same SVG for desktop, iOS and Android.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const desktop = resolve(import.meta.dirname, '..');
const {color} = JSON.parse(readFileSync(resolve(desktop, '../brand/tokens.json'), 'utf8'));
execFileSync(process.execPath, [
  'node_modules/@tauri-apps/cli/tauri.js', 'icon', '../brand/icon.svg',
  '--output', 'src-tauri/icons', '--ios-color', color.bg,
], {cwd: desktop, stdio: 'inherit'});
