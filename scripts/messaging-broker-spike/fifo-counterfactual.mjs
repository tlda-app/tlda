// Counterfactual for "stop not behind status backlog": one FIFO stream and one
// consumer, statuses kept (no per-subject collapse) - the shape of a single
// oldest-first outbox. The stop should arrive only after the backlog.
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, AckPolicy } from '@nats-io/jetstream'
const nc = await connect({ servers: '127.0.0.1:4222' }); const jsm = await jetstreamManager(nc)
await jsm.streams.delete('FIFO').catch(() => {})
await jsm.streams.add({ name: 'FIFO', subjects: ['fifo.>'], storage: 'file' })
await jsm.consumers.add('FIFO', { durable_name: 'one', ack_policy: AckPolicy.Explicit })
const js = jetstream(nc)
for (let i = 0; i < 500; i++) await js.publish('fifo.a1', `status ${i}`)
await js.publish('fifo.a1', 'STOP')
const it = await (await js.consumers.get('FIFO', 'one')).consume()
let n = 0; const t0 = Date.now()
for await (const m of it) { n++; await new Promise(r => setTimeout(r, 5)); m.ack(); if (m.string() === 'STOP') { console.log(`FIFO: STOP was message ${n} of ${n}, after ${Date.now() - t0}ms of status handling`); break } }
await nc.close()
