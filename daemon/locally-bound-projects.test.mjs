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
