import type { On, Timer } from 'claude-code'
import { clearQuestions, createQuestions, refreshQuestions, renderQuestions } from './questions.ts'

export function register(on: On) {
  const questions = createQuestions()
  let poll: Timer | undefined

  on('session.start', ($, e, next) => {
    poll?.cancel()
    clearQuestions(questions)
    poll = $.clock.every(10_000, () => refreshQuestions($, questions))
    void refreshQuestions($, questions)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const result = await next(e)
    void refreshQuestions($, questions)
    return result
  })

  // /clear and resume keep the process and its timer, without another start.
  on('session.end', ($, e, next) => {
    clearQuestions(questions)
    if (e.reason === 'clear' || e.reason === 'resume') $.ui.invalidate('ui.render')
    else poll?.cancel()
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.id) {
      clearQuestions(questions)
      void refreshQuestions($, questions)
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) =>
    (await renderQuestions($, questions, e.props)) ?? next(e))
}
