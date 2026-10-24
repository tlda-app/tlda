import assert from 'node:assert/strict'
import test from 'node:test'

test('completed timers are released and periodic reports continue after the ring fills', async () => {
  const callbacks: Array<() => void> = []
  const uploads: Blob[] = []
  Object.assign(globalThis, {
    window: {
      location: { search: '?perf=1', href: 'https://example.test/?perf=1' },
      addEventListener() {},
      setTimeout(callback: () => void) { callbacks.push(callback); return callbacks.length },
    },
    localStorage: { getItem() { return null } },
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    userAgent: 'synthetic', sendBeacon(_url: string, body: Blob) { uploads.push(body); return true },
  } })
  const { probe } = await import('../src/perf-probe.ts')
  const outer = probe.start('svg', 'svg-inject')
  for (let i = 0; i < 10_000; i++) probe.stop(probe.start('chat', 'chat-sort'))
  // Inspect retained state, not heap timing: GC scheduling must not decide this test.
  const timers = (probe as unknown as { frameTimers: Map<number, unknown> | unknown[] }).frameTimers
  assert.equal(timers instanceof Map ? timers.size : timers.length, 1)
  probe.stop(outer)
  probe.record('chat', 'chat-after-outer', 1)
  probe.stop(outer)
  assert.equal(probe.dump().at(-1)?.label, 'chat-after-outer', 'a stale timer cannot record twice')
  assert.equal(probe.dump().length, 200)
  callbacks.shift()!()
  assert.equal(uploads.length, 1)
  probe.record('chat', 'chat-after-full', 123)
  callbacks.shift()!()
  assert.equal(uploads.length, 2, 'new measurements still upload at capacity')
  assert.match(await uploads[1].text(), /chat-after-full/)
  probe.clear()
})
