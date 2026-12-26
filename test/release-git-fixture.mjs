import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { shellQuote } from '../src/util.mjs';

const realGit = process.platform === 'win32' ? 'git' : spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

export function script(file, body) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

// An install under `prefix` that reports `version`, keeps its helpers in
// `helpers`, logs every other call and then runs the real Git. Returns its bin.
export function fakeGit(prefix, version, { helpers = path.join(prefix, 'libexec', 'git-core'), helperVersion = version, log } = {}) {
  script(path.join(prefix, 'libexec', 'git-core', 'git'), `echo ${shellQuote(helperVersion)}`);
  script(path.join(prefix, 'bin', 'git'), `case "$1" in
  --version) echo ${shellQuote(version)}; exit ;;
  --exec-path) if [ -n "$GIT_EXEC_PATH" ]; then echo "$GIT_EXEC_PATH"; else echo ${shellQuote(helpers)}; fi; exit ;;
esac
${log ? `echo ${shellQuote(path.basename(prefix))} "$*" >> ${shellQuote(log)}` : ''}
exec ${shellQuote(realGit)} "$@"`);
  return path.join(prefix, 'bin');
}
