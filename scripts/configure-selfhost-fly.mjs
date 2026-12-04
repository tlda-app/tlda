#!/usr/bin/env node
/**
 * configure-selfhost-fly.mjs — idempotently configures a self-hosted Fly +
 * Tailscale instance's daemon.yaml on its persistent volume.
 *
 * - Keeps `local` as the server's active environment pointing at the tailnet
 *   HTTPS origin (`https://<machine>.<tailnet>.ts.net`), so `window.__TLDA_CONFIG__`
 *   served to browsers always carries the reachable HTTPS/WSS origin (and any
 *   optional `TLDA_TLDRAW_LICENSE_KEY`).
 * - Adds a `loopback` environment pointing at `http://127.0.0.1:<port>` for the
 *   in-container daemon under Tailscale userspace-networking.
 * - Sets `machineId` when still at the default or unset.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'

export function normalizeFrontendBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const url = new URL(raw.trim())
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`TLDA_FRONTEND_URL must be an HTTPS base URL without credentials, query, or fragment (got ${raw})`)
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function configureSelfhostDaemonYaml({
  configDir,
  publicOrigin,
  port = 5176,
  machineId = 'tlda-fly',
  licenseKey = null,
  frontendUrl = null,
  brokerPort = null,
  brokerWsPort = null,
}) {
  const daemonPath = join(configDir, 'daemon.yaml')
  const doc = parseDocument(readFileSync(daemonPath, 'utf8'))
  const normalizedOrigin = String(publicOrigin || `http://127.0.0.1:${port}`).replace(/\/+$/, '')
  const loopbackOrigin = `http://127.0.0.1:${port}`

  if (machineId) {
    doc.set('machineId', String(machineId))
  }
  doc.setIn(['environments', 'default'], 'local')
  doc.setIn(['environments', 'values', 'local', 'database'], normalizedOrigin)
  doc.setIn(['environments', 'values', 'local', 'store'], normalizedOrigin)
  if (licenseKey !== null && licenseKey !== undefined) {
    doc.setIn(['environments', 'values', 'local', 'licenseKey'], String(licenseKey))
  } else if (doc.getIn(['environments', 'values', 'local', 'licenseKey']) === undefined) {
    doc.setIn(['environments', 'values', 'local', 'licenseKey'], '')
  }

  doc.setIn(['environments', 'values', 'loopback', 'database'], loopbackOrigin)
  doc.setIn(['environments', 'values', 'loopback', 'store'], loopbackOrigin)
  doc.setIn(['environments', 'values', 'loopback', 'licenseKey'], '')

  writeFileSync(daemonPath, doc.toString(), 'utf8')

  const normalizedFrontend = normalizeFrontendBaseUrl(frontendUrl)
  if (normalizedFrontend || (brokerPort && brokerWsPort)) {
    const serverPath = join(configDir, 'server.yaml')
    const sdoc = parseDocument(readFileSync(serverPath, 'utf8'))
    if (normalizedFrontend) {
      const existing = sdoc.get('classroomReaderUrls')
      const list = Array.isArray(existing?.toJSON?.())
        ? existing.toJSON()
        : Array.isArray(existing) ? existing : []
      if (!list.includes(normalizedFrontend)) {
        sdoc.set('classroomReaderUrls', [...list, normalizedFrontend])
      }
    }
    if (brokerPort && brokerWsPort) {
      sdoc.setIn(['broker', 'url'], `nats://127.0.0.1:${brokerPort}`)
      sdoc.setIn(['broker', 'clientWebsocketUrl'], `ws://127.0.0.1:${brokerWsPort}`)
    }
    writeFileSync(serverPath, sdoc.toString(), 'utf8')
  }

  if (brokerPort && brokerWsPort) {
    const confPath = join(configDir, 'broker', 'nats-server.conf')
    let conf = readFileSync(confPath, 'utf8')
    conf = conf.replace(/^(listen:\s*127\.0\.0\.1:)\d+/m, `$1${brokerPort}`)
    conf = conf.replace(/(websocket\s*\{[\s\S]*?listen:\s*127\.0\.0\.1:)\d+/, `$1${brokerWsPort}`)
    writeFileSync(confPath, conf, { mode: 0o600 })
  }

  return {
    daemonPath,
    publicOrigin: normalizedOrigin,
    loopbackOrigin,
    frontendUrl: normalizedFrontend,
    machineId: String(machineId),
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const configDir = process.env.TLDA_CONFIG_DIR
  if (!configDir) {
    console.error('[selfhost] TLDA_CONFIG_DIR is required')
    process.exit(1)
  }
  const result = configureSelfhostDaemonYaml({
    configDir,
    publicOrigin: process.env.TLDA_PUBLIC_ORIGIN || `http://127.0.0.1:${process.env.PORT || 5176}`,
    port: Number(process.env.PORT || 5176),
    machineId: process.env.TLDA_MACHINE_ID || process.env.TS_HOSTNAME || 'tlda-fly',
    licenseKey: Object.prototype.hasOwnProperty.call(process.env, 'TLDA_TLDRAW_LICENSE_KEY')
      ? process.env.TLDA_TLDRAW_LICENSE_KEY
      : null,
    frontendUrl: process.env.TLDA_FRONTEND_URL || null,
    brokerPort: process.env.TLDA_BROKER_PORT ? Number(process.env.TLDA_BROKER_PORT) : null,
    brokerWsPort: process.env.TLDA_BROKER_WS_PORT ? Number(process.env.TLDA_BROKER_WS_PORT) : null,
  })
  const extra = result.frontendUrl ? `, frontend=${result.frontendUrl}` : ''
  console.log(`[selfhost] configured ${result.daemonPath} (public=${result.publicOrigin}, loopback=${result.loopbackOrigin}${extra})`)
}
