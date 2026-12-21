# Raised questions in Claude Code

This optional mod shows up to three questions raised for your current session
above the prompt. Next-step blockers come first, then questions holding more
open boxes, then those waiting longest in this session. A row can look like this.

```text
EX-Q2 Which door? · next step + 2 boxes · 5m · worker-a
```

The display is read-only. It yields to surveys and disappears when empty.
It never submits an answer or adds text to the conversation. The machine label
is optional and omitted when space is tight. Titles and labels are visible to
anyone who can see your screen. Keep sensitive information out of both.

## Try it for one session

Use a trusted project with Runlist planning enabled and a `runlist` on the
host's PATH that supports `questions --raised --session <id> --json`
(for example, 0.118.3). Point Claude Code at this directory in a Runlist
source checkout. From the project where you want questions displayed, run

```sh
claude --plugin-dir /path/to/runlist/plugins/runlist-questions
```

In the session, ask Claude to run `runlist question raise <plan> <number>`
for an existing open question. Raising can write an ID to the plan and creates
a local record. The display only reads. Record the answer in the plan as usual.
The next successful read removes the row. The overflow hint suggests
`runlist questions --raised` for a manual list across sessions on the machine.
The mod itself always passes the current session ID.

Omit the flag on the next launch to remove the mod. No settings or record
cleanup is required. The marketplace workflow plugin, including its session
priming, baton hints and guards, is independent. Loading it alone leaves this
display off. Use either the standalone mod or an embedding host per session.

## Compatibility and checks

The target is Claude Code with [mod support](https://code.claude.com/docs/en/plugins/mods/overview)
and the [API](https://code.claude.com/docs/en/plugins/mods/reference) used here,
including `$.session.root()`, `session.load` and `AbovePrompt`. The local launch
above is for the terminal. A host loading the code in a local Desktop Code
session can draw the same elements. A headless session has no band.
The CLI needs no new dependencies. No sign-in or network is needed for the
offline mod tests. From the source checkout, run

```sh
claude plugin validate --strict plugins/runlist-questions
claude plugin test plugins/runlist-questions
node --import ./test/setup-env.mjs --test test/claude-questions.test.mjs
```

Claude Code 2.1.353 validated the module and mounted synthetic terminal and
desktop trees. These checks do not exercise live clients, installation or older
versions. Use Node 22.18+ with type stripping for the Node fixtures.

## Embed under an existing card

[Claude Code limits imports to files inside a plugin](https://code.claude.com/docs/en/plugins/mods/create).
Copy **only** [hooks/questions.ts](hooks/questions.ts) into your own plugin's
`hooks/` at build time, retaining the MIT license. Import it by relative path.
This is a source API. It has no registration, timer, storage or package imports
at runtime. Do not load [hooks/register.ts](hooks/register.ts) in the host.

The host owns one state per registration, one ten-second timer and one
`AbovePrompt` hook. The example shows the full lifecycle with a placeholder
card. If your host already polls, add `refreshQuestions($, state)` to its
existing timer and merge the other calls into its handlers.

```ts
import type { On, RenderElement, Timer } from 'claude-code'
import { createQuestions, clearQuestions, refreshQuestions, renderQuestions } from './questions.ts'

export function register(on: On) {
  const state = createQuestions()
  let poll: Timer | undefined
  on('session.start', ($, e, next) => {
    poll?.cancel()
    clearQuestions(state)
    poll = $.clock.every(10_000, () => refreshQuestions($, state))
    void refreshQuestions($, state)
    return next(e)
  })
  on('prompt.submit', async ($, e, next) => {
    const result = await next(e)
    void refreshQuestions($, state)
    return result
  })
  on('session.end', ($, e, next) => {
    clearQuestions(state)
    if (e.reason === 'clear' || e.reason === 'resume') $.ui.invalidate('ui.render')
    else poll?.cancel()
    return next(e)
  })
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.id) {
      clearQuestions(state)
      void refreshQuestions($, state)
    }
    return result
  })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const card: RenderElement | null = { type: 'Text', children: ['Pending approval'] }
    return (await renderQuestions($, state, e.props, card)) ?? next(e)
  })
}
```

- `createQuestions()` returns the in-memory state. Keep it private to that host.
- `refreshQuestions($, state): Promise<void>` reads the session ID and project
  root from the host, runs the scoped command there and requests a redraw.
  The newest request wins. Missing scope clears the rows and skips the CLI.
  A failed read keeps same-session rows with a warning. A successful empty
  result clears them.
- `rankQuestions(data, sessionId)` is the pure selector used by the reader.
  Pass parsed CLI JSON and the current ID. It returns sorted rows with
  `id`, `title`, `nextStep`, `boxes`, `raisedAt` (epoch milliseconds) and
  optional `machine`. Invalid responses can throw.
- `renderQuestions($, state, props, above = null): Promise<RenderElement | null>`
  checks the live scope again. Pass `e.props` and the current card or null.
  It returns the card followed by dim rows, including any cached rows and
  warning after a failed read. If there are no rows or rendering fails, it
  returns the card alone. A survey always returns null. When the result is
  null, call `next(e)`.
- `clearQuestions(state): void` discards rows, warnings and outstanding results.
  Call it on session end, including clear and resume. Keep the shared timer
  through a swap and cancel it on unload. Refresh after the new ID binds.
  To roll back, remove the helper calls and import and return the original card.
  Leave the host's other checks and timer intact.
