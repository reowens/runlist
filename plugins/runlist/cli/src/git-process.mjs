import { spawnSync } from 'node:child_process';

// The one place that decides whether Git answered. A leaf, so any module can
// import it.
//
// In Codex's sandbox Git runs and answers, and Node reports an EPERM beside the
// answer. An exit status is only there when Git ran to its end, so with one the
// EPERM says nothing about Git, and the status decides alone. Every other error
// stands, also with status 0: ENOBUFS is output cut short, ETIMEDOUT a run that
// was stopped. An EPERM without a status is a Git that never started.

/** A `spawnSync` result of Git, without an error that Git's answer disproves. */
export function gitAnswer(result) {
  return result?.error?.code === 'EPERM' && Number.isInteger(result.status) ? { ...result, error: undefined } : result;
}

/** `spawnSync('git', …)`, read by that rule. */
export function spawnGit(args, options = {}) {
  return gitAnswer(spawnSync('git', args, options));
}

/** `execFileSync('git', …)`, read by that rule: stdout, or a throw that carries Git's own `status`. */
export function execGit(args, options = {}) {
  const result = spawnGit(args, options);
  if (!result.error && result.status === 0) return result.stdout;
  const { error = new Error(`git ${args.join(' ')} failed${result.stderr?.length ? `: ${String(result.stderr).trim()}` : ''}`), ...rest } = result;
  throw Object.assign(error, rest);
}
