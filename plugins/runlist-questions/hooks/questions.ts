import type { EngineInterface, RenderElement } from 'claude-code'

type Scope = { session: string, cwd: string }
type Question = {
  id: string, title: string, nextStep: boolean, boxes: number,
  raisedAt: number, machine?: string
}
type Questions = {
  revision: number, scope?: Scope, rows: Question[], stale: boolean
}

export function createQuestions(): Questions {
  return { revision: 0, rows: [], stale: false }
}

export function clearQuestions(state: Questions) {
  state.revision++
  state.scope = undefined
  state.rows = []
  state.stale = false
}

function validSession(value: unknown): value is string {
  return typeof value === 'string' && /^\w[\w-]*$/.test(value)
}

async function currentScope($: EngineInterface): Promise<Scope | undefined> {
  try {
    const cwd = await $.session.root()
    const session = await $.session.id()
    if (validSession(session) && typeof cwd === 'string' && cwd.trim()) return { session, cwd }
  } catch {
    // Without both values even cached rows are unsafe.
  }
}

function matches(a?: Scope, b?: Scope) {
  return a && b && a.session === b.session && a.cwd === b.cwd
}

export function rankQuestions(data: unknown, session: string): Question[] {
  if (!validSession(session)) return []
  const sessionPattern = new RegExp('\\b' + session + '\\b', 'g')
  if (!Array.isArray(data)) throw new Error('Invalid questions response')
  const rows: Question[] = []
  for (const row of data) {
    if (row?.answered === true) continue
    if (row?.answered !== false || !Array.isArray(row.raisedBy) ||
        typeof row.title !== 'string' || typeof row.nextStep !== 'boolean' ||
        !Number.isSafeInteger(row.boxes) || row.boxes < 0) throw new Error('Invalid question')
    if (typeof row.id !== 'string' || !/^[A-Z][A-Z0-9]{1,3}-Q\d+$/.test(row.id)) continue
    // Use only this session's timestamp and label, never the aggregate age.
    let first: { raisedAt: number, machine?: string } | undefined
    for (const mark of row.raisedBy) {
      if (mark?.sessionId !== session) continue
      const raisedAt = Date.parse(mark.raisedAt)
      if (!Number.isFinite(raisedAt)) throw new Error('Invalid question time')
      if (first && first.raisedAt <= raisedAt) continue
      const label = mark.machine
      const machine = typeof label === 'string' && /^[\w-]{1,63}$/.test(label) &&
        label !== session ? label : undefined
      first = { raisedAt, machine }
    }
    if (!first) continue
    const title = row.title.slice(0, 512).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
      .replace(sessionPattern, '[session]')
      .replace(/(?:[A-Za-z]:|~|[.\w-]+)?[/\\]\S+/g, '[path]')
    rows.push({ id: row.id, title, nextStep: row.nextStep, boxes: row.boxes, ...first })
  }
  return rows.sort((a, b) => Number(b.nextStep) - Number(a.nextStep) ||
    b.boxes - a.boxes || a.raisedAt - b.raisedAt || a.id.localeCompare(b.id))
}

export async function refreshQuestions($: EngineInterface, state: Questions) {
  const revision = ++state.revision
  const scope = await currentScope($)
  if (revision !== state.revision) return
  const hadRows = state.rows.length > 0
  if (!matches(scope, state.scope)) {
    state.rows = []
    state.stale = false
    state.scope = scope
  }
  if (scope) {
    let rows: Question[] | undefined
    try {
      const result = await $.process.run(
        ['runlist', 'questions', '--raised', '--session', scope.session, '--json'],
        { cwd: scope.cwd, timeoutMs: 5000 })
      if (result.exitCode === 0 && !result.isStdoutTruncated) {
        rows = rankQuestions(JSON.parse(result.stdout), scope.session)
      }
    } catch {
      // Missing CLI, timeout, invalid output. Never surface process diagnostics.
    }
    const live = await currentScope($)
    if (revision !== state.revision) return
    if (!matches(scope, live)) {
      clearQuestions(state)
    } else {
      if (rows) state.rows = rows
      state.stale = !rows
    }
  }
  if (hadRows || state.rows.length) $.ui.invalidate('ui.render')
}

function age(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return minutes + 'm'
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h'
  return Math.floor(minutes / 1440) + 'd'
}

function truncate(text: string, width: number) {
  const chars = Array.from(text)
  return chars.length > width ? chars.slice(0, width - 1).join('') + '…' : text
}

export async function renderQuestions(
  $: EngineInterface, state: Questions, props: { hasSurvey: boolean, bodyColumns?: number },
  above: RenderElement | null = null,
): Promise<RenderElement | null> {
  if (props.hasSurvey) return null
  if (!state.rows.length) return above
  try {
    const scope = state.scope
    const now = await $.clock.now()
    const live = await currentScope($)
    if (scope !== state.scope) return above
    if (!matches(scope, live)) {
      clearQuestions(state)
      return above
    }
    const width = Math.max(1, props.bodyColumns ?? 80)
    // Reserve room for impact and age. The surface handles wide glyphs.
    const line = (text: string): RenderElement => ({
      type: 'Text', props: { dimColor: true, wrap: 'truncate-end' },
      children: [truncate(text, width)],
    })
    const lines = state.rows.slice(0, 3).map(q => {
      const unlocks = [q.nextStep && 'next step', q.boxes && (q.boxes + (q.boxes === 1 ? ' box' : ' boxes'))]
        .filter(Boolean).join(' + ') || 'no linked steps'
      let detail = ' · ' + unlocks + ' · ' + age(now - q.raisedAt)
      if (q.machine && width >= q.id.length + detail.length + q.machine.length + 16) {
        detail += ' · ' + q.machine
      }
      const room = Math.max(4, width - q.id.length - detail.length - 1)
      return line(q.id + ' ' + truncate(q.title, room) + detail)
    })
    if (state.rows.length > 3) lines.push(line('+' + (state.rows.length - 3) + ' more · runlist questions --raised'))
    if (state.stale) lines.push(line('Runlist questions may be out of date'))
    if (above) lines.unshift(above)
    return { type: 'Box', props: { flexDirection: 'column' }, children: lines }
  } catch {
    return above
  }
}
