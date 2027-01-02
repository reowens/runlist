import { afterEach, describe, it } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// A move is killed after every call that changes a file, and after half of
// every write, one run each. Whatever the point, the next command must find a
// repository it can work in: that is the claim, and a list of chosen phases
// cannot make it.

const source = name => pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', name)).href;
const temporary = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  strictEqual(result.status, 0, result.stderr);
  return result.stdout;
}

function template() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'runlist-crash-')));
  temporary.push(root);
  mkdirSync(path.join(root, 'docs'));
  for (const [name, text] of [['source.md', 'old'], ['ref.md', 'ref-old'], ['other.md', 'other']]) writeFileSync(path.join(root, 'docs', name), text);
  writeFileSync(path.join(root, 'external.txt'), 'initial');
  mkdirSync(path.join(root, '.runlist', 'ownership'), { recursive: true });
  writeFileSync(path.join(root, '.runlist', 'ownership', 'source.json'), '{"old":1}');
  writeFileSync(path.join(root, '.gitignore'), '.runlist/\n');
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  // A commit starts this in the background, and its lock file comes and goes in
  // .git/objects while the copies below are made.
  git(root, 'config', 'maintenance.auto', 'false');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'initial');
  return root;
}

// Counts the calls that change a file and kills the process after call number
// `at`. With `half`, a write stops in the middle of its bytes.
const KILLER = `
  import fs, { writeFileSync as realWrite } from 'node:fs';
  import childProcess from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const { at, half } = JSON.parse(process.env.KILL);
  let calls = 0;
  const names = [];
  const die = () => { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); };
  const wrap = (module, name, counts = () => true) => {
    const real = module[name];
    module[name] = (...args) => {
      const counted = counts(...args);
      if (counted) names.push(name);
      const mine = counted && ++calls === at;
      if (mine && half && name === 'writeFileSync') { const bytes = Buffer.from(args[1]); real(args[0], bytes.subarray(0, bytes.length >> 1), args[2]); die(); }
      const result = real(...args);
      if (mine) die();
      return result;
    };
  };
  for (const name of ['writeFileSync', 'renameSync', 'linkSync', 'unlinkSync', 'mkdirSync', 'rmdirSync', 'chmodSync', 'fchmodSync']) wrap(fs, name);
  wrap(fs, 'openSync', (file, flags) => flags !== 'r');
  // A kill loses nothing that was written, flushed or not.
  fs.fsyncSync = () => {};
  wrap(childProcess, 'spawnSync', (command, args) => ['add', 'update-index'].includes(args[0]));
  syncBuiltinESMExports();
  process.on('exit', () => { if (process.env.COUNT) realWrite(process.env.COUNT, JSON.stringify(names)); });
`;

const BODY = `
  await import('data:text/javascript,' + encodeURIComponent(process.env.KILLER));
  const { writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { inspectTransactions, moveFileAtomic, recoverAbandonedTransactions } = await import(${JSON.stringify(source('atomic-mutation.mjs'))});
  const { captureGitIndexGeneration } = await import(${JSON.stringify(source('git.mjs'))});
  const { root, rollback, recover, next } = JSON.parse(process.env.SCENARIO);
  const peerStages = text => {
    writeFileSync(root + '/external.txt', text);
    execFileSync('git', ['add', 'external.txt'], { cwd: root });
  };
  let races = 0;
  // Making the move, new files are created the way a filesystem without hard
  // links needs; taking it back, with them.
  const forceLinkUnsupported = !rollback;
  if (recover) recoverAbandonedTransactions(root, { testHooks: { forceLinkUnsupported } });
  // What the next command does: recovery, then a move of its own.
  else if (next) {
    recoverAbandonedTransactions(root, { testHooks: { forceLinkUnsupported } });
    const { existsSync, readFileSync, readdirSync } = await import('node:fs');
    const read = name => (existsSync(root + '/' + name) ? readFileSync(root + '/' + name, 'utf8') : null);
    const listed = () => execFileSync('git', ['ls-files', 'docs'], { cwd: root, encoding: 'utf8' }).split('\\n').filter(Boolean);
    const found = {
      files: ['docs/source.md', 'docs/archived/target.md', 'docs/ref.md', '.runlist/ownership/source.json', '.runlist/ownership/target.json', 'docs/made/extra.md'].map(read),
      listed: listed(),
      litter: readdirSync(root + '/.git').filter(name => name.startsWith('.runlist-') || name === 'index.lock'),
      open: inspectTransactions(root).filter(item => item.status !== 'complete'),
    };
    moveFileAtomic(root + '/docs/other.md', root + '/docs/moved.md', 'other', {
      repoRoot: root, operation: 'rename', gitMove: true, gitIndex: captureGitIndexGeneration(root),
    });
    writeFileSync(next, JSON.stringify({ ...found, moved: listed().includes('docs/moved.md') }));
  }
  else try {
    moveFileAtomic(root + '/docs/source.md', root + '/docs/archived/target.md', 'new', {
      repoRoot: root, operation: 'rename', gitMove: true, gitIndex: captureGitIndexGeneration(root),
      updates: [{ path: root + '/docs/ref.md', content: 'ref-new' }],
      // A companion in a folder that is not there yet, and the session's claim,
      // which moves with the document.
      creations: [
        { path: root + '/docs/made/extra.md', content: 'extra' },
        { path: root + '/.runlist/ownership/target.json', content: '{"new":1}', label: 'ownership' },
      ],
      deletions: [{ path: root + '/.runlist/ownership/source.json', expectedContent: '{"old":1}', label: 'ownership' }],
      testHooks: {
        forceLinkUnsupported,
        // The index moves on before staging and again during its first attempt,
        // so the run covers both the replaced copy and the held index lock.
        afterMovePublish: () => peerStages('one'),
        afterGitIndexPrepared: () => { if (!races++) peerStages('two'); },
        afterMoveFinalize: () => { if (rollback) throw new Error('roll back'); },
      },
    });
  } catch (err) { if (!rollback || !/^roll back/.test(err.message)) throw err; }
`;

function run(root, { at = 0, half = false, rollback = false, recover = false, next = '', count = '' }) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', BODY], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, KILLER, KILL: JSON.stringify({ at, half }), SCENARIO: JSON.stringify({ root, rollback, recover, next }), COUNT: count },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', (status, signal) => resolve({ status, signal, stderr }));
  });
}

async function assertUsable(root, label, rollback) {
  const next = `${root}/.git/next.json`;
  const result = await run(root, { next, rollback });
  strictEqual(result.status, 0, `${label}: ${result.stderr}`);
  const found = JSON.parse(readFileSync(next, 'utf8'));
  const forward = found.files[0] === null;
  deepStrictEqual(found, {
    files: forward ? [null, 'new', 'ref-new', null, '{"new":1}', 'extra'] : ['old', null, 'ref-old', '{"old":1}', null, null],
    listed: ['docs/other.md', 'docs/ref.md', forward ? 'docs/archived/target.md' : 'docs/source.md'].sort(),
    litter: [],
    // Only a folder the move had just created may keep its record, as complete,
    // and a record like that stops nothing.
    open: [],
    moved: true,
  }, label);
  return forward;
}

async function eachPoint(points, work) {
  const queue = [...points];
  await Promise.all(Array.from({ length: Math.max(2, Math.min(8, os.availableParallelism())) }, async () => {
    while (queue.length) await work(queue.shift());
  }));
}

describe('a move killed at any point', { skip: process.platform === 'win32' && 'POSIX signals' }, () => {
  const from = (base, name) => {
    const root = `${base}-${name}`;
    cpSync(base, root, { recursive: true });
    temporary.push(root);
    return root;
  };
  const calls = async (root, options) => {
    const count = `${root}.count`;
    temporary.push(count);
    const result = await run(root, { ...options, count });
    strictEqual(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(count, 'utf8'));
  };

  for (const rollback of [false, true]) {
    it(`leaves a repository the next command can use, ${rollback ? 'taking the move back' : 'making the move'}`, async () => {
      const base = template();
      const made = await calls(from(base, 'whole'), { rollback });
      const total = made.length;
      ok(total > 100, `the run changes files ${total} times`);
      const points = made.flatMap((name, i) => [{ at: i + 1, half: false }, ...(name === 'writeFileSync' ? [{ at: i + 1, half: true }] : [])]);
      const ends = new Set();
      await eachPoint(points, async ({ at, half }) => {
        const label = `killed ${half ? 'half way through' : 'after'} call ${at} of ${total}`;
        const root = from(base, `${at}-${half}`);
        const result = await run(root, { at, half, rollback });
        strictEqual(result.signal, 'SIGKILL', `${label}: ${result.stderr}`);
        ends.add(await assertUsable(root, label, rollback));
        rmSync(root, { recursive: true, force: true });
      });
      deepStrictEqual([...ends].sort(), [false, true], 'some runs end before the move and some after it');
    });
  }

  it('recovers when the recovery is killed too', async () => {
    const base = template();
    for (const rollback of [false, true]) {
      const total = (await calls(from(base, `whole-${rollback}`), { rollback })).length;
      const pairs = [];
      // Every 43rd point of the move, and there every third point of its recovery.
      await eachPoint(Array.from({ length: Math.floor(total / 43) }, (_, i) => (i + 1) * 43), async at => {
        const root = from(base, `count-${rollback}-${at}`);
        strictEqual((await run(root, { at, rollback })).signal, 'SIGKILL');
        const again = (await calls(root, { recover: true, rollback })).length;
        for (let second = 1 + at % 3; second <= again; second += 3) pairs.push({ at, second, again });
      });
      ok(pairs.length > 50, `${pairs.length} recoveries to kill`);
      await eachPoint(pairs, async ({ at, second, again }) => {
        const root = from(base, `${rollback}-${at}-${second}`);
        const label = `killed after call ${at} of ${total}, its recovery after call ${second} of ${again}`;
        strictEqual((await run(root, { at, rollback })).signal, 'SIGKILL', label);
        strictEqual((await run(root, { at: second, recover: true, rollback })).signal, 'SIGKILL', label);
        await assertUsable(root, label, rollback);
        rmSync(root, { recursive: true, force: true });
      });
    }
  });
});
