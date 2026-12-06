import { describe, it } from 'node:test';
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  COMMAND_POLICIES,
  COMMAND_SCHEMA,
  COMPLETION_COMMANDS,
  KNOWN_COMMANDS,
  PUBLIC_COMMANDS,
  canonicalCommand,
  commandCompletionWords,
  commandOwnsOption,
  commandUsage,
  normalizeCommandArgs,
  validateCommandArgs,
  validateCommandSchema,
} from '../src/commands.mjs';

describe('command schema', () => {
  it('is valid and derives command names and policies from one inventory', () => {
    deepStrictEqual(validateCommandSchema(), []);
    deepStrictEqual(KNOWN_COMMANDS, Object.keys(COMMAND_SCHEMA));
    deepStrictEqual(KNOWN_COMMANDS, Object.keys(COMMAND_POLICIES));
    for (const command of KNOWN_COMMANDS) {
      ok(COMMAND_SCHEMA[command].group, `${command} has a help group`);
      ok(commandUsage(command)?.startsWith(`runlist ${command}`), `${command} has generated usage`);
    }
  });

  it('detects duplicate and malformed entries', () => {
    const duplicate = validateCommandSchema([COMMAND_SCHEMA.help, COMMAND_SCHEMA.help]);
    ok(duplicate.some(error => error.includes('duplicate')));

    const malformed = validateCommandSchema([{
      name: 'bad', group: 'test', aliases: [], forms: [{
        syntax: '', subcommands: [], positionals: { min: 2, max: 1 }, options: [], passthrough: false,
      }],
    }]);
    ok(malformed.some(error => error.includes('positional arity')));
  });

  it('owns aliases, visibility, and completion words', () => {
    strictEqual(canonicalCommand('prompt'), 'prompts');
    ok(COMPLETION_COMMANDS.includes('prompt'));
    ok(!COMPLETION_COMMANDS.includes('pickup'));
    ok(!PUBLIC_COMMANDS.includes('self-check'));
    ok(commandCompletionWords('lists').includes('reorder'));
    ok(commandCompletionWords('index').includes('--print'));
    ok(commandOwnsOption('bulk-tag', '--type'));
    strictEqual(commandOwnsOption('health', '--type'), false);
  });

  it('registers the canonical hub commands alongside the legacy alias', () => {
    strictEqual(canonicalCommand('list'), 'lists');
    for (const name of ['hubs', 'hub', 'lists', 'list']) ok(COMPLETION_COMMANDS.includes(name));
    for (const word of ['show', 'next', 'add', 'remove', 'reorder', '--before', '--after', '--clear-parent']) {
      ok(commandCompletionWords('hub').includes(word), word);
    }
    deepStrictEqual(validateCommandArgs('hub', ['sample-hub', '--json']), ['sample-hub', '--json']);
    throws(() => validateCommandArgs('hub', []), /Usage:/);
    throws(() => validateCommandArgs('hubs', ['sample-hub']), /Usage:/);
    throws(() => validateCommandArgs('hub', ['sample-hub', '--limit', '1']), /Unknown flag/);
  });

  it('declares the explicit child baton flag without changing positional grammar', () => {
    ok(commandOwnsOption('baton', '--subagent'));
    ok(commandCompletionWords('baton').includes('--subagent'));
    for (const args of [
      ['--subagent', 'review-task', '@/tmp/draft.md'],
      ['docs/plans/review.md', '@/tmp/draft.md', '--subagent', '--json'],
      ['review-task', '@/tmp/draft.md'],
    ]) deepStrictEqual(validateCommandArgs('baton', args), args);
    throws(() => validateCommandArgs('baton', ['--child', 'review-task']), /Unknown flag/);
  });

  it('normalizes roadmap grammar and enforces options and arity', () => {
    deepStrictEqual(normalizeCommandArgs('roadmap', ['hub', 'next', '--json']), ['next', 'hub', '--json']);
    deepStrictEqual(validateCommandArgs('roadmap', ['hub', 'next']), ['next', 'hub']);
    deepStrictEqual(validateCommandArgs('roadmap', ['next', 'hub']), ['next', 'hub']);
    throws(() => validateCommandArgs('roadmap', ['hub', 'extra']), /Usage:/);
    throws(() => validateCommandArgs('health', ['--wat']), /Unknown flag/);
    throws(() => validateCommandArgs('summary', ['doc', '--model']), /Missing value/);
    deepStrictEqual(validateCommandArgs('query', ['one', 'two', '--status', 'active']), ['one', 'two', '--status', 'active']);
  });

  it('declares explicit init choices and narrow config inspection and writes', () => {
    // Global dry-run is stripped by the dispatcher before schema validation.
    for (const args of [['--gitignore'], ['--prompt-tracking', 'untracked']]) {
      deepStrictEqual(validateCommandArgs('init', args), args);
    }
    for (const args of [['show', '--json'], ['get', 'promptTracking'], ['set', 'promptTracking', 'tracked']]) {
      deepStrictEqual(validateCommandArgs('config', args), args);
    }
    throws(() => validateCommandArgs('config', ['set', 'promptTracking']), /Usage:/);
    throws(() => validateCommandArgs('init', ['--prompt-tracking']), /Missing value/);
  });

  it('declares setup choices and requires values while keeping document adoption repeatable', () => {
    const args = ['--yes', '--docs-root', 'notes', '--prompt-tracking', 'untracked', '--host', 'none',
      '--first-plan', 'example', '--current-state', 'Requirements agreed.', '--next-step', 'Build a prototype.',
      '--adopt', 'notes/one.md', '--adopt', 'notes/two.md', '--gitignore', '--json'];
    deepStrictEqual(validateCommandArgs('setup', args), args);
    throws(() => validateCommandArgs('setup', ['--first-plan']), /Missing value/);
    throws(() => validateCommandArgs('setup', ['unexpected']), /Usage:/);
    ok(COMPLETION_COMMANDS.includes('setup'));
    ok(commandCompletionWords('setup').includes('--adopt'));
  });

  it('covers every literal dispatcher command branch', () => {
    const bin = readFileSync(path.resolve(import.meta.dirname, '..', 'bin', 'runlist.mjs'), 'utf8');
    const dispatched = [...bin.matchAll(/command === '([^']+)'/g)]
      .map(match => match[1])
      .filter(command => !command.startsWith('-'));
    ok(dispatched.length > 0, 'the canonical entry point must contain the dispatcher');
    const missing = [...new Set(dispatched)].filter(command => !KNOWN_COMMANDS.includes(command));
    deepStrictEqual(missing, []);
  });
});
