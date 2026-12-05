// `join.mjs --check`: the SessionStart hook's line saying whether this session
// can join, so a failure is not only Claude Code's "Connection closed".
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { checkJoin } from './join.mjs'

const session = 'session_01AbCdEfGhIjKlMnOpQrStUv'
const cloud = { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: session, TLDA_FLEET_SERVER: 'https://tlda.example-tailnet.ts.net' }

test('an accepted machine names the server, the machine and the identity, and asks only that server', async () => {
  const asked = []
  const register = { wsCloudIdentity: async (sessionId, machine, { api }) => { asked.push({ sessionId, machine, api }); return { fleetId: 'fleet:abc', joined: false } } }
  assert.equal(await checkJoin({ env: cloud, register }),
    'tlda join: https://tlda.example-tailnet.ts.net accepts cloud machine claude-cloud; this session will join as fleet:abc')
  assert.deepEqual(asked, [{ sessionId: session, machine: 'claude-cloud', api: 'https://tlda.example-tailnet.ts.net' }])
  const joined = { wsCloudIdentity: async () => ({ fleetId: 'fleet:abc', joined: true }) }
  assert.match(await checkJoin({ env: cloud, register: joined }), /this session joined as fleet:abc$/)
})

test('a machine name the server does not accept is said with the server\'s own reason', async () => {
  const register = { wsCloudIdentity: async () => { throw new Error('"claude-cloud" is not a configured cloud machine (server.yaml cloudMachines: none)') } }
  assert.equal(await checkJoin({ env: cloud, register }),
    'tlda join: cannot join https://tlda.example-tailnet.ts.net as cloud machine claude-cloud: "claude-cloud" is not a configured cloud machine (server.yaml cloudMachines: none)')
})

test('settings join.mjs refuses, and a server it cannot find, are said without asking anyone', async () => {
  const register = { wsCloudIdentity: async () => assert.fail('not asked') }
  assert.match(await checkJoin({ env: { ...cloud, TLDA_CLOUD_MACHINE: 'Not A Name' }, register }), /^tlda join: cannot join the fleet: missing or invalid TLDA_CLOUD_MACHINE/)
  const { TLDA_FLEET_SERVER, ...unpinned } = cloud
  assert.equal(await checkJoin({ env: unpinned, register, resolve: async () => { throw new Error('no tlda server found on the tailnet at 01:02:03Z. Seen: 0 peers, 0 online') } }),
    'tlda join: cannot join: no tlda server found on the tailnet at 01:02:03Z. Seen: 0 peers, 0 online')
})

test('as a command it prints one line and exits 0, through the real register module', async () => {
  // A port with nothing listening: the real cloud-identity request fails.
  const server = createServer(); await new Promise(done => server.listen(0, '127.0.0.1', done))
  const port = server.address().port; await new Promise(done => server.close(done))
  const run = env => spawnSync(process.execPath, [join(import.meta.dirname, 'join.mjs'), '--check'], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8', timeout: 30_000 })
  const refused = run({ ...cloud, TLDA_FLEET_SERVER: `http://127.0.0.1:${port}` })
  assert.equal(refused.status, 0, refused.stderr)
  assert.match(refused.stdout, new RegExp(`^tlda join: cannot join http://127\\.0\\.0\\.1:${port} as cloud machine claude-cloud: .+\\n$`))
  const outside = run({})
  assert.equal(outside.status, 0)
  assert.match(outside.stdout, /^tlda join: cannot join the fleet: missing or invalid CLAUDE_CODE_REMOTE=true/)
})
