// A daemon for wire tests: the real daemon transport (daemon/broker-transport.mjs)
// with a hello, the welcome awaited, and every RPC the server sends recorded and
// answered with `reply(message)` (default `{ ok: true }`).
import { join } from 'node:path'
import { createDaemonBrokerTransport } from '../../../daemon/broker-transport.mjs'

const quiet = { log() {}, info() {}, warn() {}, error() {} }

export async function openBrokerDaemon({ brokerHttpUrl, token = null, dir, machineId = 'mini', envName = 'testing', rpcs = [], reply = () => ({ ok: true }), timeoutMs = 30_000 }) {
  let welcomed
  const welcome = new Promise(resolve => { welcomed = resolve })
  const transport = createDaemonBrokerTransport({
    serverUrl: brokerHttpUrl,
    token,
    daemonKey: `${machineId}:${envName}`,
    bufferFile: join(dir, `broker-daemon-${machineId}-${envName}-${Date.now()}.sqlite`),
    log: quiet,
    onFrame: msg => {
      if (msg.type === 'daemon-welcome') { welcomed(msg); return }
      if (msg.type !== 'rpc') return
      rpcs.push({ op: msg.op, params: msg })
      transport.send({ type: 'rpc-reply', id: msg.id, operation_id: `rpc-reply:${msg.id}`, result: reply(msg) || { ok: true } })
    },
    onConnected: () => transport.send({
      type: 'daemon-hello', machine_id: machineId, env_name: envName,
      boot_id: Date.now(), install_path: dir, hostname: `${machineId}.local`, version: 'test',
    }),
  })
  await transport.start()
  const timer = new Promise((_, reject) => setTimeout(() => reject(new Error(`no daemon-welcome within ${timeoutMs}ms`)), timeoutMs).unref?.())
  await Promise.race([welcome, timer])
  return { transport, rpcs, close: () => transport.close() }
}
