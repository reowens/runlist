import { describe, it, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, match, doesNotMatch } from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { boxReader, resolveLabel } from '../src/boxes.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs');
let tmpDir;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

function repo({ config = '', git = true } = {}) {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'runlist-boxes-'));
  mkdirSync(path.join(tmpDir, 'docs', 'plans', 'archived'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'runlist.config.mjs'), `export const root = 'docs';\n${config}`);
  const runGit = (args, env = {}) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, ...env } });
    strictEqual(r.status, 0, r.stderr);
  };
  if (git) runGit(['init', '-q']);
  return {
    doc: (file, boxes, { status = 'planned', type = 'plan' } = {}) => writeFileSync(path.join(tmpDir, 'docs', 'plans', file),
      `---\ntype: ${type}\nstatus: ${status}\ntitle: ${file}\nupdated: 2026-01-01\n---\n# ${file}\n\n${boxes.join('\n')}\n`),
    commit: day => { runGit(['add', '-A']); runGit(['commit', '-q', '-m', day], { GIT_COMMITTER_DATE: `${day}T12:00:00`, GIT_AUTHOR_DATE: `${day}T12:00:00` }); },
    run: args => spawnSync('node', [BIN, 'boxes', ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }),
    json(args) { const r = this.run([...args, '--json']); strictEqual(r.status, 0, r.stderr); return JSON.parse(r.stdout); },
  };
}

const texts = result => result.documents.flatMap(d => d.boxes.map(b => b.text));

describe('what starts with a label', () => {
  const { read } = boxReader(['bug']);
  const starts = text => read(text) !== null;

  it('takes the label in any letter case, singular or plural, with what may come before it', () => {
    for (const text of [
      'Bug: the shelf leans', 'bug the shelf leans', 'BUGS: 2 shelves lean', '**Bug: the shelf leans**', '_Bug_: the shelf leans',
      '**Bug, found 2026-01-02:** the shelf leans', 'Bug (low): the shelf leans', 'Bug-12: the shelf leans',
      '**[AB-12] Bug, access:** the shelf leans', '[AB-12, AB-13] Bug: the shelf leans', '4-2-1: Bug: the shelf leans', '**AB-12:** **Bug:** the shelf leans',
      '<a id="lean"></a>**Bug: the shelf leans**', '<a id="lean"></a>**Partway 2026-01-02:** **Bug:** the shelf leans',
      '**Partway 2026-01-02: Bug, the shelf leans.**', '**Pinned 2026-01-02:** Bug: the shelf leans',
      'blocked: decision: AB-Q1, before v1.2 of the shelf. **Bug: the shelf leans**', '**blocked: external: the oak arrives** Bug: the shelf leans',
      'blocked: plan: shelf.md; Bug: the shelf leans',
      '**Suspected bug: the shelf leans**', 'possible bugs in the shelf',
    ]) strictEqual(starts(text), true, text);
  });

  it('does not take a longer word, or the label later in the text', () => {
    for (const text of [
      'Bugfix the parser', 'Bug-fix the parser', 'bug_fix the parser', 'Debug the parser', 'Fix the bug in the shelf', 'Fix bug: the shelf leans',
      'The shelf leans, a bug', '**Partway 2026-01-02:** fixed the bug', '[Bug tracker](bugs.md) is down', '[AB-12](shelf.md) Bug: x',
      'blocked: decision: whether the bug is worth it', 'Hang the shelf blocked: plan: a. Bug: x', '',
    ]) strictEqual(starts(text), false, text);
  });

  it('knows a box by what it says after the label, whatever its lead, markup or date', () => {
    const start = read('Bug: the shelf leans');
    for (const text of ['**Bug, found 2026-01-02: the shelf** leans', '**Partway 2026-01-02:** Suspected bug: The `shelf` leans', '[AB-12] Bugs: the shelf  leans']) strictEqual(read(text), start, text);
    strictEqual(read('Bug: the door sticks') === start, false);
    strictEqual(read('Bug, the door sticks (`a.mjs:12`)') === read('Bug, the lamp is out (`b.mjs:12`)'), false);
    strictEqual(boxReader(null).read('**[AB-12]** Hang the shelf'), 'hang the shelf');
  });

  it('reads the words of 1 label from boxLabels, asked for by any of them', () => {
    const config = { boxLabels: { bug: ['bug', 'defect'], later: ['someday'] } };
    deepStrictEqual(resolveLabel('Defects', config), { label: 'bug', words: ['bug', 'defect'] });
    deepStrictEqual(resolveLabel('later', config).words, ['later', 'someday']);
    deepStrictEqual(resolveLabel('Tech  debt', config), { label: 'tech debt', words: ['tech debt'] });
    strictEqual(boxReader(['tech debt']).read('**Tech debt: the shelf**'), 'the shelf');
    strictEqual(boxReader(['query']).read('Queries: the shelf'), 'the shelf');
    strictEqual(boxReader(['c++']).read('C++: the shelf'), 'the shelf');
  });
});

describe('runlist boxes', () => {
  const fill = r => {
    r.doc('one.md', ['- [ ] Bug: a', '- [x] Bug: done', '- [ ] Hang the shelf']);
    r.doc('two.md', ['- [ ] **Bug: b**', '1. [~] **Partway 2026-01-02:** Bug: c', '- [!] Bug: d blocked: external: the oak', '- [-] Bug: closed', '- [>] Bug: moved',
      '', '```', '- [ ] Bug: fenced', '```', '<!--', '- [ ] Bug: commented', '-->', `- [ ] Defect: ${'long '.repeat(40)}`], { status: 'active' });
    r.doc('notes.md', ['- [ ] Bug: in a doc'], { type: 'doc', status: 'draft' });
    r.doc('archived/old.md', ['- [ ] Bug: archived'], { status: 'archived' });
  };

  it('lists open boxes with the label in live documents, the document with the most first', () => {
    const r = repo(); fill(r);
    const out = r.run(['--label', 'bug']);
    strictEqual(out.status, 0, out.stderr);
    const lines = out.stdout.trimEnd().split('\n');
    strictEqual(lines[0], '5 open boxes labeled bug in 3 documents: 1 blocked, 1 partway');
    deepStrictEqual(lines.slice(1), [
      '  docs/plans/two.md  3 boxes', '    [ ] docs/plans/two.md:9  **Bug: b**', '    [~] docs/plans/two.md:10  **Partway 2026-01-02:** Bug: c',
      '    [!] docs/plans/two.md:11  Bug: d blocked: external: the oak',
      '  docs/plans/notes.md  1 box', '    [ ] docs/plans/notes.md:9  Bug: in a doc',
      '  docs/plans/one.md  1 box', '    [ ] docs/plans/one.md:9  Bug: a',
    ]);
  });

  it('lists every open box with no label, cuts long text, and says when there is none', () => {
    const r = repo(); fill(r);
    const out = r.run([]).stdout;
    match(out, /^7 open boxes in 3 documents: 1 blocked, 1 partway\n/);
    match(out, /Defect: (?:long )+\S*…$/m);
    const none = r.run(['--label', 'question']);
    strictEqual(none.status, 0);
    strictEqual(none.stdout, 'No open boxes labeled question in live documents.\n');
  });

  it('narrows by status, type and file, and prints only totals with --count', () => {
    const r = repo(); fill(r);
    strictEqual(r.json(['--label', 'bug', '--status', 'planned,draft']).count, 2);
    deepStrictEqual(r.json(['--label', 'bug', '--type', 'doc']).documents.map(d => d.path), ['docs/plans/notes.md']);
    deepStrictEqual(r.json(['one', '--label', 'bug']).documents.map(d => d.path), ['docs/plans/one.md']);
    strictEqual(r.run(['--label', 'bug', '--count']).stdout, '5 open boxes labeled bug in 3 documents: 1 blocked, 1 partway\n');
    deepStrictEqual(r.json(['--label', 'bug', '--count']), { label: 'bug', words: ['bug'], count: 5, documentCount: 3, blocked: 1, partway: 1 });
    const closed = r.run(['docs/plans/archived/old.md']);
    strictEqual(closed.status, 1);
    match(closed.stderr, /old\.md is closed \(archived\)/);
  });

  it('counts the words of boxLabels as 1 label, and warns on a setting it cannot read', () => {
    const r = repo({ config: "export const boxLabels = { bug: ['bug', 'defect'], other: 'word', twin: ['Defect'] };\n" }); fill(r);
    const out = r.run(['--label', 'defect']);
    match(out.stdout, /^6 open boxes labeled bug in 3 documents/);
    const check = spawnSync('node', [BIN, 'check'], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    match(check.stdout + check.stderr, /boxLabels\.other must be a list of words/);
    match(check.stdout + check.stderr, /boxLabels names 'defect' under both bug and twin/);
    doesNotMatch(check.stdout + check.stderr, /unknown key/);
  });
});

describe('runlist boxes --since', () => {
  it('keeps the boxes no tracked file had before the date, under any mark', () => {
    const r = repo();
    r.doc('one.md', ['- [ ] Bug: stays', '- [ ] Bug: moves away', '- [x] Bug: is reopened', '- [ ] Bug: gets started', '- [ ] Task: the crate is short', '```', '- [ ] Bug: was an example', '```']);
    r.doc('archived/old.md', ['- [ ] Bug: comes back'], { status: 'archived' });
    r.commit('2026-01-01');
    r.doc('one.md', ['- [ ] Bug: stays', '- [ ] Bug: is reopened', '- [~] **Partway 2026-01-03:** **Bug, found 2026-01-01:** gets started', '- [ ] Bug: the crate is short', '- [ ] Bug: was an example']);
    r.doc('two.md', ['- [ ] **[AB-12] Bug:** moves away', '- [ ] Bug: comes back', '- [ ] Bug: committed later']);
    r.commit('2026-01-02');
    r.doc('three.md', ['- [ ] Bug: not committed yet']);
    const result = r.json(['--label', 'bug', '--since', '2026-01-02']);
    deepStrictEqual(texts(result).sort(), ['Bug: committed later', 'Bug: not committed yet', 'Bug: the crate is short', 'Bug: was an example']);
    deepStrictEqual([result.since.date, result.since.maybeReworded, result.since.sameStart], ['2026-01-02', 0, 0]);
    // A filter narrows the list and not what the boxes are compared with.
    deepStrictEqual(texts(r.json(['two', '--label', 'bug', '--since', '2026-01-02'])), ['Bug: committed later']);
    deepStrictEqual(texts(r.json(['--label', 'bug', '--since', '2026-01-03'])), ['Bug: not committed yet']);
    match(r.run(['--label', 'bug', '--since', '2026-01-03']).stdout, /^1 open box labeled bug added since 2026-01-03 in 1 document: 0 blocked, 0 partway\n/);
    deepStrictEqual(texts(r.json(['--since', '2026-01-03'])), ['Bug: not committed yet']);
  });

  it('counts a reworded box as new and says how many may be reworded, by document', () => {
    const r = repo();
    r.doc('one.md', ['- [ ] Bug: the shelf leans', '- [ ] Bug: the door sticks', '- [x] Bug: ticked and then deleted']);
    r.doc('two.md', ['- [ ] Bug: the oak is wet']);
    r.commit('2026-01-01');
    r.doc('one.md', ['- [ ] Bug: the left shelf leans', '- [ ] Bug: a hinge is loose', '- [ ] Bug: a nail is bent']);
    r.doc('two.md', ['- [ ] Bug: the door sticks']);
    r.doc('three.md', ['- [ ] Bug: the lamp is out']);
    const out = r.run(['--label', 'bug', '--since', '2026-01-02']).stdout;
    match(out, /^4 open boxes labeled bug added since 2026-01-02 in 2 documents/);
    match(out, /^ {2}1 of them may be an older box reworded/m);
  });

  it('prints how many boxes start like an older one when there are more of them now', () => {
    const r = repo();
    const same = 'Bug: the shelf in the hall leans to the left when the door is open, ';
    r.doc('one.md', [`- [ ] ${same}seen once`]);
    r.commit('2026-01-01');
    r.doc('one.md', [`- [ ] ${same}seen once`, `- [ ] ${same}seen again on Monday`]);
    const out = r.run(['--label', 'bug', '--since', '2026-01-02']);
    match(out.stdout, /^No open boxes labeled bug added since 2026-01-02 in live documents\.\n {2}1 more not listed/);
  });

  it('works in a project below the top of its repository, and for a label outside ASCII', () => {
    const r = repo();
    r.doc('one.md', ['- [ ] ÉTAPE: poncer']);
    r.commit('2026-01-01');
    r.doc('one.md', ['- [ ] étape: poncer', '- [ ] étape: peindre']);
    const nested = path.join(tmpDir, 'docs', 'inner');
    mkdirSync(path.join(nested, 'docs'), { recursive: true });
    deepStrictEqual(texts(r.json(['--label', 'étape', '--since', '2026-01-02'])), ['étape: peindre']);
    writeFileSync(path.join(nested, 'runlist.config.mjs'), "export const root = 'docs';\n");
    const inner = (...boxes) => writeFileSync(path.join(nested, 'docs', 'a.md'), `---\ntype: plan\nstatus: planned\n---\n# A\n\n${boxes.join('\n')}\n`);
    inner('- [ ] Bug: old', '- [ ] Bug: before');
    r.commit('2026-01-05');
    inner('- [ ] Bug: old', '- [ ] Bug: after');
    const out = spawnSync('node', [BIN, 'boxes', '--label', 'bug', '--since', '2026-01-06', '--json'], { cwd: nested, encoding: 'utf8' });
    strictEqual(out.status, 0, out.stderr);
    const result = JSON.parse(out.stdout);
    deepStrictEqual([texts(result), result.since.maybeReworded], [['Bug: after'], 1]);
  });

  it('refuses a date it cannot read, no Git and no earlier commit, each with its reason', () => {
    const r = repo();
    r.doc('one.md', ['- [ ] Bug: a']);
    r.commit('2026-01-05');
    const fails = (args, reason) => { const out = r.run(args); strictEqual(out.status, 1, out.stdout); match(out.stderr, reason); };
    fails(['--since', 'yesterday'], /needs a date as YYYY-MM-DD/);
    fails(['--since', '2026-02-30'], /needs a date as YYYY-MM-DD/);
    fails(['--since', '2026-01-05'], /no commit before 2026-01-05/);
    fails(['--label', ''], /`--label` needs a word/);
    rmSync(tmpDir, { recursive: true, force: true });
    const bare = repo({ git: false });
    bare.doc('one.md', ['- [ ] Bug: a']);
    const out = bare.run(['--since', '2026-01-05']);
    strictEqual(out.status, 1);
    match(out.stderr, /is not in a Git repository/);
  });
});
