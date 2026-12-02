import type { Terminal } from 'xterm'
import { log } from '../logger'

/**
 * One client-log line (`terminal-first-render`) when a terminal first draws
 * written content: which surface it is, and whether its Terminal is fresh.
 *
 * xterm's DOM renderer measures every new glyph once per Terminal instance
 * (a forced layout per glyph, ~390 for a Claude Code screen), and in Skip's
 * browser profiles that work ran with no app frame on the stack, so the
 * profile cannot say which terminal paid it. This line can: a fresh Terminal
 * pays the measuring, a reused one does not.
 *
 * `msToRender` runs from the first parsed write to the render after it, so it
 * includes the wait for that frame.
 */
export function tagTerminalFirstRender(term: Terminal, surface: string, fresh: boolean): { dispose: () => void } {
  let wroteAt: number | null = null
  const parsed = term.onWriteParsed(() => { if (wroteAt === null) wroteAt = performance.now() })
  const rendered = term.onRender(() => {
    if (wroteAt === null) return
    log.metric('terminal-first-render', `${surface} terminal drew its first content`, {
      surface, fresh, msToRender: Math.round(performance.now() - wroteAt), cols: term.cols, rows: term.rows,
    })
    dispose()
  })
  const dispose = () => { parsed.dispose(); rendered.dispose() }
  return { dispose }
}
