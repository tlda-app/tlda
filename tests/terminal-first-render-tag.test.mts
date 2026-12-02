// A terminal's first drawn content is logged with its surface and whether its
// Terminal is fresh: xterm measures every new glyph once per Terminal, and the
// profiles cannot say which terminal paid it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

const logged: { ns: string; data: any }[] = []
;(globalThis as any).__termLogged = logged
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/logger.ts')) return { format: 'module', shortCircuit: true,
    source: 'export const log = { metric: (ns, msg, data) => globalThis.__termLogged.push({ ns, data }) }' }
  return next(url, context)
} })
const { tagTerminalFirstRender } = await import('../src/shapes/terminalFirstRender.ts')

function fakeTerminal() {
  const listeners = { parsed: new Set<() => void>(), render: new Set<() => void>() }
  const on = (set: Set<() => void>) => (fn: () => void) => { set.add(fn); return { dispose: () => set.delete(fn) } }
  return {
    cols: 120, rows: 40,
    onWriteParsed: on(listeners.parsed), onRender: on(listeners.render),
    write: () => { for (const fn of [...listeners.parsed]) fn() },
    render: () => { for (const fn of [...listeners.render]) fn() },
    listeners,
  }
}

test('the first render after content is written is logged once, with surface and freshness', () => {
  logged.length = 0
  const term = fakeTerminal()
  tagTerminalFirstRender(term as never, 'peek-second', true)
  term.render()
  assert.equal(logged.length, 0, 'an empty first render is not the content render')
  term.write()
  term.render()
  term.write()
  term.render()
  assert.equal(logged.length, 1)
  assert.equal(logged[0].ns, 'terminal-first-render')
  assert.deepEqual({ ...logged[0].data, msToRender: 0 }, { surface: 'peek-second', fresh: true, msToRender: 0, cols: 120, rows: 40 })
  assert.equal(term.listeners.parsed.size + term.listeners.render.size, 0, 'it stops listening after the one line')
})

test('disposed before any content, it logs nothing', () => {
  logged.length = 0
  const term = fakeTerminal()
  const tag = tagTerminalFirstRender(term as never, 'shape', true)
  tag.dispose()
  term.write(); term.render()
  assert.equal(logged.length, 0)
})
