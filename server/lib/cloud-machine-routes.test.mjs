import test from 'node:test'
import assert from 'node:assert/strict'
import { createCloudMachineRoutes } from './cloud-machine-routes.mjs'

const routes = createCloudMachineRoutes(() => ({ 'claude-cloud-example': { launch: {} } }))

test('an operation addressed to a cloud machine is refused at once, with the reason', () => {
  assert.throws(() => routes.refuseCloudMachineRpc('claude-cloud-example:cloud', 'kill-session'),
    /claude-cloud-example:cloud is a cloud machine and runs no daemon, so kill-session has nothing to run it/)
  assert.doesNotThrow(() => routes.refuseCloudMachineRpc('mini:testing', 'kill-session'))
})

test('a cloud seat is a joined cloud session on a configured cloud machine', () => {
  assert.equal(routes.isCloudSeat({ metadata: { cloud_session_id: 'session_1', cloud_machine: 'claude-cloud-example' } }), true)
  assert.equal(routes.isCloudSeat({ metadata: { cloud_session_id: 'session_1', cloud_machine: 'retired-machine' } }), false)
  assert.equal(routes.isCloudSeat({ metadata: {} }), false)
})
