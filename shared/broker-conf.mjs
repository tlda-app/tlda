// The message broker's files (docs/messaging-broker.md): a nats-server
// configuration rendered from the shipped config/examples/nats-server.conf, and
// the `broker:` block a tlda server.yaml carries to reach it. Shared by
// `tlda config init` (a machine's own broker) and worktree previews
// (cli/lib/preview-broker.mjs), so both write the same file the same way.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const BROKER_CONF_TEMPLATE = join(import.meta.dirname, '..', 'config', 'examples', 'nats-server.conf')

/**
 * Writes `conf` from `template` with its four placeholders filled, mode 600:
 * it holds the server's broker password. The password must be letters, digits,
 * `-` and `_` (the template quotes it).
 */
export function writeNatsServerConf({ conf, template = BROKER_CONF_TEMPLATE, port, wsPort, storeDir, password }) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(password || ''))) throw new Error('broker password must be letters, digits, - and _')
  writeFileSync(conf, readFileSync(template, 'utf8')
    .replaceAll('@PORT@', String(port)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
    .replaceAll('@STORE_DIR@', storeDir).replaceAll('@SERVER_PASSWORD@', password), { mode: 0o600 })
  return conf
}

/** The server.yaml `broker:` block for a loopback broker on `port`/`wsPort`. */
export function brokerYamlLines({ port, wsPort, maxBytes, maxAge, duplicateWindow, ackWait }) {
  return [
    'broker:',
    `  url: nats://127.0.0.1:${port}`,
    '  user: tlda-server',
    '  passwordEnv: TLDA_BROKER_PASSWORD',
    `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`,
    `  maxBytes: ${maxBytes}`,
    `  maxAge: ${maxAge}`,
    `  duplicateWindow: ${duplicateWindow}`,
    `  ackWait: ${ackWait}`,
  ]
}
