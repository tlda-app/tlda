// A daemon for wire tests: the real daemon transport (daemon/broker-transport.mjs).
//
// `openDaemonSocket` gives the test the daemon's end as an emitter: every frame
// from the server is a 'message' event carrying its JSON text, and `send`
// takes a message object or its JSON text. `openBrokerDaemon` additionally
// says hello, waits for the welcome, and records and answers every RPC with
// `reply(message)` (default `{ ok: true }`).
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { createDaemonBrokerTransport } from '../../../daemon/broker-transport.mjs'

const quiet = { log() {}, info() {}, warn() {}, error() {} }

export async function openDaemonSocket({ brokerHttpUrl, token = null, dir, machineId = 'mini', envName = 'testing', bootId = null, installPath = null }) {
  const socket = new EventEmitter()
  socket._testMessages = []
  socket.on('message', raw => socket._testMessages.push(JSON.parse(String(raw))))
  const transport = createDaemonBrokerTransport({
    serverUrl: brokerHttpUrl,
    token,
    daemonKey: `${machineId}:${envName}`,
    bufferFile: join(dir, `broker-daemon-${machineId}-${envName}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`),
    log: quiet,
    bootId,
    installPath,
    onFrame: msg => socket.emit('message', JSON.stringify(msg)),
    onConnected: ({ reconnect }) => { if (reconnect) socket.emit('reconnected') },
  })
  socket.transport = transport
  socket.send = data => transport.send(typeof data === 'string' ? JSON.parse(data) : data)
  socket.close = () => transport.close()
  await transport.start()
  return socket
}

/** Says hello as `machineId` and resolves with the welcome. */
export function helloAndWelcome(socket, { machineId, envName, timeoutMs = 30_000, ...extra }) {
  const welcome = new Promise((resolve, reject) => {
    const existing = socket._testMessages.find(m => m.type === 'daemon-welcome')
    if (existing) { resolve(existing); return }
    const timer = setTimeout(() => reject(new Error(`no daemon-welcome within ${timeoutMs}ms; frames seen: ${JSON.stringify(socket._testMessages.map(m => m.type))}`)), timeoutMs)
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.type !== 'daemon-welcome') return
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(message)
    }
    socket.on('message', onMessage)
  })
  const hello = {
    type: 'daemon-hello', machine_id: machineId, env_name: envName,
    boot_id: Date.now(), install_path: process.cwd(), hostname: `${machineId}.local`, version: 'test', ...extra,
  }
  // As the real daemon does: a server that missed the hello (it started after
  // it) asks for another, and every reconnect says it again.
  socket.on('message', raw => { if (JSON.parse(String(raw)).type === 'daemon-hello-please') socket.send(hello) })
  socket.on('reconnected', () => socket.send(hello))
  socket.send(hello)
  return welcome
}

export async function openBrokerDaemon({ brokerHttpUrl, token = null, dir, machineId = 'mini', envName = 'testing', rpcs = [], reply = () => ({ ok: true }), timeoutMs = 30_000 }) {
  const socket = await openDaemonSocket({ brokerHttpUrl, token, dir, machineId, envName })
  socket.on('message', raw => {
    const msg = JSON.parse(String(raw))
    if (msg.type !== 'rpc') return
    rpcs.push({ op: msg.op, params: msg })
    // `reply` may answer later (a promise), as a slow handler does.
    void Promise.resolve(reply(msg)).then(result => socket.send({ type: 'rpc-reply', id: msg.id, operation_id: `rpc-reply:${msg.id}`, result: result || { ok: true } }))
  })
  await helloAndWelcome(socket, { machineId, envName, timeoutMs })
  return { transport: socket.transport, socket, rpcs, close: () => socket.close() }
}
