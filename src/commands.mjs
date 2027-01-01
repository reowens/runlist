// Canonical command grammar. Execution starts at bin/runlist.mjs; this schema owns
// names, aliases, visibility, options, positional arity, help groups, and policy.
const none = Object.freeze({ mutation: 'none', pathPolicy: 'read-only' });
const mutates = (pathPolicy) => Object.freeze({ mutation: 'conditional', pathPolicy });

const flag = (...names) => Object.freeze({ names: Object.freeze(names), arity: 0 });
const value = (...names) => Object.freeze({ names: Object.freeze(names), arity: 1 });
const optionalValue = (...names) => Object.freeze({ names: Object.freeze(names), arity: 'optional' });
const positionals = (min = 0, max = min) => Object.freeze({ min, max });
const form = (syntax, { subcommands = [], args = positionals(), options = [], passthrough = false, dashPositionalsAfter = Infinity, planning } = {}) => Object.freeze({
  syntax,
  planning,
  subcommands: Object.freeze(subcommands),
  positionals: args,
  options: Object.freeze(options),
  passthrough,
  dashPositionalsAfter,
});

export const GLOBAL_OPTIONS = Object.freeze([
  value('--config'), value('--root'), value('--type'),
  flag('--dry-run', '-n'), flag('--verbose'), flag('--help', '-h'), flag('--version', '-v'),
]);

const QUERY_OPTIONS = Object.freeze([
  value('--type'), value('--status'), value('--keyword'), flag('--body'), value('--owner'),
  value('--surface'), value('--module'), value('--domain'), value('--audience'),
  value('--execution-mode'), value('--updated-since'), value('--limit'), value('--sort'),
  value('--group', '--group-by'), value('--stage'), flag('--all'), flag('--include-archived'), flag('--exclude-archived'),
  flag('--stale'), flag('--has-next-step'), flag('--has-blockers'), flag('--checklist-open'),
  flag('--json'), flag('--git'), flag('--summarize'), value('--summarize-limit'), value('--model'),
]);
const LIFECYCLE_OPTIONS = Object.freeze([
  value('--note'), flag('--no-index'), flag('--show-files'), flag('--force'),
]);
const STATUS_PROPERTY_OPTIONS = Object.freeze([
  value('--type'), value('--like'), flag('--yes', '-y'), flag('--ignore-lifecycle-override'), flag('--json'),
  value('--context'), value('--staleDays'),
  flag('--requiresModule', '--no-requiresModule'), flag('--terminal', '--no-terminal'),
  flag('--archive', '--no-archive'), flag('--skipStale', '--no-skipStale'),
  flag('--skipWarnings', '--no-skipWarnings'), flag('--quiet', '--no-quiet'),
]);

const command = (name, policy, group, forms, extra = {}) => Object.freeze({
  name,
  policy,
  group,
  forms: Object.freeze(forms),
  aliases: Object.freeze(extra.aliases ?? []),
  visibility: extra.visibility ?? 'public',
  planning: extra.planning ?? null,
});

// `planning` marks a command (or one form of it) that only means something
// with planning on. In a handoffs-only project (src/handoffs-mode.mjs) the
// dispatcher stops it before it runs: a 'view' prints the planning-off line
// and succeeds, an 'action' refuses. A new plan or doc command opts in here;
// test/handoffs-planning-gate.test.mjs walks this registry.
const VIEW = Object.freeze({ planning: 'view' });
const ACTION = Object.freeze({ planning: 'action' });

const HUB_DASHBOARD_FORM = form('', { options: [flag('--json'), value('--limit'), value('--sort')] });
const HUB_ACTION_FORMS = [
  form('show <hub>', { subcommands: ['show'], args: positionals(1, 1), options: [flag('--json')] }),
  form('next <hub>', { planning: 'action', subcommands: ['next'], args: positionals(1, 1), options: [flag('--json'), flag('--full'), flag('--no-index'), flag('--show-files')] }),
  form('add <hub> <plan...>', { planning: 'action', subcommands: ['add'], args: positionals(2, Infinity), options: [flag('--json')] }),
  form('remove <hub> <plan...>', { planning: 'action', subcommands: ['remove'], args: positionals(2, Infinity), options: [flag('--json'), flag('--clear-parent')] }),
  form('reorder <hub> <plan...>', { planning: 'action', subcommands: ['reorder'], args: positionals(2, Infinity), options: [flag('--json'), value('--before'), value('--after')] }),
];
const HUB_POLICY = mutates('managed hubs/children and managed scaffold destinations');

const definitions = [
  command('help', none, 'setup', [form('[topic]', { args: positionals(0, 1) })]),
  command('completions', none, 'setup', [form('<bash|zsh>', { args: positionals(1, 1) })]),
  command('init', mutates('repository setup paths and config files; ignore rules only by explicit opt-in'), 'setup', [form('', { options: [flag('--force'), flag('--gitignore'), value('--prompt-tracking')] })], ACTION),
  command('setup', mutates('explicit project onboarding choices; noninteractive preview unless --yes; host installation only when selected'), 'setup', [form('', {
    options: [flag('--yes'), flag('--handoffs'), flag('--planning'), flag('--no-carry-prompts'), value('--docs-root'), value('--prompt-tracking'), flag('--gitignore'), value('--host'), value('--first-plan'), value('--current-state'), value('--next-step'), value('--adopt'), flag('--json')],
  })]),
  command('config', mutates('validated promptTracking and maxPrompts exports only, and with --archive the prompts past a lower limit; show/get are read-only'), 'setup', [
    form('show', { subcommands: ['show'], options: [flag('--json')] }),
    form('get <key>', { subcommands: ['get'], args: positionals(1, 1), options: [flag('--json')] }),
    form('set <key> <value>', { subcommands: ['set'], args: positionals(2, 2), options: [flag('--archive'), flag('--json')] }),
  ]),
  command('watch', mutates('proxy: child command policy applies'), 'setup', [form('[command...]', { args: positionals(0, Infinity), passthrough: true })]),
  command('desktop', mutates('explicit desktop installation; otherwise launch only'), 'setup', [
    form('[--app <application>]', {options:[value('--app')]}),
    form('install [--from <installer.dmg>]', {subcommands:['install'],options:[value('--from')]}),
  ]),
  command('app', mutates('authenticated revision-checked document edits and private editor state'), 'setup', [form('[document] [--port <port>]', { args: positionals(0, 1), options: [value('--port')] })]),

  command('overview', none, 'read', [form('', { options: [flag('--json'), flag('--verbose')] })], { visibility: 'internal' }),
  command('json', none, 'read', [form('')]),
  command('coverage', none, 'read', [form('', { options: [flag('--json')] })], VIEW),
  command('yardstick', mutates('explicit owner assessments and existing archive workflow; show is read-only'), 'mutate', [
    form('show [plan]', { planning: 'view', subcommands: ['show'], args: positionals(0, 1), options: [flag('--json')] }),
    form('mark <plan> serves', { subcommands: ['mark'], args: positionals(2, 2), options: [value('--reason'), flag('--json'), flag('--no-index')] }),
    form('close <plan> --reason <text>', { subcommands: ['close'], args: positionals(1, 1), options: [value('--reason'), flag('--json'), flag('--no-index')] }),
    form('fold <plan> --into <plan> --reason <text>', { subcommands: ['fold'], args: positionals(1, 1), options: [value('--into'), value('--reason'), flag('--json'), flag('--no-index')] }),
    form('clear <plan>', { subcommands: ['clear'], args: positionals(1, 1), options: [flag('--json'), flag('--no-index')] }),
  ], ACTION),
  command('stats', none, 'read', [form('', { options: [flag('--json')] })], VIEW),
  command('graph', none, 'read', [form('', { options: [flag('--dot'), flag('--json'), value('--status'), value('--module'), value('--surface')] })], VIEW),
  command('deps', none, 'read', [form('[file]', { args: positionals(0, 1), options: [flag('--json'), value('--depth')] })], VIEW),
  command('briefing', none, 'read', [form('', { options: [flag('--json')] })]),
  command('context', none, 'read', [form('', { options: [flag('--json'), flag('--compact'), flag('--summarize'), value('--model'), value('--sections'), value('--max-bytes')] })]),
  command('agent-context', none, 'read', [form('', { options: [flag('--json'), value('--sections'), value('--max-bytes')] })]),
  command('hud', none, 'read', [form('', { options: [flag('--json'), flag('--subagent'), flag('--prompt-submit')] })]),
  command('workspace', none, 'read', [form('', { options: [flag('--json')] })]),
  command('focus', none, 'read', [form('[status]', { args: positionals(0, 1), options: [flag('--json')] })], VIEW),
  command('query', none, 'read', [form('[terms...]', { args: positionals(0, Infinity), options: QUERY_OPTIONS })]),
  command('grep', none, 'read', [form('<term> [terms...]', { args: positionals(1, Infinity), options: QUERY_OPTIONS })]),
  command('plans', none, 'read', [
    form('[terms...]', { args: positionals(0, Infinity), options: [...QUERY_OPTIONS, flag('--tree')] }),
    form('status [terms...]', { subcommands: ['status'], args: positionals(0, Infinity), options: QUERY_OPTIONS }),
  ], VIEW),
  command('hubs', none, 'read', [HUB_DASHBOARD_FORM], VIEW),
  command('hub', HUB_POLICY, 'workflow', [
    form('<hub>', { args: positionals(1), options: [flag('--json')] }),
    ...HUB_ACTION_FORMS,
  ], VIEW),
  command('lists', HUB_POLICY, 'workflow', [HUB_DASHBOARD_FORM, ...HUB_ACTION_FORMS], { ...VIEW, aliases: ['list'] }),
  command('roadmaps', none, 'read', [form('', { options: [flag('--json')] })], VIEW),
  command('diff', none, 'read', [form('[file]', { args: positionals(0, 1), options: [flag('--stat'), value('--since'), flag('--summarize'), value('--model')] })]),
  command('summary', none, 'read', [form('<file>', { args: positionals(1, 1), options: [value('--model'), value('--max-tokens'), flag('--json')] })]),
  command('unblocks', none, 'read', [form('<file>', { args: positionals(1, 1), options: [flag('--json')] })], VIEW),
  command('health', none, 'read', [form('', { options: [flag('--json')] })], VIEW),
  command('glossary', none, 'read', [form('[term]', { args: positionals(0, 1), options: [flag('--list'), flag('--json')] })], VIEW),
  command('model', mutates('~/.runlist/model.json and the local model server'), 'read', [
    form('', { options: [flag('--json')] }),
    form('status', { subcommands: ['status'], options: [flag('--json')] }),
    form('start', { subcommands: ['start'], options: [flag('--force')] }),
    form('stop', { subcommands: ['stop'], options: [flag('--all')] }),
    form('measure [name...]', { subcommands: ['measure'], args: positionals(0, Infinity) }),
    form('use <name>', { subcommands: ['use'], args: positionals(1, 1) }),
    form('cap <gb>', { subcommands: ['cap'], args: positionals(1, 1) }),
  ]),
  command('show', none, 'read', [form('<file...> | --agent-brief', { args: positionals(0, Infinity), options: [flag('--json'), flag('--card'), flag('--all'), flag('--frontmatter'), flag('--agent-brief'), value('--section', '-s'), value('--from')] })]),
  command('xref', none, 'read', [
    form('<file...> | --check', { args: positionals(0, Infinity), options: [flag('--json'), flag('--check')] }),
  ], VIEW),
  command('history', none, 'read', [
    form('<plan> | --find <text>', { args: positionals(0, 1), options: [flag('--json'), flag('--all'), value('--find'), value('--limit')] }),
  ], VIEW),
  command('record', mutates('native decision through the shared domain writer'), 'mutate', [form('<file> <action>', { args: positionals(2, 2), options: [value('--note'), value('--option'), value('--expected-revision'), flag('--json')] })], ACTION),
  command('decision', mutates('selected decision source through the source editor'), 'mutate', [form('<file> <id>', { args: positionals(2, 2), options: [value('--disposition'), value('--note'), value('--choice'), value('--expected-revision'), flag('--json')] })], ACTION),
  command('decisions', none, 'read', [form('[doc-or-id]', { args: positionals(0, 1), options: [flag('--all'), flag('--json'), flag('--check')] })], VIEW),
  command('questions', none, 'read', [form('[plan-or-id...]', { args: positionals(0, Infinity), options: [flag('--raised'), value('--session'), flag('--all'), flag('--json')] })], VIEW),
  command('question', mutates('managed source and the raised questions under the state directory'), 'mutate', [
    form('raise <plan> <number>', { subcommands: ['raise'], args: positionals(2, 2), options: [value('--session'), flag('--json')] }),
    form('code <plan> [CODE]', { subcommands: ['code'], args: positionals(1, Infinity), options: [flag('--json')] }),
  ], ACTION),
  command('modules', none, 'read', [form('', { options: [value('--sort'), value('--limit'), flag('--all'), flag('--json')] })], VIEW),
  command('module', none, 'read', [form('<name>', { args: positionals(1, 1), options: [value('--sort'), flag('--json')] })], VIEW),
  command('surfaces', none, 'read', [form('', { options: [flag('--json')] })], VIEW),
  command('sessions', mutates('local session logs and what sessions said they are changing; removes logs unused for 14 days'), 'read', [
    form('', { options: [flag('--mine'), value('--file'), flag('--all'), flag('--json')] }),
    form('changing <path...>', { subcommands: ['changing'], args: positionals(1, Infinity), options: [flag('--json')] }),
    form('done [path...]', { subcommands: ['done'], args: positionals(0, Infinity), options: [flag('--json')] }),
  ]),
  command('journal', none, 'read', [form('', { options: [value('--tail'), flag('--errors'), value('--session'), value('--since'), flag('--by-command'), flag('--help-topics'), flag('--json')] })]),
  command('errors', none, 'read', [form('', { options: [flag('--json'), flag('--by-family'), value('--limit'), value('--tail'), value('--repo')] })]),
  command('misuse', none, 'read', [form('', { options: [flag('--json'), value('--tail'), flag('--by-rule'), value('--repo')] })]),

  command('roadmap', mutates('managed source when `next`; otherwise read-only'), 'workflow', [
    form('[hub]', { args: positionals(0, 1), options: [flag('--json')] }),
    form('next [hub]', { planning: 'action', subcommands: ['next'], args: positionals(0, 1), options: [flag('--json'), flag('--full'), flag('--no-index')] }),
  ], VIEW),
  command('prompts', mutates('managed sources/destinations by subcommand'), 'workflow', [
    form('', { options: [flag('--json'), value('--status'), flag('--include-archived'), value('--sort'), value('--limit'), flag('--all')] }),
    form('list', { subcommands: ['list', 'status'], options: [flag('--json'), value('--status'), flag('--include-archived'), value('--sort'), value('--limit'), flag('--all')] }),
    form('next', { subcommands: ['next'], options: [flag('--no-claim')] }),
    form('use [file]', { subcommands: ['use', 'resume'], args: positionals(0, 1), options: [flag('--no-index'), flag('--show-files'), flag('--force'), flag('--no-claim')] }),
    form('show [file...]', { subcommands: ['show', 'peek'], args: positionals(0, Infinity), options: [flag('--json'), flag('--all'), value('--limit')] }),
    form('archive <file>', { subcommands: ['archive'], args: positionals(1, 1), options: [flag('--no-index'), flag('--show-files')] }),
    form('link <child...> --parent <resume-name>', { subcommands: ['link'], args: positionals(1, Infinity), options: [value('--parent'), flag('--json')] }),
    form('new <slug> [body...]', { subcommands: ['new'], args: positionals(1, Infinity), options: [value('--body', '--message'), value('--title'), value('--status')] }),
    form('hold <file>', { subcommands: ['hold', 'shelve'], args: positionals(1, 1) }),
    form('unhold <file>', { subcommands: ['unhold', 'unshelve'], args: positionals(1, 1) }),
  ], { aliases: ['prompt'] }),
  command('use', mutates('managed source when starting/consuming; docs remain read-only'), 'workflow', [form('[file]', { args: positionals(0, 1), options: [flag('--json'), flag('--full'), flag('--no-index'), flag('--show-files'), flag('--force'), flag('--no-claim')] })]),
  command('next', mutates('managed prompt source and same-root archive destination'), 'workflow', [form('', { options: [flag('--json'), flag('--no-index'), flag('--show-files'), flag('--force'), flag('--no-claim')] })]),
  command('baton', mutates('managed plan/prompt sources and managed prompt destination'), 'workflow', [form('[plan|slug] <@<file>|->', { args: positionals(0, 2), options: [value('--status'), value('--note'), value('--body', '--message'), value('--parent'), flag('--template'), flag('--start'), flag('--separate'), flag('--force'), flag('--replace'), flag('--done'), value('--next-step'), value('--current-state'), flag('--subagent'), flag('--json')] })]),
  command('blockers', none, 'read', [
    form('', { options: [flag('--json')] }),
  ], { ...VIEW }),
  command('boxes', none, 'read', [
    form('[file...]', { args: positionals(0, Infinity), options: [value('--label'), value('--since'), value('--status'), flag('--count'), flag('--json')] }),
  ], { ...VIEW }),
  command('children', none, 'read', [
    form('<plan>', { args: positionals(1, 1), options: [flag('--json')] }),
  ], { ...VIEW, aliases: ['child'] }),
  command('parent', mutates('managed source'), 'workflow', [form('<plan> [parent]', { planning: 'action', args: positionals(1, 2), options: [flag('--clear'), flag('--json')] })]),

  command('export', mutates('external output path intentionally unrestricted'), 'mutate', [form('[file]', { args: positionals(0, 1), options: [value('--format'), value('--output'), value('--status'), value('--module'), value('--root'), value('--type')] })]),
  command('guard', mutates('global misuse log and local session logs; no managed document writes'), 'mutate', [form('')]),
  command('update', mutates('global CLI and installed host integrations; --check is offline and read-only'), 'mutate', [form('', { options: [flag('--check'), flag('--json'), flag('--cli-only'), flag('--plugin-only'), value('--host'), value('--claude-config'), value('--claude-bin')] })]),
  command('install', mutates('agent-host plugin directory outside the repo'), 'mutate', [
    form('[host]', { args: positionals(0, 1), options: [flag('--remove'), flag('--force'), flag('--json'), value('--path')] }),
  ]),
  command('status', mutates('managed source and same-root destination'), 'mutate', [form('<file> [status]', { args: positionals(1, 2), options: LIFECYCLE_OPTIONS })]),
  command('set', mutates('managed source and same-root destination'), 'mutate', [form('<status> [file]', { args: positionals(0, 2), options: [...LIFECYCLE_OPTIONS, value('--next-step'), value('--current-state')] })]),
  command('tick', mutates('managed source'), 'mutate', [form('<file> <item>', { args: positionals(2, 2), options: [flag('--undo'), value('--note')] })], ACTION),
  command('ship', mutates('repository release/index paths and global release tooling'), 'mutate', [form('[patch|minor|major]', { args: positionals(0, 1) })]),
  command('archive', mutates('managed source and same-root destination'), 'mutate', [form('<file>', { args: positionals(1, 1), options: [...LIFECYCLE_OPTIONS, flag('--closeout-template'), flag('--fix-refs'), flag('--strings')] })]),
  command('bulk', mutates('managed source sweep; archive destinations preserve roots'), 'mutate', [
    form('archive <files...>', { subcommands: ['archive'], args: positionals(1, Infinity), options: [flag('--json'), flag('--no-index'), flag('--show-files')] }),
    form('tag [files...]', { planning: 'action', subcommands: ['tag'], args: positionals(0, Infinity), options: [value('--type'), value('--status'), flag('--json')] }),
  ]),
  command('bulk-tag', mutates('managed source sweep'), 'mutate', [form('[files...]', { args: positionals(0, Infinity), options: [value('--type'), value('--status'), flag('--json')] })], ACTION),
  command('touch', mutates('managed source or managed source sweep'), 'mutate', [form('[file...]', { args: positionals(0, Infinity), options: [flag('--git')] })]),
  command('new', mutates('managed document destination; external body input unrestricted'), 'mutate', [form('[type] <name> [body...]', {
    args: positionals(0, Infinity),
    options: [value('--status'), value('--title'), value('--parent'), value('--hub'), value('--runlist'), flag('--coordination'), flag('--roadmap'), flag('--lite', '--minimal'), flag('--audit', '--findings'), value('--body', '--message'), value('--root'), flag('--show-files'), flag('--list-templates', '--list-types'), flag('--render-preview'), value('--question'), value('--answers'), value('--disposition')],
    dashPositionalsAfter: 1,
  })]),
  command('lint', mutates('selected managed sources with --fix; otherwise read-only'), 'mutate', [form('[files...]', { args: positionals(0, Infinity), options: [flag('--fix')] })]),
  command('rename', mutates('managed source, same-root destination, and rewrite sweep'), 'mutate', [form('<old> [new]', { args: positionals(1, 2), options: [flag('--show-files'), flag('--fix-refs'), flag('--strings')] })]),
  command('split', mutates('managed source, its record or plan destination, and the documents whose links and citations it repoints, with --apply; otherwise read-only'), 'mutate', [form('<plan> [topic|slug]', { args: positionals(1, 2), options: [value('--section'), value('--to'), value('--title'), value('--allow'), flag('--apply'), flag('--json')] })], ACTION),
  command('migrate', mutates('managed source sweep'), 'mutate', [form('<field> <old> <new> [files...]', { args: positionals(3, Infinity), options: [flag('--show-files')] })]),
  command('fix-refs', mutates('managed source sweep'), 'mutate', [form('', { options: [flag('--show-files')] })]),
  command('refs', mutates('configured code roots with --fix; otherwise read-only'), 'mutate', [
    form('repair', { subcommands: ['repair'], options: [flag('--fix'), flag('--strings')] }),
    form('<old> <new>', { args: positionals(2, 2), options: [flag('--fix'), flag('--strings')] }),
  ]),
  command('fix-membership', mutates('managed source sweep'), 'mutate', [form('[hubs...]', { args: positionals(0, Infinity), options: [flag('--json')] })], ACTION),
  command('sync-status', mutates('managed source sweep'), 'mutate', [form('[hubs...]', { args: positionals(0, Infinity), options: [flag('--adopt'), flag('--json')] })], ACTION),
  command('doctor', mutates('managed sweeps and maintenance by mode; --hosts reports read-only or applies explicitly selected host repairs'), 'mutate', [form('[path]', { args: positionals(0, 1), options: [flag('--apply', '--yes'), flag('--caps'), flag('--check'), flag('--write-baseline'), flag('--statuses'), optionalValue('--migrate-template'), flag('--migrate-prompts'), flag('--migrate-hubs'), flag('--frontmatter-fix'), flag('--project'), flag('--prompts'), flag('--transactions'), flag('--claims'), flag('--session'), flag('--hosts'), flag('--live'), value('--repair'), value('--claude-config'), value('--claude-bin'), value('--older-than'), flag('--json'), flag('--include-archived')] })]),
  command('statuses', mutates('project config path; document scan is read-only'), 'mutate', [
    form('list', { subcommands: ['list'], options: [value('--type'), flag('--json')] }),
    form('add <name>', { subcommands: ['add'], args: positionals(1, 1), options: STATUS_PROPERTY_OPTIONS }),
    form('set <name>', { subcommands: ['set'], args: positionals(1, 1), options: STATUS_PROPERTY_OPTIONS }),
    form('remove <name>', { subcommands: ['remove'], args: positionals(1, 1), options: STATUS_PROPERTY_OPTIONS }),
    form('migrate <type>', { subcommands: ['migrate'], args: positionals(1, 1), options: [flag('--yes', '-y'), flag('--json'), flag('--ignore-lifecycle-override')] }),
    form('', { options: [value('--type'), flag('--json')] }),
  ]),
  command('check', mutates('managed fix sweeps and repo-generated index; otherwise validation'), 'mutate', [form('[paths...]', { args: positionals(0, Infinity), options: [flag('--fix'), flag('--fix-citations'), flag('--errors-only'), flag('--no-collapse'), flag('--json'), flag('--verbose'), value('--min-docs')] })]),
  command('index', mutates('repo-generated index destination; --print is read-only'), 'mutate', [form('', { options: [flag('--print')] })]),

  command('self-check', none, 'internal', [form('', { options: [flag('--json')] })], { visibility: 'internal' }),
  command('unpickup', none, 'removed', [form('[args...]', { args: positionals(0, Infinity) })], { visibility: 'removed' }),
  command('release', none, 'removed', [form('[args...]', { args: positionals(0, Infinity) })], { visibility: 'removed' }),
  command('finish', none, 'removed', [form('[args...]', { args: positionals(0, Infinity) })], { visibility: 'removed' }),

  command('stale', none, 'preset', [form('[terms...]', { args: positionals(0, Infinity), options: QUERY_OPTIONS })], VIEW),
  command('actionable', none, 'preset', [form('[terms...]', { args: positionals(0, Infinity), options: QUERY_OPTIONS })], VIEW),
];

function schemaErrors(schema) {
  const errors = [];
  const names = new Set();
  const aliases = new Set();
  for (const entry of schema) {
    if (!entry.name || names.has(entry.name)) errors.push(`duplicate or empty command name: ${entry.name}`);
    names.add(entry.name);
    if (!entry.group) errors.push(`${entry.name}: missing help group`);
    if (!entry.forms.length) errors.push(`${entry.name}: missing forms`);
    for (const planning of [entry.planning, ...entry.forms.map(commandForm => commandForm.planning)]) {
      if (planning != null && planning !== 'view' && planning !== 'action') errors.push(`${entry.name}: planning must be 'view' or 'action'`);
    }
    for (const alias of entry.aliases) {
      if (!alias || names.has(alias) || aliases.has(alias)) errors.push(`${entry.name}: duplicate alias ${alias}`);
      aliases.add(alias);
    }
    const formKeys = new Set();
    for (const commandForm of entry.forms) {
      const key = commandForm.subcommands.join('|') || '<default>';
      if (formKeys.has(key)) errors.push(`${entry.name}: duplicate form ${key}`);
      formKeys.add(key);
      const { min, max } = commandForm.positionals;
      if (!Number.isInteger(min) || min < 0 || !(max === Infinity || Number.isInteger(max)) || max < min) {
        errors.push(`${entry.name} ${key}: malformed positional arity`);
      }
      const optionNames = new Set();
      for (const option of commandForm.options) {
        if (![0, 1, 'optional'].includes(option.arity) || !option.names.length) errors.push(`${entry.name} ${key}: malformed option`);
        for (const optionName of option.names) {
          if (!optionName.startsWith('-') || optionNames.has(optionName)) errors.push(`${entry.name} ${key}: duplicate or malformed option ${optionName}`);
          optionNames.add(optionName);
        }
      }
    }
  }
  for (const alias of aliases) if (names.has(alias)) errors.push(`alias collides with command: ${alias}`);
  return errors;
}

const errors = schemaErrors(definitions);
if (errors.length) throw new Error(`Invalid command schema:\n${errors.join('\n')}`);

export const COMMAND_SCHEMA = Object.freeze(Object.fromEntries(definitions.map(entry => [entry.name, entry])));
const ALIASES = Object.freeze(Object.fromEntries(definitions.flatMap(entry => entry.aliases.map(alias => [alias, entry.name]))));

export const COMMAND_POLICIES = Object.freeze(Object.fromEntries(definitions.map(entry => [entry.name, entry.policy])));
export const KNOWN_COMMANDS = Object.freeze(definitions.map(entry => entry.name));
export const PUBLIC_COMMANDS = Object.freeze(definitions.filter(entry => entry.visibility === 'public').map(entry => entry.name));
export const COMPLETION_COMMANDS = Object.freeze(definitions
  .filter(entry => entry.visibility === 'public')
  .flatMap(entry => [entry.name, ...entry.aliases]));
export const MUTATION_CAPABLE_COMMANDS = Object.freeze(new Set(
  definitions.filter(entry => entry.policy.mutation !== 'none').map(entry => entry.name),
));

// The words a newcomer tries first. Kept apart from the aliases so completion
// and help go on naming one command each.
const HANDOFF_WORDS = Object.freeze({ save: 'baton', handoff: 'baton', resume: 'use', pickup: 'use' });

export function canonicalCommand(name) {
  return ALIASES[name] ?? (Object.hasOwn(HANDOFF_WORDS, name) ? HANDOFF_WORDS[name] : name);
}

export function commandDefinition(name) {
  return COMMAND_SCHEMA[canonicalCommand(name)] ?? null;
}

export function commandPolicy(name) {
  return commandDefinition(name)?.policy ?? null;
}

export function commandOwnsOption(name, optionName) {
  const definition = commandDefinition(name);
  return Boolean(definition?.forms.some(commandForm => commandForm.options.some(option => option.names.includes(optionName))));
}

export function commandCompletionWords(name) {
  const definition = commandDefinition(name);
  if (!definition) return [];
  const words = new Set();
  for (const commandForm of definition.forms) {
    for (const subcommand of commandForm.subcommands) words.add(subcommand);
    for (const option of commandForm.options) for (const optionName of option.names) words.add(optionName);
  }
  return [...words];
}

export function commandUsage(name) {
  const definition = commandDefinition(name);
  if (!definition) return null;
  return definition.forms.map(commandForm => `runlist ${definition.name}${commandForm.syntax ? ` ${commandForm.syntax}` : ''}`).join('\n');
}

function optionMap(forms) {
  const map = new Map();
  for (const commandForm of forms) {
    for (const option of commandForm.options) {
      for (const optionName of option.names) map.set(optionName, option);
    }
  }
  return map;
}

function scanArgs(name, argv, options, passthrough = false, dashPositionalsAfter = Infinity, indexes = []) {
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-' || !arg.startsWith('-')) { positional.push(arg); indexes.push(i); continue; }
    const option = options.get(arg);
    if (!option) {
      if (passthrough) continue;
      if (positional.length >= dashPositionalsAfter) { positional.push(arg); continue; }
      if (name === 'show' && arg === '--lines') {
        throw new Error('Unknown flag for `runlist show`: --lines\n\n'
          + 'Drop --lines. Continue with `runlist show <file> --section "<heading>" --from <line>`.\n'
          + 'Section output is bounded automatically; --from is an absolute file line.');
      }
      throw new Error(`Unknown flag for \`runlist ${name}\`: ${arg}`);
    }
    if (option.arity === 1) {
      const next = argv[i + 1];
      if (next === undefined || options.has(next)) {
        throw new Error(`Missing value for \`${arg}\` in \`runlist ${name}\`.`);
      }
      i += 1;
    } else if (option.arity === 'optional' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
      i += 1;
    }
  }
  return positional;
}

// Which positional arguments of a command name files, as slice bounds, for
// every command that runs in a handoffs-only project. A subcommand has its own
// entry. `set` is read below. test/worktree-handoffs.test.mjs fails for a
// command with arguments that is in neither list.
const FILE_ARGS = {
  use: [0, 1], archive: [0, 1], status: [0, 1], rename: [0, 1], export: [0, 1], summary: [0, 1], diff: [0, 1], doctor: [0, 1], app: [0, 1],
  show: [0], touch: [0], lint: [0], check: [0], migrate: [3], set: [0], 'bulk archive': [1],
  ...Object.fromEntries(['use', 'resume', 'show', 'peek', 'archive', 'link', 'hold', 'shelve', 'unhold', 'unshelve'].map(verb => [`prompts ${verb}`, [1]])),
};

/** The table's entry for a command line, or null when none of its arguments is a file. */
export const fileArgsEntry = (name, subcommand) => FILE_ARGS[`${name} ${subcommand}`] ?? FILE_ARGS[name] ?? null;

/** Where in `argv` (as validateCommandArgs returned it) the files a command names are. */
export function fileArgIndexes(name, argv) {
  const definition = commandDefinition(name);
  if (!definition) return [];
  const indexes = [];
  scanArgs(definition.name, argv, optionMap(definition.forms), true, Infinity, indexes);
  const entry = fileArgsEntry(definition.name, argv[indexes[0]]);
  if (!entry) return [];
  // `set <status> <file>`, or `set <file> --next-step …`.
  if (definition.name === 'set') return indexes.length > 1 ? indexes.slice(1) : argv.some(arg => arg === '--next-step' || arg === '--current-state') ? indexes : [];
  return indexes.slice(...entry);
}

// Help selects a form without requiring the arguments needed to execute it.
export function commandHelpContext(name, argv) {
  const definition = commandDefinition(name);
  if (!definition) return null;
  const options = optionMap(definition.forms);
  for (const option of GLOBAL_OPTIONS) {
    for (const alias of option.names) if (!options.has(alias)) options.set(alias, option);
  }
  const positional = scanArgs(definition.name, argv, options);
  const selected = definition.forms.find(entry => entry.subcommands.includes(positional[0]));
  return { positional, subcommand: selected?.subcommands[0] ?? null };
}

// Whether a command, in the form these arguments select, needs planning on:
// `{ requirement: 'view' | 'action', subcommand }`, or null (see VIEW/ACTION
// above). Read before argument validation, so a planning command missing its
// arguments still hears that planning is off rather than its usage.
export function commandPlanning(name, argv) {
  const definition = commandDefinition(name);
  if (!definition) return null;
  let subcommand = null;
  try { subcommand = commandHelpContext(definition.name, normalizeCommandArgs(definition.name, argv)).subcommand; } catch { /* unknown flag: the command's own form */ }
  const selected = definition.forms.find(entry => entry.subcommands.includes(subcommand))
    ?? definition.forms.find(entry => entry.subcommands.length === 0);
  const requirement = selected?.planning ?? definition.planning;
  return requirement ? { requirement, subcommand } : null;
}

export function normalizeCommandArgs(name, argv) {
  const canonical = canonicalCommand(name);
  if (canonical !== 'roadmap') return [...argv];
  const positionalIndexes = [];
  const options = optionMap(commandDefinition(canonical).forms);
  for (let i = 0; i < argv.length; i += 1) {
    const option = options.get(argv[i]);
    if (option) {
      if (option.arity === 1) i += 1;
      else if (option.arity === 'optional' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (!argv[i].startsWith('-')) positionalIndexes.push(i);
  }
  if (positionalIndexes.length === 2 && argv[positionalIndexes[1]] === 'next' && argv[positionalIndexes[0]] !== 'next') {
    const normalized = [...argv];
    const hub = normalized[positionalIndexes[0]];
    normalized[positionalIndexes[0]] = 'next';
    normalized[positionalIndexes[1]] = hub;
    return normalized;
  }
  return [...argv];
}

export function validateCommandArgs(name, argv, { preset = false } = {}) {
  const definition = preset ? COMMAND_SCHEMA.query : commandDefinition(name);
  if (!definition) return argv;
  const canonical = definition.name;
  const normalized = normalizeCommandArgs(canonical, argv);
  const allOptions = optionMap(definition.forms);
  const allPassthrough = definition.forms.some(commandForm => commandForm.passthrough);
  const dashPositionalsAfter = Math.min(...definition.forms.map(commandForm => commandForm.dashPositionalsAfter));
  const preliminary = scanArgs(canonical, normalized, allOptions, allPassthrough, dashPositionalsAfter);
  const selected = definition.forms.find(commandForm => commandForm.subcommands.includes(preliminary[0]))
    ?? definition.forms.find(commandForm => commandForm.subcommands.length === 0);
  if (!selected) throw new Error(`Unknown subcommand for \`runlist ${canonical}\`: ${preliminary[0] ?? '(missing)'}`);
  const selectedOptions = optionMap([selected]);
  const positional = scanArgs(canonical, normalized, selectedOptions, selected.passthrough, selected.dashPositionalsAfter);
  const args = selected.subcommands.includes(positional[0]) ? positional.slice(1) : positional;
  if (canonical === 'set' && args.some(arg => /^(next_step|current_state)(=|$)/.test(arg))) {
    throw new Error('`runlist set` writes next_step and current_state through flags: `runlist set <file> --next-step "<text>" [--current-state "<text>"]`, or with a status change `runlist set <status> <file> --next-step "<text>"`. During a handoff, `runlist baton --done --next-step "<text>"` writes it and confirms the handoff.');
  }
  if (args.length < selected.positionals.min || args.length > selected.positionals.max) {
    throw new Error(`Usage: ${commandUsage(canonical)}`);
  }
  return normalized;
}

export function validateCommandSchema(schema = definitions) {
  return schemaErrors(schema);
}
