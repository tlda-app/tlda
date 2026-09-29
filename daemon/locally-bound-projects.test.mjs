import test from 'node:test'
import assert from 'node:assert/strict'
import { loadLocallyBoundProjects } from './locally-bound-projects.mjs'

test('a failed metadata GET omits the project and warns both locally and to the server', async () => {
  const warnings = []
  const sent = []
  const loaded = await loadLocallyBoundProjects({
    boundProjectNames: () => ['good', 'sick'],
    fetchProject: async name => {
      if (name === 'sick') throw new Error('GET /api/projects/sick failed (502)')
      return { name, mainFile: 'main.tex' }
    },
    sendWarning: message => sent.push(message),
    log: { warn(value) { warnings.push(String(value)) } },
  })
  assert.deepEqual(loaded, [{ name: 'good', mainFile: 'main.tex' }])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Linked project metadata is unavailable for sick: GET \/api\/projects\/sick failed \(502\)/)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].warning, 'linked-project-metadata-unavailable')
  assert.equal(sent[0].project, 'sick')
})

test('a hung GET times out instead of stalling the welcome', async () => {
  const warnings = []
  const loaded = await loadLocallyBoundProjects({
    boundProjectNames: () => ['hung', 'ok'],
    fetchProject: (name, { signal } = {}) => {
      if (name === 'ok') return Promise.resolve({ name })
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
    sendWarning: () => {},
    log: { warn(value) { warnings.push(String(value)) } },
    timeoutMs: 50,
    concurrency: 2,
  })
  assert.deepEqual(loaded, [{ name: 'ok' }])
  assert.match(warnings.join('\n'), /Linked project metadata is unavailable for hung: timed out after 50ms/)
})

test('requests run bounded and results keep binding order', async () => {
  let inflight = 0
  let peak = 0
  const loaded = await loadLocallyBoundProjects({
    boundProjectNames: () => ['a', 'b', 'c', 'd', 'e'],
    fetchProject: async name => {
      inflight += 1
      peak = Math.max(peak, inflight)
      // Resolve out of order: later names answer first.
      await new Promise(resolve => setTimeout(resolve, name < 'c' ? 30 : 5))
      inflight -= 1
      return { name }
    },
    sendWarning: () => {},
    log: { warn() {} },
    timeoutMs: 5000,
    concurrency: 2,
  })
  assert.deepEqual(loaded.map(item => item.name), ['a', 'b', 'c', 'd', 'e'])
  assert.ok(peak <= 2, `peak inflight ${peak} exceeds concurrency 2`)
  assert.equal(peak, 2)
})
