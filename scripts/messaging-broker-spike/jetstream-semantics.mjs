// JetStream fit spike: the semantics a tlda replacement would rely on, each
// checked against a real nats-server (sandbox, 127.0.0.1). Prints PASS/FAIL.
import { connect } from '@nats-io/transport-node'
import { wsconnect } from '@nats-io/nats-core'
import { jetstream, jetstreamManager, AckPolicy, DeliverPolicy } from '@nats-io/jetstream'

const results = []
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`) }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const AGENT = 'a1'

const admin = await connect({ servers: '127.0.0.1:4222' })
const jsm = await jetstreamManager(admin)
for (const s of ['AGENT', 'STATUS']) await jsm.streams.delete(s).catch(() => {})
// Distinct user requests and control: every message kept.
await jsm.streams.add({ name: 'AGENT', subjects: ['agent.>'], storage: 'file', duplicate_window: 120e9 })
// Status: only the latest per source survives (supersession is the stream's job).
await jsm.streams.add({ name: 'STATUS', subjects: ['status.>'], storage: 'file', max_msgs_per_subject: 1 })
const consumer = (stream, name, filter) => jsm.consumers.add(stream, {
  durable_name: name, filter_subject: filter, ack_policy: AckPolicy.Explicit,
  deliver_policy: DeliverPolicy.All, ack_wait: 2e9, max_deliver: 20,
})
await consumer('AGENT', `${AGENT}-req`, `agent.${AGENT}.req`)
await consumer('AGENT', `${AGENT}-ctl`, `agent.${AGENT}.ctl`)
await consumer('STATUS', `${AGENT}-status`, `status.${AGENT}.>`)
const js = jetstream(admin)

// A. Offline enqueue, reconnect without any fetch call.
for (let i = 0; i < 5; i++) await js.publish(`agent.${AGENT}.req`, `request ${i}`, { msgID: `req-${i}` })
{
  const nc = await connect({ servers: '127.0.0.1:4222' })
  const c = await jetstream(nc).consumers.get('AGENT', `${AGENT}-req`)
  const got = []
  const it = await c.consume()
  for await (const m of it) { got.push(m.string()); m.ack(); if (got.length === 5) break }
  check('offline enqueue -> delivered on connect', got.join('|') === 'request 0|request 1|request 2|request 3|request 4', got.join('|'))
  await nc.close()
}

// B. Received but not acked (crash) -> redelivered; acked -> not.
await js.publish(`agent.${AGENT}.req`, 'acked', { msgID: 'b-acked' })
await js.publish(`agent.${AGENT}.req`, 'crash-before-ack', { msgID: 'b-crash' })
{
  const nc = await connect({ servers: '127.0.0.1:4222' })
  const c = await jetstream(nc).consumers.get('AGENT', `${AGENT}-req`)
  const it = await c.consume()
  for await (const m of it) { if (m.string() === 'acked') m.ack(); else break }
  await nc.close() // crash: the second message was never acked
}
await sleep(2500) // past ack_wait
{
  const nc = await connect({ servers: '127.0.0.1:4222' })
  const c = await jetstream(nc).consumers.get('AGENT', `${AGENT}-req`)
  const it = await c.consume()
  const got = []
  const t = setTimeout(() => it.stop(), 1500)
  for await (const m of it) { got.push(`${m.string()}#${m.info.deliveryCount}`); m.ack() }
  clearTimeout(t)
  check('unacked redelivered after crash, acked not', got.length === 1 && got[0] === 'crash-before-ack#2', got.join('|'))
  await nc.close()
}

// C. Publisher retry with the same id is stored once (idempotent accept).
const p1 = await js.publish(`agent.${AGENT}.req`, 'retry', { msgID: 'c-same' })
const p2 = await js.publish(`agent.${AGENT}.req`, 'retry', { msgID: 'c-same' })
check('duplicate publish deduplicated by id', p2.duplicate === true && p1.seq === p2.seq, `first seq ${p1.seq}, second duplicate=${p2.duplicate}`)
{ // drain it so later checks start clean
  const c = await js.consumers.get('AGENT', `${AGENT}-req`)
  const m = await c.next({ expires: 1000 }); m?.ack()
}

// D. 500 statuses then a stop: stop is not behind the backlog, and statuses
// collapse to the latest per source. Distinct requests are all kept.
for (let i = 0; i < 500; i++) await js.publish(`status.${AGENT}.build`, `status ${i}`)
for (let i = 0; i < 3; i++) await js.publish(`agent.${AGENT}.req`, `user request ${i}`, { msgID: `d-req-${i}` })
await js.publish(`agent.${AGENT}.ctl`, 'STOP', { msgID: 'd-stop' })
{
  const nc = await connect({ servers: '127.0.0.1:4222' })
  const j = jetstream(nc)
  const order = []
  const t0 = Date.now()
  const ctl = await (await j.consumers.get('AGENT', `${AGENT}-ctl`)).consume()
  const st = await (await j.consumers.get('STATUS', `${AGENT}-status`)).consume()
  const rq = await (await j.consumers.get('AGENT', `${AGENT}-req`)).consume()
  const run = async (it, label, delay) => { for await (const m of it) { order.push(`${label}:${m.string()}@${Date.now() - t0}ms`); if (delay) await sleep(delay); m.ack() } }
  run(ctl, 'ctl'); run(st, 'status', 50); run(rq, 'req', 50)
  await sleep(1500); ctl.stop(); st.stop(); rq.stop()
  const statuses = order.filter(o => o.startsWith('status'))
  const stop = order.find(o => o.startsWith('ctl'))
  const reqs = order.filter(o => o.startsWith('req'))
  check('stop not behind status backlog', !!stop && parseInt(stop.split('@')[1]) < 200, stop)
  check('statuses collapse to latest per source', statuses.length === 1 && statuses[0].includes('status 499'), `${statuses.length} delivered: ${statuses[0]}`)
  check('distinct user requests all kept', reqs.length === 3, reqs.map(r => r.split('@')[0]).join('|'))
  await nc.close()
}

// E. A client over WebSocket (what an MCP behind HTTPS would use): no broker on the client.
{
  const nc = await wsconnect({ servers: 'ws://127.0.0.1:8443' })
  await jetstream(admin).publish(`agent.${AGENT}.req`, 'over websocket', { msgID: 'e-ws' })
  const c = await jetstream(nc).consumers.get('AGENT', `${AGENT}-req`)
  const m = await c.next({ expires: 2000 })
  check('websocket client consumes durably', m?.string() === 'over websocket', m?.string())
  m?.ack()
  await nc.close()
}

await admin.close()
console.log(`\n${results.filter(Boolean).length}/${results.length} PASS`)
process.exit(results.every(Boolean) ? 0 : 1)
