import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const bin = path.resolve(import.meta.dirname, '../bin/runlist.mjs');
const SINGLE = "export const mode = 'handoffs';\nexport const handoffs = 'single';\nexport const root = 'docs/prompts';\n";
let repo, home;

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), 'runlist-single-'));
  home = mkdtempSync(path.join(os.tmpdir(), 'runlist-single-home-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  writeFileSync(path.join(repo, 'runlist.config.mjs'), SINGLE);
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function env(session, extra = {}) {
  const base = { ...process.env, RUNLIST_SESSION_ID: session, HOME: home, USERPROFILE: home, NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
  for (const name of ['CLAUDE_PID', 'OPENCODE_PID', 'DOTMD_SESSION_PID', 'RUNLIST_PARENT_PROMPT']) if (!(name in extra)) delete base[name];
  return base;
}
function draft(text) {
  const file = path.join(home, `${text.replace(/\W+/g, '-')}.md`);
  writeFileSync(file, `${text}\n`);
  return `@${file}`;
}
const cli = (args, { session = 'one', extra, input } = {}) => spawnSync(process.execPath, [bin, ...args], { cwd: repo, input, encoding: 'utf8', timeout: 30000, env: env(session, extra) });
function ok(args, opts) {
  const result = cli(args, opts);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}
function files(directory = 'docs/prompts') {
  const at = path.join(repo, directory);
  if (!existsSync(at)) return [];
  return readdirSync(at, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
}
const read = file => readFileSync(path.join(repo, file), 'utf8');
function prompt(name, fields = 'status: pending', text = name) {
  mkdirSync(path.join(repo, 'docs/prompts'), { recursive: true });
  writeFileSync(path.join(repo, `docs/prompts/${name}.md`), `---\ntype: prompt\n${fields}\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\n\n${text}\n`);
}

describe("handoffs: 'single' keeps one saved handoff", () => {
  it('3 saves leave 1 waiting and 2 archived, each naming what it replaced', () => {
    ok(['baton', 'header', draft('Next: header')]);
    assert.match(ok(['baton', 'footer', draft('Next: footer')]).stderr, /preserved: docs\/prompts\/archived\/resume-header\.md[\s\S]*Saved prompt: resume-footer\n$/);
    const third = JSON.parse(ok(['baton', 'sidebar', draft('Next: sidebar'), '--json']).stdout);
    assert.deepEqual(third.replacement, { previousPrompt: 'docs/prompts/resume-footer.md', archivedPrompt: 'docs/prompts/archived/resume-footer.md', pendingPrompt: 'docs/prompts/resume-sidebar.md', alreadyCurrent: false });
    assert.deepEqual(files(), ['resume-sidebar.md']);
    assert.deepEqual(files('docs/prompts/archived'), ['resume-footer.md', 'resume-header.md']);
    assert.match(read('docs/prompts/archived/resume-header.md'), /^status: archived$/m);
    assert.match(ok(['use'], { session: 'two' }).stdout, /Next: sidebar/);
    assert.deepEqual(files(), []);
  });

  it('keeps every earlier text when one name is saved again, and changes nothing for the same text', () => {
    ok(['baton', 'header', draft('Next: first')]);
    ok(['baton', 'header', draft('Next: second')]);
    ok(['baton', 'header', draft('Next: third')]);
    assert.match(read('docs/prompts/resume-header.md'), /Next: third/);
    assert.deepEqual(files('docs/prompts/archived').map(name => /Next: \w+/.exec(read(`docs/prompts/archived/${name}`))[0]).sort(), ['Next: first', 'Next: second']);
    const before = read('docs/prompts/resume-header.md');
    assert.match(ok(['baton', 'header', draft('Next: third')]).stderr, /Handoff kept/);
    assert.equal(read('docs/prompts/resume-header.md'), before);
    assert.equal(files('docs/prompts/archived').length, 2);
  });

  it('sessions saving at once leave 1 waiting and lose none', async () => {
    const names = ['alpha', 'bravo', 'charlie', 'delta'];
    const drafts = names.map(name => draft(`Next: ${name}`));
    const results = await Promise.all(names.map((name, i) => new Promise(resolve => {
      const child = spawn(process.execPath, [bin, 'baton', name, drafts[i]], { cwd: repo, env: env(`session-${name}`), stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      child.on('close', status => resolve({ name, status, output }));
    })));
    // A save that waited too long for its turn is refused, never half made.
    const saved = results.filter(result => result.status === 0);
    assert.ok(saved.length >= 1, results.map(result => result.output).join('\n'));
    for (const result of results.filter(item => item.status !== 0)) assert.match(result.output, /Timed out after/);
    assert.equal(files().length, 1);
    assert.deepEqual([...files(), ...files('docs/prompts/archived')].sort(), saved.map(({ name }) => `resume-${name}.md`).sort());
  });

  it('dry-run says what it would replace and writes nothing', () => {
    ok(['baton', 'header', draft('Next: header')]);
    const result = JSON.parse(ok(['baton', 'footer', draft('Next: footer'), '--dry-run', '--json']).stdout);
    assert.equal(result.replacement.archivedPrompt, 'docs/prompts/archived/resume-header.md');
    assert.deepEqual(files(), ['resume-header.md']);
    assert.deepEqual(files('docs/prompts/archived'), []);
  });

  it('never archives a held prompt or a parent for its subagent, nor a subagent handoff for its parent', () => {
    prompt('later', 'status: held');
    ok(['baton', 'header', draft('Next: header')]);
    ok(['baton', '--subagent', 'measure', draft('Next: measure'), '--parent', 'resume-header']);
    assert.deepEqual(files(), ['later.md', 'resume-header.md', 'subagent-measure.md']);
    ok(['baton', 'footer', draft('Next: footer')]);
    assert.deepEqual(files(), ['later.md', 'resume-footer.md', 'subagent-measure.md']);
  });

  it('refuses while several are waiting, naming them, and leaves them alone', () => {
    prompt('resume-header'); prompt('resume-footer');
    const result = cli(['baton', 'sidebar', draft('Next: sidebar')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /2 are waiting:\n {2}docs\/prompts\/resume-footer\.md {2}\(saved [^\n]*\)\n {2}docs\/prompts\/resume-header\.md/);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
    ok(['prompts', 'archive', 'resume-footer']);
    ok(['baton', 'sidebar', draft('Next: sidebar')]);
    assert.deepEqual(files(), ['resume-sidebar.md']);
  });

  it('asks before replacing a handoff another open session saved; --replace goes ahead', () => {
    const open = { RUNLIST_SESSION_PID: String(process.pid) };
    ok(['baton', 'header', draft('Next: header')], { session: 'one', extra: open });
    const refused = cli(['baton', 'footer', draft('Next: footer')], { session: 'two' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /another session that is still open[\s\S]*--replace/);
    assert.deepEqual(files(), ['resume-header.md']);
    ok(['baton', 'footer', draft('Next: footer'), '--replace'], { session: 'two' });
    assert.deepEqual(files(), ['resume-footer.md']);
  });

  it('does not ask when the session that saved it has ended, or runs in the same process', () => {
    const ended = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
    ok(['baton', 'header', draft('Next: header')], { session: 'one', extra: { RUNLIST_SESSION_PID: ended } });
    ok(['baton', 'footer', draft('Next: footer')], { session: 'two' });
    const shared = { RUNLIST_SESSION_PID: String(process.pid) };
    ok(['baton', 'header', draft('Next: again')], { session: 'three', extra: shared });
    ok(['baton', 'footer', draft('Next: more')], { session: 'four', extra: shared });
    assert.deepEqual(files(), ['resume-footer.md']);
  });

  it('--separate refuses while one waits, changing nothing, and the command it names lets both wait', () => {
    ok(['baton', 'header', draft('Next: header'), '--separate']);
    const before = read('docs/prompts/resume-header.md');
    for (const [name, text, ...flags] of [['footer', 'Next: footer'], ['footer', 'Next: footer', '--dry-run'], ['header', 'Next: header'], ['header', 'Next: other']]) {
      const refused = cli(['baton', name, draft(text), '--separate', ...flags]);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /Nothing saved: `--separate`[^\n]*resume-header[^\n]*this project keeps one\.\nTo keep both, run `runlist config set handoffs list`/);
      assert.deepEqual([files(), files('docs/prompts/archived')], [['resume-header.md'], []]);
      assert.equal(read('docs/prompts/resume-header.md'), before);
    }
    ok(['config', 'set', 'handoffs', 'list']);
    ok(['baton', 'footer', draft('Next: footer'), '--separate']);
    assert.deepEqual([files(), files('docs/prompts/archived')], [['resume-footer.md', 'resume-header.md'], []]);
  });

  it('runlist new prompt saves the first one and refuses a second', () => {
    ok(['new', 'prompt', 'header', 'Next: header']);
    const result = cli(['new', 'prompt', 'footer', 'Next: footer']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /keeps one saved handoff, and docs\/prompts\/header\.md is waiting/);
    assert.deepEqual(files(), ['header.md']);
  });
});

describe('runlist doctor in a handoffs-only project', () => {
  it('leaves out plans, hubs and the index, and says what is waiting', () => {
    const none = ok(['doctor']).stdout;
    assert.match(none, /Saved handoffs\nNone waiting\./);
    assert.doesNotMatch(none, /\bhubs?\b|membership|index/i);
    assert.deepEqual([...none.matchAll(/^(\d+)\. /gm)].map(match => match[1]), ['1', '2', '3', '4', '5', '6']);
    ok(['baton', 'header', draft('Next: header')]);
    assert.match(ok(['doctor']).stdout, /1 waiting:\n {2}docs\/prompts\/resume-header\.md {2}\(saved /);
  });

  it('names several waiting handoffs and the commands that settle them; --apply never picks one', () => {
    prompt('resume-header'); prompt('resume-footer');
    const before = files().map(name => read(`docs/prompts/${name}`));
    const report = ok(['doctor', '--apply']).stdout;
    assert.match(report, /2 waiting:[\s\S]*keeps one saved handoff[\s\S]*ask the user which one to keep[\s\S]*runlist prompts archive <name>/);
    assert.deepEqual(files().map(name => read(`docs/prompts/${name}`)), before);
    writeFileSync(path.join(repo, 'runlist.config.mjs'), SINGLE.replace("'single'", "'list'"));
    assert.match(ok(['doctor']).stdout, /To keep only one here:/);
  });
});

describe('a new project keeps one handoff', () => {
  const fresh = () => { rmSync(path.join(repo, 'docs'), { recursive: true, force: true }); rmSync(path.join(repo, 'runlist.config.mjs'), { force: true }); };

  it('says how to come back, before the notes for the agent; the prompt name stays last', () => {
    fresh();
    const first = ok(['baton', 'checkout-totals', draft('Next: totals')]).stderr;
    assert.match(first, /Saved your place: checkout-totals\nNext time, say "pick up where we left off" in this folder\.\nRunlist keeps one saved place here\. Saving again replaces it, and the old one moves to docs\/prompts\/archived\/\.\n\nSet up runlist[\s\S]*\nSaved prompt: resume-checkout-totals\n$/);
    // Each later save says how to come back too, and not how the project works again.
    const second = ok(['baton', 'footer', draft('Next: footer')]).stderr;
    assert.match(second, /^\nSaved your place: footer\nNext time, say "pick up where we left off" in this folder\.\nPrevious handoff preserved: docs\/prompts\/archived\/resume-checkout-totals\.md\nSaved prompt: resume-footer\n$/);
    assert.doesNotMatch(ok(['baton', 'header', draft('Next: header'), '--dry-run']).stderr, /Saved your place|pick up where/);
    assert.deepEqual(files(), ['resume-footer.md']);
  });

  it('says in a cloud session that the note has to be pushed', () => {
    fresh();
    const saved = ok(['baton', 'totals', draft('Next: totals')], { extra: { CLAUDE_CODE_REMOTE: 'true' } }).stderr;
    assert.match(saved, /commit and push runlist\.config\.mjs and the saved note/);
    assert.doesNotMatch(saved, /can stay out of commits/);
  });

  it('keeps the list when a handoff was already waiting, so none is archived unasked', () => {
    fresh();
    prompt('resume-older');
    const saved = ok(['baton', 'footer', draft('Next: footer')]).stderr;
    assert.match(saved, /Saved your place: footer/);
    assert.doesNotMatch(saved, /keeps one saved place/);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-older.md']);
    assert.doesNotMatch(read('runlist.config.mjs'), /handoffs = /);
  });
});

describe('switching with runlist config set handoffs', () => {
  it('refuses single while several wait, changing nothing, then switches once one is left', () => {
    const list = SINGLE.replace("'single'", "'list'");
    writeFileSync(path.join(repo, 'runlist.config.mjs'), list);
    prompt('resume-header'); prompt('resume-footer');
    const refused = cli(['config', 'set', 'handoffs', 'single']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Nothing changed: one handoff can be kept only when one is left, and 2 are waiting:[\s\S]*ask the user which one to keep/);
    assert.equal(read('runlist.config.mjs'), list);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
    ok(['prompts', 'archive', 'resume-header']);
    ok(['config', 'set', 'handoffs', 'single']);
    assert.equal(read('runlist.config.mjs'), SINGLE);
  });

  it('refuses in a project that uses plans, and any other value', () => {
    assert.match(cli(['config', 'set', 'handoffs', 'several']).stderr, /handoffs must be 'single' or 'list'/);
    writeFileSync(path.join(repo, 'runlist.config.mjs'), "export const root = 'docs';\n");
    assert.match(cli(['config', 'set', 'handoffs', 'single']).stderr, /each plan can have its own handoff/);
  });
});

describe('a subagent handoff beside the saved one', () => {
  const hint = args => ok(args, { input: JSON.stringify({ session_id: 'x', prompt: 'pick up where we left off' }) }).stdout;
  it('is not counted at session start or on pickup, as `use` does not take it', () => {
    prompt('subagent-totals');
    assert.equal(ok(['hud']).stdout, '');
    assert.equal(hint(['hud', '--prompt-submit']), '');
    ok(['baton', 'header', draft('Next: header')]);
    assert.match(ok(['hud']).stdout, /1 saved handoff \(resume-header\)/);
    assert.match(ok(['doctor']).stdout, /1 waiting:[^\n]*\n[^\n]*resume-header[^\n]*\n1 subagent handoff also pending/);
    assert.match(hint(['hud', '--prompt-submit']), /`runlist use resume-header` resumes the saved handoff/);
  });

  it('saved first, says nothing about the project\'s saved place', () => {
    const saved = ok(['baton', '--subagent', 'totals', draft('Task: totals')]).stderr;
    assert.doesNotMatch(saved, /Saved your place/);
    assert.match(ok(['baton', 'header', draft('Next: header')]).stderr, /Saved your place: header/);
  });
});

describe('a handoffs-only project from an earlier version', () => {
  it('keeps its list, its wording and its way to planning', () => {
    writeFileSync(path.join(repo, 'runlist.config.mjs'), `// runlist.config.mjs — created by the first saved prompt here, for session handoffs.
// Planning is off: runlist only manages the prompts in docs/prompts/.
// \`runlist setup\` turns planning on (adds plans and an index; prompts stay put).
export const mode = 'handoffs';
export const root = 'docs/prompts';
export const promptTracking = 'untracked';
`);
    ok(['baton', 'header', draft('Next: header')]);
    const second = ok(['baton', 'footer', draft('Next: footer')]).stderr;
    assert.match(second, /Saved your place: footer/);
    assert.doesNotMatch(second, /keeps one saved place|preserved/);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
    assert.match(ok(['hud']).stdout, /2 pending prompts: resume one only when the user asks/);
    assert.match(ok(['hud', '--prompt-submit'], { input: JSON.stringify({ prompt: 'pick up where we left off' }) }).stdout, /2 pending prompts \([^)]*\)[^\n]*Ask which one/);
    ok(['setup', '--planning', '--yes']);
    assert.match(read('runlist.config.mjs'), /^export const mode = 'plans';$/m);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
  });
});

describe('a reminder saved with new prompt', () => {
  it('is told it is the one handoff; a second refuses and names the way to a queue', () => {
    assert.match(ok(['new', 'prompt', 'reminder', draft('Look at the totals')]).stdout, /keeps one saved handoff, now this one: the next `runlist baton` archives and replaces it/);
    const refused = cli(['new', 'prompt', 'another', draft('Look at the footer')]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /reminder\.md is waiting[\s\S]*runlist config set handoffs list/);
    ok(['config', 'set', 'handoffs', 'list']);
    assert.doesNotMatch(ok(['new', 'prompt', 'another', draft('Look at the footer')]).stdout, /keeps one saved handoff/);
    assert.deepEqual(files(), ['another.md', 'reminder.md']);
  });
});

describe('resuming with no name', () => {
  it('takes the saved handoff, not an older one from a subagent; says when there is none', () => {
    prompt('subagent-totals');
    ok(['baton', 'header', draft('Next: header')]);
    assert.match(ok(['use']).stdout, /Next: header/);
    assert.deepEqual(files(), ['subagent-totals.md']);
    for (const command of [['use'], ['next'], ['prompts', 'next']]) assert.match(cli(command).stderr, /No saved handoff is waiting/);
  });

  it('refuses to choose when a pull left two', () => {
    prompt('resume-header'); prompt('resume-footer');
    assert.match(cli(['use']).stderr, /Nothing resumed:[\s\S]*2 are waiting/);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
  });
});

describe('the handoffs setting', () => {
  it("without it, and with 'list', every handoff is kept", () => {
    for (const config of [SINGLE.replace(/export const handoffs.*\n/, ''), SINGLE.replace("'single'", "'list'")]) {
      rmSync(path.join(repo, 'docs'), { recursive: true, force: true });
      writeFileSync(path.join(repo, 'runlist.config.mjs'), config);
      ok(['baton', 'header', draft('Next: header')]);
      ok(['baton', 'footer', draft('Next: footer')]);
      assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
    }
  });

  it('names an unknown value, and a project that uses plans keeps the list', () => {
    mkdirSync(path.join(repo, 'docs'), { recursive: true });
    writeFileSync(path.join(repo, 'runlist.config.mjs'), SINGLE.replace("'single'", "'one'"));
    assert.match(cli(['check']).stdout + cli(['check']).stderr, /handoffs must be 'single' or 'list'; ignoring `one`/);
    writeFileSync(path.join(repo, 'runlist.config.mjs'), "export const root = 'docs';\nexport const handoffs = 'single';\n");
    assert.match(cli(['check']).stdout + cli(['check']).stderr, /a project that uses plans keeps the list/);
    ok(['baton', 'header', draft('Next: header')]);
    ok(['baton', 'footer', draft('Next: footer')]);
    assert.deepEqual(files(), ['resume-footer.md', 'resume-header.md']);
  });
});
