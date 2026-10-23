# JetStream semantics spike

Evidence for [the broker plan](../../docs/messaging-broker-plan.md). These
scripts check the delivery semantics the plan relies on against a real
nats-server. They are not product code.

Run them against a throwaway server, never a shared one:

```sh
# a nats-server v2.11+ binary, JetStream on, WebSocket on 8443 without TLS
nats-server -c js.conf
npm install @nats-io/transport-node@3.4.0 @nats-io/jetstream@3.4.0 @nats-io/nats-core@3.4.0
node jetstream-semantics.mjs   # 7 checks, exit 1 on any FAIL
node fifo-counterfactual.mjs   # the stop arrives last in one FIFO queue
```

`js.conf`:

```
listen: 127.0.0.1:4222
jetstream { store_dir: "./jsdata", max_mem: 64MB, max_file: 1GB }
websocket { listen: "127.0.0.1:8443", no_tls: true }
```

Results on 2026-10-23 with nats-server v2.11.9: 7/7 PASS. The stop arrived
at 3ms behind 500 statuses; in the counterfactual it arrived 501st of 501,
after 2.7s.
