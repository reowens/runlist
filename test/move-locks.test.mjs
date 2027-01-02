import { afterEach, describe, it } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfig } from '../src/config.mjs';
import { runArchive, runStatus } from '../src/lifecycle.mjs';
import { runRename } from '../src/rename.mjs';

// A move locks what it writes and nothing else. What it read to decide that is
// checked again under the locks and once more after the commit.

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
const sourceModule = name => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', name)).href);
const [atomic, configModule, lifecycle] = ['atomic-mutation.mjs', 'config.mjs', 'lifecycle.mjs'].map(sourceModule);
const temporary = [];
const children = new Set();
afterEach(() => {
  for (const proc of children) proc.kill('SIGKILL');
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (root, args, input) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', input });
  strictEqual(result.status, 0, result.stderr);
  return result.stdout;
};
const doc = (body, extra = '') => `---\ntype: doc\nstatus: active\nupdated: 2026-01-01\n${extra}---\n# Title\n\n${body}\n`;

async function project({ docs = 30, archived = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'runlist-locks-')));
  temporary.push(root);
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
    return path.join(root, name);
  };
  write('runlist.config.mjs', "export const root = 'docs';\n");
  write('.gitignore', '.runlist/\n');
  write('docs/source.md', doc('[a neighbour](other-1.md)'));
  // The prefilter cannot rule these out by name, so each is read in full. They
  // link nothing that moves.
  for (let i = 0; i < docs; i++) write(`docs/other-${i}.md`, doc(i % 2 ? '[x](missing%20page.md)' : 'a\\_b'));
  if (archived) write('docs/archived/earlier.md', doc('Earlier.').replace('active', 'archived'));
  const commit = () => {
    git(root, ['init', '-q']);
    git(root, ['config', 'user.email', 'test@example.com']);
    git(root, ['config', 'user.name', 'Test']);
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'initial']);
  };
  const config = await resolveConfig(root, path.join(root, 'runlist.config.mjs'));
  return { root, write, commit, config, read: name => readFileSync(path.join(root, name), 'utf8') };
}

const silent = { write: () => true };
function archive(file, config, opts) { return runArchive([file], config, { out: silent, noIndex: true, ...opts }); }

const transactionsIn = root => { const dir = path.join(root, '.runlist', 'transactions'); return existsSync(dir) ? readdirSync(dir) : []; };

function assertDone(root) {
  deepStrictEqual(transactionsIn(root), []);
  deepStrictEqual(readdirSync(path.join(root, '.runlist', 'locks')), []);
  strictEqual(existsSync(path.join(root, '.git', 'index.lock')), false);
}

function child(args, cwd) {
  const proc = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(proc);
  let output = '';
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { output += chunk; });
  const done = new Promise(resolve => proc.on('close', status => { children.delete(proc); resolve({ status, output }); }));
  return { proc, done };
}

function waitFor(file, longer = 0) {
  for (let waited = 0; !existsSync(file); waited += 5) {
    if (waited > 30_000) throw new Error('timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  if (longer) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, longer);
}

async function until(condition) {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 30_000) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('what a move locks', () => {
  for (const [name, move] of Object.entries({
    archive: (p, opts) => archive('docs/source.md', p.config, opts),
    'a status move': (p, opts) => runStatus(['docs/source.md', 'archived'], p.config, { noIndex: true, ...opts }),
    rename: (p, opts) => runRename(['docs/source.md', 'renamed.md'], p.config, opts),
  })) {
    it(`${name} locks the Git index, then the files it writes, the source and the target`, async () => {
      const p = await project();
      for (const i of [1, 2, 3]) p.write(`docs/ref-${i}.md`, doc('[it](source.md)', 'related_docs: [source.md]\n'));
      p.commit();
      const locks = [];
      let publications = 0;
      const result = await move(p, { testHooks: { afterPathLocks: paths => locks.push(paths), afterGitIndexPublication: () => { publications++; } } });
      strictEqual(publications, 1, 'the index is published once');
      const target = name === 'rename' ? 'docs/renamed.md' : 'docs/archived/source.md';
      const full = names => names.map(item => path.join(p.root, item)).sort();
      deepStrictEqual(locks, [
        full(['.git/index']),
        full(['docs/source.md', target, 'docs/ref-1.md', 'docs/ref-2.md', 'docs/ref-3.md']),
      ]);
      if (result.referencePaths) deepStrictEqual(result.referencePaths, ['docs/ref-1.md', 'docs/ref-2.md', 'docs/ref-3.md']);
      for (const i of [1, 2, 3]) ok(p.read(`docs/ref-${i}.md`).includes(`[it](${path.basename(path.dirname(target)) === 'archived' ? 'archived/source.md' : 'renamed.md'})`));
      assertDone(p.root);
    });

    it(`${name} starts again for a document that gained a link, and for a new one, since it was planned`, async () => {
      for (const file of ['docs/other-3.md', 'docs/new.md']) {
        const p = await project();
        p.commit();
        const locks = [];
        await move(p, { testHooks: {
          afterPathLocks: paths => { if (!paths.includes(path.join(p.root, '.git', 'index'))) locks.push(paths); },
          beforeMoveSnapshot: () => { if (locks.length === 1) p.write(file, doc('[it](source.md)')); },
        } });
        ok(!locks[0].includes(path.join(p.root, file)), 'the first plan did not know it');
        ok(locks[1].includes(path.join(p.root, file)), 'the second one locks it');
        strictEqual(locks.length, 2, 'two plans');
        match(p.read(file), /\[it\]\((?:archived\/source|renamed)\.md\)/);
        assertDone(p.root);
      }
    });
  }

  it('changes nothing when the documents never stop changing', async () => {
    const p = await project();
    p.commit();
    let attempts = 0;
    let error = null;
    try {
      archive('docs/source.md', p.config, { testHooks: { beforeMoveSnapshot: () => p.write(`docs/new-${attempts++}.md`, doc('[it](source.md)')) } });
    } catch (err) { error = err; }
    strictEqual(attempts, 4, 'the first plan and three more');
    match(error?.message ?? '', /kept changing while it was being moved\. Nothing was changed/);
    ok(existsSync(path.join(p.root, 'docs/source.md')));
    strictEqual(git(p.root, ['diff', '--name-only']), '');
    assertDone(p.root);
  });

  it('starts again when a document it would repoint is gone', async () => {
    const p = await project();
    p.write('docs/ref.md', doc('[it](source.md)'));
    p.commit();
    let first = true;
    archive('docs/source.md', p.config, { testHooks: { beforeMoveSnapshot: () => { if (first) rmSync(path.join(p.root, 'docs/ref.md')); first = false; } } });
    ok(existsSync(path.join(p.root, 'docs/archived/source.md')));
    assertDone(p.root);
  });

  it('repoints a document that came to link the old path after the check under the locks', async () => {
    const p = await project();
    p.write('docs/ref.md', doc('[it](source.md)'));
    p.commit();
    const result = archive('docs/source.md', p.config, { testHooks: { afterMoveReservation: () => p.write('docs/other-5.md', doc('[it](source.md)')) } });
    match(p.read('docs/other-5.md'), /\[it\]\(archived\/source\.md\)/);
    deepStrictEqual(result.referencePaths, ['docs/ref.md', 'docs/other-5.md']);
    assertDone(p.root);
  });

  it('waits for a document that is still being created when it looks', async () => {
    const p = await project();
    p.commit();
    const file = path.join(p.root, 'docs', 'slow.md');
    const ready = path.join(p.root, '.git', 'ready');
    const code = `
      import { existsSync, writeFileSync } from 'node:fs';
      const { withPathLocks } = await import(${atomic});
      const [root, file, ready, text] = process.argv.slice(1);
      const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      withPathLocks([file], { repoRoot: root }, () => {
        writeFileSync(file, '{"runlistReservation":true}\\n');
        writeFileSync(ready, '');
        for (let i = 0; i < 4000 && !existsSync(ready + '-go'); i++) wait(5);
        wait(100);
        writeFileSync(file, text);
      });
    `;
    const { done } = child(['--input-type=module', '-e', code, p.root, file, ready, doc('[it](source.md)')], p.root);
    await until(() => existsSync(ready));
    archive('docs/source.md', p.config, { testHooks: { beforeLateReferrers: () => writeFileSync(`${ready}-go`, '') } });
    const { status, output } = await done;
    strictEqual(status, 0, output);
    match(p.read('docs/slow.md'), /\[it\]\(archived\/source\.md\)/);
    assertDone(p.root);
  });

  it('repoints a document that is itself moved while its link is being repaired', async () => {
    const p = await project();
    p.commit();
    const ready = path.join(p.root, '.git', 'ready');
    const code = `
      import { existsSync, writeFileSync } from 'node:fs';
      const [root, ready] = process.argv.slice(1);
      const { resolveConfig } = await import(${configModule});
      const { runArchive } = await import(${lifecycle});
      const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const config = await resolveConfig(root, root + '/runlist.config.mjs');
      // Read while the move is planned, which is before it locks anything.
      const { dependencyField } = config;
      Object.defineProperty(config, 'dependencyField', { get() { writeFileSync(ready + '-planning', ''); return dependencyField; } });
      runArchive(['docs/other-5.md'], config, { noIndex: true, testHooks: { beforeMoveSnapshot: () => {
        writeFileSync(ready, '');
        for (let i = 0; i < 4000 && !existsSync(ready + '-go'); i++) wait(5);
        wait(300);
      } } });
    `;
    let peer;
    const result = archive('docs/source.md', p.config, { testHooks: {
      afterMoveReservation: () => {
        p.write('docs/other-5.md', doc('[it](source.md)'));
        // It plans while this document is at its old path, then waits its turn.
        peer = child(['--input-type=module', '-e', code, p.root, ready], p.root);
        waitFor(`${ready}-planning`, 400);
      },
      beforeLateReferrers: () => {
        waitFor(ready);
        writeFileSync(`${ready}-go`, '');
      },
    } });
    const { status, output } = await peer.done;
    strictEqual(status, 0, output);
    strictEqual(existsSync(path.join(p.root, 'docs/other-5.md')), false);
    match(p.read('docs/archived/other-5.md'), /\[it\]\(source\.md\)/);
    deepStrictEqual(result.referencePaths, ['docs/archived/other-5.md']);
    assertDone(p.root);
  });

  it('repairs the other documents when one cannot be, and names each that is left', async () => {
    const p = await project();
    p.write('docs/docs/source.md', doc('Another document of that name.'));
    p.commit();
    const slow = path.join(p.root, 'docs', 'aa-slow.md');
    const ready = path.join(p.root, '.git', 'ready');
    const code = `
      import { existsSync, writeFileSync } from 'node:fs';
      const { withPathLocks } = await import(${atomic});
      const [root, file, ready, text] = process.argv.slice(1);
      withPathLocks([file], { repoRoot: root }, () => {
        writeFileSync(file, '{"runlistReservation":true}\\n');
        writeFileSync(ready, '');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2600);
        writeFileSync(file, text);
      });
    `;
    let peer;
    const warnings = [];
    const write = process.stderr.write;
    process.stderr.write = text => { warnings.push(String(text)); return true; };
    try {
      archive('docs/source.md', p.config, { testHooks: { beforeLateReferrers: () => {
        // Which of the two documents this one names cannot be told.
        p.write('docs/aa-unclear.md', doc('[it](docs/source.md)'));
        p.write('docs/other-5.md', doc('[it](source.md)'));
        peer = child(['--input-type=module', '-e', code, p.root, slow, ready, doc('[it](source.md)')], p.root);
        waitFor(ready);
      } } });
    } finally { process.stderr.write = write; }
    const { status, output } = await peer.done;
    strictEqual(status, 0, output);
    for (const file of ['docs/other-5.md', 'docs/aa-slow.md']) match(p.read(file), /\[it\]\(archived\/source\.md\)/, file);
    match(p.read('docs/aa-unclear.md'), /\[it\]\(docs\/source\.md\)/);
    match(warnings.join(''), /not repointed in docs\/aa-unclear\.md \(Ambiguous reference/);
    ok(!warnings.join('').includes('aa-slow'), warnings.join(''));
    assertDone(p.root);
  });

  it('leaves a link alone once another document is at the old path', async () => {
    const p = await project();
    p.commit();
    archive('docs/source.md', p.config, { testHooks: { beforeLateReferrers: () => {
      p.write('docs/source.md', doc('A new document.'));
      p.write('docs/other-5.md', doc('[it](source.md)'));
    } } });
    match(p.read('docs/other-5.md'), /\[it\]\(source\.md\)/);
    assertDone(p.root);
  });

  it('refuses when another session claims the plan while it is being moved', async () => {
    const plan = '---\ntype: plan\nstatus: active\nupdated: 2026-01-01\n---\n# Title\n\nBody.\n\n## Closeout\n\nShipped.\n';
    for (const [name, move] of Object.entries({
      archive: p => archive('docs/work.md', p.config),
      rename: p => runRename(['docs/work.md', 'renamed.md'], p.config),
    })) {
      for (const earlier of [false, true]) {
        const p = await project();
        p.write('docs/work.md', plan);
        p.commit();
        const as = (session, ...args) => {
          const result = spawnSync(process.execPath, [bin, ...args], { cwd: p.root, encoding: 'utf8', env: { ...process.env, RUNLIST_SESSION_ID: session } });
          strictEqual(result.status, 0, result.stderr);
        };
        // A claim that has ended leaves a record, which the next one rewrites.
        if (earlier) { as('first', 'use', 'docs/work.md'); as('first', 'set', 'active', 'docs/work.md'); }
        // Read while the move is planned, after the command has looked at the claim.
        let claimed = false;
        const { dependencyField } = p.config;
        Object.defineProperty(p.config, 'dependencyField', { get() {
          if (!claimed) { claimed = true; as('peer', 'use', 'docs/work.md'); }
          return dependencyField;
        } });
        let error = null;
        try { await move(p); } catch (err) { error = err; }
        strictEqual(claimed, true);
        match(error?.message ?? 'no error', /docs\/work\.md was claimed or released by another session.*Nothing was changed/, `${name}, ${earlier}`);
        match(p.read('docs/work.md'), /status: in-session/);
        as('peer', 'set', 'active', 'docs/work.md');
        assertDone(p.root);
      }
    }
  });

  it('recovers a move whose process was stopped, for a peer that waits for a document of it', async () => {
    for (const tracked of [true, false]) {
      const p = await project();
      p.write('docs/peer.md', doc('Another.'));
      p.write('docs/hub.md', doc('[it](source.md) [peer](peer.md)'));
      if (!tracked) p.write('.gitignore', '.runlist/\ndocs/\n');
      p.commit();
      const ready = path.join(p.root, '.git', 'ready');
      const code = `
        import { writeFileSync } from 'node:fs';
        const [root, ready] = process.argv.slice(1);
        const { resolveConfig } = await import(${configModule});
        const { runArchive } = await import(${lifecycle});
        runArchive(['docs/source.md'], await resolveConfig(root, root + '/runlist.config.mjs'), { noIndex: true, testHooks: { afterSourceMove: () => {
          writeFileSync(ready, '');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        } } });
      `;
      const stopped = child(['--input-type=module', '-e', code, p.root, ready], p.root);
      await until(() => existsSync(ready));
      const peer = child([bin, 'archive', 'docs/peer.md', '--no-index'], p.root);
      // Long enough for the peer to be waiting; if it is not, it still has to work.
      await new Promise(resolve => setTimeout(resolve, 900));
      stopped.proc.kill('SIGKILL');
      await stopped.done;
      const { status, output } = await peer.done;
      strictEqual(status, 0, output);
      match(p.read('docs/hub.md'), /\[it\]\(source\.md\) \[peer\]\(archived\/peer\.md\)/);
      archive('docs/source.md', p.config);
      match(p.read('docs/hub.md'), /\[it\]\(archived\/source\.md\)/);
      deepStrictEqual(transactionsIn(p.root), []);
    }
  });

  it('recovers a stopped move before the status of one of its documents is set', async () => {
    const p = await project();
    p.write('docs/hub.md', doc('[it](source.md)'));
    p.commit();
    const code = `
      const [root] = process.argv.slice(1);
      const { resolveConfig } = await import(${configModule});
      const { runArchive } = await import(${lifecycle});
      runArchive(['docs/source.md'], await resolveConfig(root, root + '/runlist.config.mjs'), { noIndex: true, testHooks: { afterMovePublish: () => process.kill(process.pid, 'SIGKILL') } });
    `;
    await child(['--input-type=module', '-e', code, p.root], p.root).done;
    strictEqual(transactionsIn(p.root).length, 1);
    await runStatus(['docs/hub.md', 'review'], p.config, { noIndex: true, suppressDeprecation: true });
    deepStrictEqual(transactionsIn(p.root), []);
    match(p.read('docs/hub.md'), /status: review[\s\S]*\[it\]\(archived\/source\.md\)/);
    strictEqual(git(p.root, ['ls-files', 'docs/source.md', 'docs/archived/source.md']), 'docs/archived/source.md\n');
  });

  it('completes eight moves at once of documents that all link each other', async () => {
    // Enough to read that the plans overlap.
    const p = await project({ docs: 1500 });
    const names = Array.from({ length: 8 }, (_, i) => `each-${i}`);
    for (const name of names) p.write(`docs/${name}.md`, doc(names.filter(other => other !== name).map(other => `[${other}](${other}.md)`).join(' ')));
    p.commit();
    const results = await Promise.all(names.map(name => child([bin, 'archive', `docs/${name}.md`, '--no-index'], p.root).done));
    for (const { status, output } of results) strictEqual(status, 0, output);
    for (const name of names) for (const other of names.filter(item => item !== name)) ok(p.read(`docs/archived/${name}.md`).includes(`[${other}](${other}.md)`), `${name} to ${other}`);
    assertDone(p.root);
  });

  it('checks only the documents it writes, and lists them no more once it has moved', async () => {
    const p = await project();
    p.write('docs/ref.md', doc('[it](source.md)'));
    p.commit();
    const real = { realpathSync: fs.realpathSync, readdirSync: fs.readdirSync };
    const checked = new Map();
    let listings = null;
    fs.realpathSync = Object.assign((file, ...rest) => { checked.set(path.basename(String(file)), (checked.get(path.basename(String(file))) ?? 0) + 1); return real.realpathSync(file, ...rest); }, { native: real.realpathSync.native });
    fs.readdirSync = (dir, ...rest) => { if (listings !== null && path.basename(String(dir)) === 'docs') listings++; return real.readdirSync(dir, ...rest); };
    syncBuiltinESMExports();
    try { archive('docs/source.md', p.config, { testHooks: { beforeLateReferrers: () => { listings = 0; } } }); }
    finally { Object.assign(fs, real); syncBuiltinESMExports(); }
    // Once to know a document by its real path, which every one of them needs.
    ok(checked.get('ref.md') > 1, 'the document it repoints');
    deepStrictEqual([...checked].filter(([name, times]) => name.startsWith('other-') && name !== 'other-1.md' && times > 1), []);
    // One for documents and one for records, for the late look and the report.
    ok(listings <= 2, `${listings} listings after the move`);
  });

  it('completes four moves at once, all linked from one document and into a folder that is not there yet', async () => {
    const p = await project({ archived: false });
    const names = ['alpha', 'beta', 'gamma', 'delta'];
    for (const name of names) p.write(`docs/${name}.md`, doc(names.filter(other => other !== name).map(other => `[${other}](${other}.md)`).join(' ')));
    p.write('docs/hub.md', doc(names.map(name => `- [${name}](${name}.md)`).join('\n')));
    p.commit();
    const results = await Promise.all(names.map(name => child([bin, 'archive', `docs/${name}.md`, '--no-index'], p.root).done));
    for (const { status, output } of results) strictEqual(status, 0, output);
    strictEqual(git(p.root, ['ls-files', 'docs/archived']), names.map(name => `docs/archived/${name}.md\n`).sort().join(''));
    for (const name of names) {
      ok(!existsSync(path.join(p.root, 'docs', `${name}.md`)));
      ok(p.read('docs/hub.md').includes(`[${name}](archived/${name}.md)`), p.read('docs/hub.md'));
      for (const other of names.filter(item => item !== name)) ok(p.read(`docs/archived/${name}.md`).includes(`[${other}](${other}.md)`), `${name} to ${other}`);
    }
    assertDone(p.root);
  });

  it('completes an archive while another process keeps staging', async () => {
    const p = await project();
    p.write('docs/ref.md', doc('[it](source.md)'));
    p.write('staged.txt', '0');
    p.commit();
    // Large enough that preparing the index takes longer than the pause
    // between two stagings.
    const blob = git(p.root, ['hash-object', '-w', '--stdin'], 'x').trim();
    git(p.root, ['update-index', '--index-info'], Array.from({ length: 60_000 }, (_, i) => `100644 ${blob}\tbulk/${i % 100}/entry-${i}.txt\n`).join(''));
    const count = path.join(p.root, '.git', 'count');
    const { proc } = child(['-e', `
      const { spawnSync } = require('node:child_process');
      const fs = require('node:fs');
      for (let i = 1; ; i++) {
        fs.writeFileSync('staged.txt', String(i));
        spawnSync('git', ['add', 'staged.txt']);
        fs.writeFileSync(${JSON.stringify(count)}, String(i));
      }
    `], p.root);
    await until(() => existsSync(count));
    const before = Number(readFileSync(count, 'utf8'));
    const result = await child([bin, 'archive', 'docs/source.md', '--no-index'], p.root).done;
    const after = Number(readFileSync(count, 'utf8'));
    proc.kill('SIGKILL');
    await until(() => proc.signalCode !== null || proc.exitCode !== null);
    strictEqual(result.status, 0, result.output);
    ok(after > before, 'it was staging throughout');
    strictEqual(git(p.root, ['ls-files', 'docs/source.md', 'docs/archived/source.md']), 'docs/archived/source.md\n');
    ok(Number(git(p.root, ['show', ':staged.txt'])) > 0, 'the staging is kept');
    deepStrictEqual(readdirSync(path.join(p.root, '.runlist', 'transactions')), []);
  });
});
