import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const plugin = path.join(root, 'plugins', 'runlist');
const read = file => readFileSync(path.join(plugin, file), 'utf8').replace(/\r\n/g, '\n');
const COMMANDS = ['baton', 'pickup', 'plans', 'docs', 'prompts'].map(name => `commands/${name}.md`);
const SKILL = 'skills/runlist/SKILL.md';
const SCRIPT = 'sh "${CLAUDE_PLUGIN_ROOT}/scripts/runlist"';
const DRAFT = '//**/runlist-draft-*/handoff.md';

function parse(file) {
  const [, head, body] = read(file).match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const line = head.match(/^allowed-tools: (".*")$/m);
  assert.ok(line, `${file}: allowed-tools is one quoted string`);
  return { body, rules: JSON.parse(line[1]).split(', ') };
}

// Named in a file's text, but left to ask: turning planning on is the user's
// choice, a handoff must not run `use`, and `hud` is only mentioned.
const ASKS = {
  'commands/baton.md': ['use', 'hud'],
  'commands/plans.md': ['setup'],
  'commands/docs.md': ['setup'],
  [SKILL]: ['setup'],
};

test('each command and the skill pre-approve only the runlist commands their text uses', () => {
  for (const file of [...COMMANDS, SKILL]) {
    const { body, rules } = parse(file);
    const plain = rules.map(rule => rule.match(/^Bash\(runlist (.+)\)$/)?.[1]).filter(Boolean);
    const carried = rules.filter(rule => rule.startsWith(`Bash(${SCRIPT} `)).map(rule => rule.slice(`Bash(${SCRIPT} `.length, -1));
    assert.deepEqual(carried, plain, `${file}: the plugin's own copy gets the same rules`);

    const verbs = new Set(plain.map(rule => rule.match(/^[a-z-]+/)[0]));
    const used = new Set([...body.matchAll(/(?:`|^ *|Bash\()runlist ([a-z][a-z-]*)/gm)].map(match => match[1]));
    for (const verb of used) assert.ok(verbs.has(verb) || ASKS[file]?.includes(verb), `${file}: runlist ${verb} is used but not allowed`);
    for (const verb of verbs) assert.ok(used.has(verb) || body.includes(`\`${verb}\``), `${file}: runlist ${verb} is allowed but not used`);

    for (const verb of ['update', 'install', 'desktop', 'ship', 'app', 'config', 'setup', 'doctor']) {
      assert.ok(!plain.includes(`${verb}:*`), `${file}: runlist ${verb} is not allowed as a whole`);
    }
    const rest = rules.filter(rule => !rule.startsWith('Bash(runlist ') && !rule.startsWith(`Bash(${SCRIPT} `));
    assert.deepEqual(rest, {
      'commands/baton.md': ['Bash(git commit:*)', `Read(${DRAFT})`, `Edit(${DRAFT})`, 'Edit(docs/plans/**)'],
      [SKILL]: [`Read(${DRAFT})`, `Edit(${DRAFT})`],
    }[file] ?? [], `${file}: nothing else is allowed, and no tool without a path`);
    assert.doesNotMatch(body, /`(?:rl|dotmd)\b/, `${file}: only the name the plugin provides`);
  }
});

test('the draft rule matches the file a save starts from', () => {
  const source = readFileSync(path.join(root, 'src', 'handoff-draft.mjs'), 'utf8');
  assert.match(source, /DRAFT_PREFIX = 'runlist-draft-'/);
  assert.match(source, /DRAFT_FILE = 'handoff\.md'/);
});

test('each command says what to do where no commands can run', () => {
  const line = 'With no tool that runs commands, as in claude.ai chat, say that Runlist works in Claude Code and stop.';
  for (const file of [...COMMANDS, SKILL]) assert.ok(parse(file).body.includes(line), file);
});

test('the setup skills never fetch and run a package in one step', () => {
  for (const file of ['skills/runlist-setup/SKILL.md', '../runlist-codex/skills/runlist-setup/SKILL.md']) {
    assert.doesNotMatch(read(file), /\b(?:npx|bunx|pnpm dlx|yarn dlx)\b/, file);
  }
});

test('the listing fields point at things that exist', () => {
  const manifest = JSON.parse(read('.claude-plugin/plugin.json'));
  assert.equal(manifest.displayName, 'Runlist');
  assert.ok(existsSync(path.join(plugin, manifest.icon)));
  assert.equal(manifest.supportUrl, `${manifest.repository}/issues`);
  assert.equal(manifest.documentationUrl, manifest.homepage);
  assert.equal(manifest.privacyPolicyUrl, `${manifest.repository}/blob/main/plugins/runlist/README.md#privacy`);
  assert.match(read('README.md'), /^## Privacy$/m);
});

test('the plugin README discloses what runs, what is kept and what goes online', () => {
  const readme = read('README.md');
  const order = ['## Try it', '## Install', '## What it runs', '### Projects you do not trust', '## What it stores, and where', '## When it goes online', '## Privacy', '## Uninstall', '## Help'];
  const at = order.map(heading => readme.indexOf(`\n${heading}\n`));
  assert.ok(at.every(index => index > 0), 'every section exists');
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  const trust = readme.slice(at[3], at[4]);
  for (const text of ['runlist.config.mjs', 'is a program', 'every folder above', '.runlist/workspace.mjs', 'claude plugin disable runlist@runlist']) assert.ok(trust.includes(text), text);
  for (const text of ['RUNLIST_GUARD=0', 'RUNLIST_ERROR_LOG_DIR', '.runlist/drafts/', 'runlist ship', 'runlist app', 'runlist install codex', 'runlist install opencode', 'search words', 'after 30 days or at 5 MB', 'claude agents', 'fingerprint', 'guard = { sessions: false }', 'security/advisories/new']) assert.ok(readme.includes(text), text);
  assert.ok(!/version changes/.test(readme), 'logs are not set aside on a version change');
});
