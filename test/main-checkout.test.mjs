import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { linkedWorktree } from '../src/main-checkout.mjs';

const lab = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'runlist-main-checkout-')));
after(() => rmSync(lab, { recursive: true, force: true }));

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function repository(name, ...init) {
  const folder = path.join(lab, name);
  mkdirSync(folder, { recursive: true });
  git(folder, 'init', '-q', ...init);
  git(folder, 'commit', '-q', '--allow-empty', '-m', 'init');
  return folder;
}

const mainOf = folder => linkedWorktree(folder)?.main ?? null;

test('a linked worktree leads to its main checkout, inside the project folder or outside it', () => {
  const main = repository('plain');
  const inside = path.join(main, '.claude', 'worktrees', 'one');
  const outside = path.join(lab, 'plain-two');
  git(main, 'worktree', 'add', '-q', inside, '-b', 'one');
  git(main, 'worktree', 'add', '-q', outside, '-b', 'two');
  for (const worktree of [inside, outside]) {
    const found = linkedWorktree(worktree);
    assert.equal(found.main, main);
    assert.equal(found.worktree, worktree);
    assert.equal(realpathSync.native(found.gitDir), realpathSync.native(git(worktree, 'rev-parse', '--absolute-git-dir')));
    const nested = path.join(worktree, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    assert.equal(mainOf(nested), main, 'from a subfolder');
  }
  assert.equal(linkedWorktree(main), null, 'the main checkout is not a linked worktree');
});

test('outside Git there is no main checkout', () => {
  const folder = path.join(lab, 'no-git');
  mkdirSync(folder);
  assert.equal(linkedWorktree(folder, { GIT_CEILING_DIRECTORIES: lab }), null);
});

test('a submodule is a project of its own', () => {
  const library = repository('library');
  const app = repository('app');
  git(app, 'submodule', 'add', '-q', library, 'vendor');
  assert.match(readFileSync(path.join(app, 'vendor', '.git'), 'utf8'), /^gitdir:/);
  assert.equal(linkedWorktree(path.join(app, 'vendor')), null);
});

test('a repository without a main checkout has none', () => {
  const source = repository('source');
  const bare = path.join(lab, 'shared.git');
  git(lab, 'clone', '-q', '--bare', source, bare);
  git(bare, 'worktree', 'add', '-q', path.join(lab, 'from-bare'), '-b', 'work');
  assert.equal(linkedWorktree(path.join(lab, 'from-bare')), null, 'bare repository');

  // The layout where a project folder holds a bare .git and its worktrees.
  const holder = path.join(lab, 'holder');
  mkdirSync(holder);
  git(lab, 'clone', '-q', '--bare', source, path.join(holder, '.git'));
  git(holder, 'worktree', 'add', '-q', path.join(holder, 'work'), '-b', 'work');
  assert.equal(linkedWorktree(path.join(holder, 'work')), null, 'bare .git');

  const elsewhere = repository('elsewhere', '--separate-git-dir', path.join(lab, 'kept.git'));
  git(elsewhere, 'worktree', 'add', '-q', path.join(lab, 'from-kept'), '-b', 'work');
  assert.equal(linkedWorktree(path.join(lab, 'from-kept')), null, 'Git folder kept elsewhere');
});

test('core.bare is read as Git reads it, and only from the core section', () => {
  const main = repository('settings');
  const worktree = path.join(lab, 'settings-work');
  git(main, 'worktree', 'add', '-q', worktree, '-b', 'work');
  const config = path.join(main, '.git', 'config');
  const original = readFileSync(config, 'utf8');
  for (const [text, expected] of [
    ['[core]\n\tbare = false\n', main],
    ['[core]\n\tbare = TRUE ; comment\n', null],
    ['[core]\n\tbare\n', null],
    ['[core] bare = true\n', null],
    ['[core]\n\tworktree = ../other\n', null],
    ['[core]\n\tbare = false\n[example "core"]\n\tbare = true\n\tworktree = x\n', main],
  ]) {
    writeFileSync(config, text);
    assert.equal(mainOf(worktree), expected, JSON.stringify(text));
  }
  writeFileSync(config, original);
  assert.equal(mainOf(worktree), main);
});

test('a worktree Git moved is found; a copy or an untold move is not, until repaired', () => {
  const main = repository('moves');
  const first = path.join(lab, 'moves-first');
  const second = path.join(lab, 'moves-second');
  const third = path.join(lab, 'moves-third');
  git(main, 'worktree', 'add', '-q', first, '-b', 'work');
  git(main, 'worktree', 'move', first, second);
  assert.equal(mainOf(second), main);
  const copy = path.join(lab, 'moves-copy');
  cpSync(second, copy, { recursive: true });
  assert.equal(linkedWorktree(copy), null, 'a copied folder');
  renameSync(second, third);
  assert.equal(linkedWorktree(third), null, 'moved without Git');
  git(main, 'worktree', 'repair', third);
  assert.equal(mainOf(third), main);
});

test('a broken .git file is no worktree', () => {
  const folder = path.join(lab, 'broken');
  mkdirSync(folder);
  for (const text of ['', 'not a link\n', 'gitdir: ../missing\n']) {
    writeFileSync(path.join(folder, '.git'), text);
    assert.equal(linkedWorktree(folder), null, JSON.stringify(text));
  }
});
