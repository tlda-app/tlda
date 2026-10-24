// Fixed, content-free phases for the lazy Markdown response. The existing
// slow-request event retains these; fast requests expose only Server-Timing.
const PHASES = ['before_markdown', 'project', 'columns', 'source', 'macros', 'agent_names', 'render', 'navigation', 'response']

export function markdownResponseTiming(res, now = () => performance.now()) {
  const phases = {}
  let previous = res.locals.requestStartedAtMs ?? now()
  let index = 0
  function mark() {
    if (index >= PHASES.length) return
    const current = now()
    phases[PHASES[index++]] = Math.round(Math.max(0, current - previous) * 10) / 10
    previous = current
    res.locals.markdownPhasesMs = { ...phases }
  }
  function finish() {
    res.set('Server-Timing', Object.entries(phases).map(([phase, ms]) => `md_${phase};dur=${ms}`).join(', '))
  }
  mark()
  return { mark, finish }
}
