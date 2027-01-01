import { after, describe, it } from 'node:test';
import { strictEqual, ok, match, deepStrictEqual } from 'node:assert';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { isHandoffAsk, isPickupAsk } from '../src/hud.mjs';
import { CONFIG_FILENAMES } from '../src/naming.mjs';
import { saveRequests, pickupRequests, mixedRequests, longRequest } from './fixtures/handoff-phrases.mjs';

// The plugin's hooks all run through this wrapper. Its contract:
//   - dotmd off PATH + --hint (SessionStart)      → one install-hint line, exit 0
//   - dotmd off PATH, no --hint (SubagentStart…)  → silent, exit 0
//   - dotmd off PATH, guard (PreToolUse)          → silent, exit 0 (never block)
//   - dotmd on PATH                               → execs the real binary
// Run from a folder of its own: beside plugins/runlist/cli it would find the copy
// the plugin carries, which test/plugin-bundle.test.mjs covers.
const alone = mkdtempSync(path.join(os.tmpdir(), 'runlist-hook-'));
const wrapper = path.join(alone, 'scripts', 'runlist-hook');
mkdirSync(path.dirname(wrapper));
copyFileSync(path.resolve(import.meta.dirname, '..', 'plugins', 'runlist', 'scripts', 'runlist-hook'), wrapper);
after(() => rmSync(alone, { recursive: true, force: true }));

// Invoke exactly as Claude Code would: `sh <wrapper> <args...>`. `pathDir` goes
// first on PATH (so a planted fake `dotmd` wins); the trailing system dirs only
// provide `sh` itself — the globally-installed `dotmd` lives in npm's bin, not
// /usr/bin or /bin, so it stays invisible unless `pathDir` supplies it.
function runHook(args, pathDir, input, script = wrapper) {
  return spawnSync('sh', [script, ...args], {
    encoding: 'utf8',
    input,
    env: { PATH: `${pathDir}:/usr/bin:/bin` },
  });
}

describe('plugin hook wrapper (missing dotmd binary)', { skip: process.platform === 'win32' && 'POSIX sh plugin wrapper' }, () => {
  it('--hint surfaces a single install hint and exits 0', () => {
    // Empty temp dir on PATH → no `dotmd`. `command -v` / `echo` are shell
    // builtins, so the wrapper still runs.
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-nopath-'));
    try {
      const r = runHook(['--hint', 'hud'], emptyDir);
      strictEqual(r.status, 0, `expected exit 0; stderr: ${r.stderr}`);
      match(r.stdout, /neither runlist nor dotmd was found on the PATH this app sees/, `expected PATH-aware hint; got: ${r.stdout}`);
      ok(r.stdout.includes(`PATH searched: ${emptyDir}`), 'shows the PATH it searched');
      match(r.stdout, /Not installed yet\? Run `npm install -g runlist@latest`, then fully quit and reopen the app/);
      match(r.stdout, /Installed already\? In a terminal compare `command -v runlist` and `echo \$PATH` with the PATH above/);
      match(r.stdout, /add it, then fully quit and reopen the app: on macOS\/Linux `npm prefix -g` plus \/bin, in your shell profile; on Windows the `npm prefix -g` folder itself, in your user environment variables\./);
      ok(!/doctor --session/.test(r.stdout), 'doctor --session reports session identity, not PATH');
      ok(!/restart the app from a terminal/.test(r.stdout), 'no unsupported terminal-restart advice');
      ok(!/npm i -g/.test(r.stdout), 'one spelling of the install command');
      strictEqual(r.stdout.trim().split('\n').length, 2, 'hint is two lines: what is wrong, then the fix');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('prints a PATH containing backslash sequences verbatim', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-nopath-'));
    try {
      // A literal \c would end output early under an echo that interprets escapes.
      const odd = `${dir}/a\\cb\\n`;
      const r = runHook(['--hint', 'hud'], `${odd}:${dir}`);
      strictEqual(r.status, 0);
      ok(r.stdout.includes(`PATH searched: ${odd}:${dir}`), `PATH printed verbatim; got: ${r.stdout}`);
      match(r.stdout, /Not installed yet\?/, 'second line still printed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('truncates a long PATH in the hint', () => {
    const longDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-nopath-'));
    try {
      const r = runHook(['--hint', 'hud'], `${longDir}:${'/nonexistent/segment:'.repeat(30)}`);
      strictEqual(r.status, 0);
      const line = r.stdout.split('\n')[0];
      match(line, /PATH searched: .*\.\.\.$/);
      ok(line.length < 400, `hint line stays short; got ${line.length} chars`);
    } finally {
      rmSync(longDir, { recursive: true, force: true });
    }
  });

  it('without --hint stays silent (SubagentStart/CwdChanged)', () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-nopath-'));
    try {
      const r = runHook(['hud', '--subagent'], emptyDir);
      strictEqual(r.status, 0, `expected exit 0; stderr: ${r.stderr}`);
      strictEqual(r.stdout, '', `expected no output; got: ${r.stdout}`);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('guard is a clean no-op when the binary is missing (never blocks)', () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-nopath-'));
    try {
      const r = runHook(['guard'], emptyDir);
      strictEqual(r.status, 0, `guard must exit 0 when dotmd is absent; stderr: ${r.stderr}`);
      strictEqual(r.stdout, '', `guard must emit nothing when dotmd is absent; got: ${r.stdout}`);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe('plugin hook wrapper (dotmd present)', { skip: process.platform === 'win32' && 'POSIX sh plugin wrapper' }, () => {
  it('execs the real binary, forwarding all args', () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-fakebin-'));
    try {
      // Fake `dotmd` that echoes its args so we can prove the wrapper exec'd it
      // with the subcommand intact (and dropped the consumed --hint flag).
      const fake = path.join(binDir, 'dotmd');
      writeFileSync(fake, '#!/bin/sh\necho "FAKE-DOTMD: $@"\n');
      chmodSync(fake, 0o755);

      const r = runHook(['--hint', 'hud'], binDir);
      strictEqual(r.status, 0, `expected exit 0; stderr: ${r.stderr}`);
      match(r.stdout, /FAKE-DOTMD: hud/, `expected real binary to run with hud; got: ${r.stdout}`);
      ok(!r.stdout.includes('--hint'), '--hint is consumed by the wrapper, not forwarded');
      ok(!r.stdout.includes('npm install -g'), 'no install hint when the binary is present');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('routes broad Git and Windows prompt guard payloads through Node', () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-fakebin-'));
    try {
      const fake = path.join(binDir, 'dotmd');
      writeFileSync(fake, '#!/bin/sh\necho "FAKE-DOTMD: $@"\n');
      chmodSync(fake, 0o755);
      const broad = runHook(['guard'], binDir, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git add .' } }));
      match(broad.stdout, /FAKE-DOTMD: guard/);
      const gitOptions = runHook(['guard'], binDir, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git -C . add .' } }));
      match(gitOptions.stdout, /FAKE-DOTMD: guard/);
      const sudo = runHook(['guard'], binDir, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'sudo git add .' } }));
      match(sudo.stdout, /FAKE-DOTMD: guard/);
      const windows = runHook(['guard'], binDir, JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'docs\\prompts\\x.md' } }));
      match(windows.stdout, /FAKE-DOTMD: guard/);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('sends edits and commands to Node only in a project with a config', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-fakebin-'));
    try {
      const fake = path.join(dir, 'runlist');
      writeFileSync(fake, '#!/bin/sh\necho "FAKE-RUNLIST: $@"\n');
      chmodSync(fake, 0o755);
      const deep = path.join(dir, 'project', 'src', 'a b');
      mkdirSync(deep, { recursive: true });
      const calls = {
        Edit: { file_path: '/x/a.js' }, Write: { file_path: '/x/a.js', content: '' }, MultiEdit: { file_path: '/x/a.js' },
        Bash: { command: 'sed -i s/a/b/ a.js' }, apply_patch: { command: '*** Update File: a.js' }, Read: { file_path: '/x/a.js' },
      };
      for (const script of [wrapper, path.resolve(import.meta.dirname, '..', 'plugins', 'runlist-codex', 'bin', 'runlist-hook')]) {
        const reached = () => Object.keys(calls).filter(tool => {
          const result = spawnSync('sh', [script, 'guard'], { encoding: 'utf8', cwd: deep, env: { PATH: `${dir}:/usr/bin:/bin` },
            input: JSON.stringify({ tool_name: tool, tool_input: calls[tool] }) });
          strictEqual(result.status, 0, result.stderr);
          return result.stdout !== '{}\n';
        });
        for (const name of CONFIG_FILENAMES) {
          deepStrictEqual(reached(), [], 'no config, no Node');
          const config = path.join(dir, 'project', name);
          writeFileSync(config, '');
          deepStrictEqual(reached(), ['Edit', 'Write', 'MultiEdit', 'Bash', 'apply_patch', 'Read'], name);
          rmSync(config);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // UserPromptSubmit fires on every message; only a handoff request should pay
  // for a Node start, and a failing CLI (an older one without the flag) must
  // never turn a message into a hook error.
  it('keeps both prompt globs weaker than Node and skips realistic quiet payloads', t => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'dotmd-fakebin-'));
    try {
      const fake = path.join(binDir, 'runlist');
      writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho "FAKE-RUNLIST: $@"\nexit 1\n');
      chmodSync(fake, 0o755);
      const hook = ['hud', '--prompt-submit'];
      const scripts = [wrapper, path.resolve(import.meta.dirname, '..', 'plugins', 'runlist-codex', 'bin', 'runlist-hook')];
      // The Codex wrapper adds its own SessionStart adapter, so only the shared
      // prompt pre-filter has to match line for line.
      const promptGlob = file => readFileSync(file, 'utf8').split('\n').filter(line => line.includes('[Bb][Aa][Tt][Oo][Nn]'));
      ok(promptGlob(scripts[0]).length > 0, 'the Claude wrapper has a prompt pre-filter');
      deepStrictEqual(promptGlob(scripts[1]), promptGlob(scripts[0]), 'both wrappers share one prompt pre-filter');
      const requests = ['Baton this', 'can you HAND OFF', 'save a resume prompt', 'pick it up next time', ...saveRequests, ...pickupRequests, ...mixedRequests, longRequest];
      let positives = 0;
      const payload = prompt => JSON.stringify({
        session_id: 'synthetic-id', transcript_path: '/tmp/somewhere/holiday-planner/synthetic-log.jsonl', cwd: '/tmp/somewhere/holiday-planner',
        hook_event_name: 'UserPromptSubmit', permission_mode: 'default', prompt,
      });
      for (const script of scripts) {
        for (const prompt of requests.flatMap(text => [text, text.toUpperCase(), text.replaceAll("'", '’'), text.replaceAll(' ', '\t'), text.replaceAll(' ', '\u00a0')])) {
          // Normalize apostrophes exactly as the matcher does before checking coverage.
          const normalized = prompt.replaceAll('’', "'");
          if (!isHandoffAsk(normalized) && !isPickupAsk(normalized)) continue;
          positives++;
          const r = runHook(hook, binDir, payload(prompt), script);
          strictEqual(r.status, 0, r.stderr);
          match(r.stdout, /FAKE-RUNLIST: hud --prompt-submit/, `${script}: ${prompt}`);
        }
        for (const prompt of [
          'fix the flaky test', 'save the file', 'continue with the next step',
          'add a WHERE clause', 'update the Monday report', 'check collateral', 'fix the next timeout',
        ]) {
          const quiet = runHook(hook, binDir, payload(prompt), script);
          strictEqual(quiet.status, 0);
          strictEqual(quiet.stdout, '');
        }
      }
      t.diagnostic(`${positives} Node-positive variants across both wrappers; none skipped`);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
