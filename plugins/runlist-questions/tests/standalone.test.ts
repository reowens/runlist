import { expect, mock, test } from 'claude-code/testing'

test('one scoped read per trigger, drawing on both surfaces', async ($, on) => {
  const clock = mock.clock(on, { now: 120_000 })
  const sessionId = 'demo-session'
  const cwd = '/project'
  const calls: unknown[] = []
  on('session.start', () => ({ cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.id', () => ({ value: sessionId }))
  on('session.root', () => ({ value: cwd }))
  on('process.run', (_, e) => {
    calls.push([e.argv, e.init?.cwd])
    const stdout = JSON.stringify([{
      id: 'DE-Q2', title: 'Which door?', answered: false, nextStep: true, boxes: 2,
      raisedBy: [{ sessionId, raisedAt: '1970-01-01T00:00:00Z', machine: 'worker-a' }],
    }])
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd, isInteractive: true, surface: 'terminal' })
  await clock.advance(0)
  expect(calls).toEqual([[['runlist', 'questions', '--raised', '--session', sessionId, '--json'], cwd]])
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'runlist-questions', component: 'AbovePrompt', surface,
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 8,
        bodyColumns: 80, scroll: { offset: 0, bodyRows: 8 }, view: {} },
    })
    expect((await ui.find({ type: 'Text' }))?.text).toBe('DE-Q2 Which door? · next step + 2 boxes · 2m · worker-a')
  }
  await $.prompt.submit({ text: 'continue', wait: false, origin: { kind: 'composer' } })
  await clock.advance(9999)
  expect(calls).toHaveLength(2)
  await clock.advance(1)
  expect(calls).toHaveLength(3)
})
