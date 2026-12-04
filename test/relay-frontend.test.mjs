import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  RELAY_SERVER_STORAGE_KEY,
  normalizeRelayServerOrigin,
  resolveRelayConfig,
  rewriteRelayFetchUrl,
} from '../src/relayConfig.ts'
import { renderRelayIndexHtml } from '../bin/build-relay-frontend.mjs'
import { configureSelfhostDaemonYaml } from '../scripts/configure-selfhost-fly.mjs'
import { classroomReaderCors } from '../server/lib/classroom-reader-session.mjs'

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)) },
    dump: () => Object.fromEntries(map.entries()),
  }
}

const BASE_CONFIG = {
  name: 'relay',
  database: { http: 'https://default.example', ws: 'wss://default.example' },
  store: { http: 'https://default.example', ws: 'wss://default.example' },
  licenseKey: 'tldraw-domain-key',
  pages: 'store',
  basePath: '/tlda/',
}

test('normalizeRelayServerOrigin accepts HTTPS origins and loopback HTTP, rejects unsafe inputs', () => {
  assert.equal(normalizeRelayServerOrigin('https://alice.example.com/'), 'https://alice.example.com')
  assert.equal(normalizeRelayServerOrigin('https://alice.example.com:8443'), 'https://alice.example.com:8443')
  assert.equal(normalizeRelayServerOrigin('http://127.0.0.1:5176/'), 'http://127.0.0.1:5176')
  assert.equal(normalizeRelayServerOrigin('http://localhost:5176'), 'http://localhost:5176')

  assert.equal(normalizeRelayServerOrigin('http://alice.example.com'), null)
  assert.equal(normalizeRelayServerOrigin('javascript:alert(1)'), null)
  assert.equal(normalizeRelayServerOrigin('https://user:pass@alice.example.com'), null)
  assert.equal(normalizeRelayServerOrigin('https://alice.example.com/subpath'), null)
  assert.equal(normalizeRelayServerOrigin('https://alice.example.com?foo=1'), null)
  assert.equal(normalizeRelayServerOrigin(''), null)
})

test('resolveRelayConfig is a strict no-op unless allowServerParam is enabled', () => {
  const storage = memoryStorage()
  const resolved = resolveRelayConfig(BASE_CONFIG, {
    search: '?server=https://attacker.example',
    storage,
  })
  assert.equal(resolved, BASE_CONFIG)
  assert.equal(resolved.database.http, 'https://default.example')
  assert.deepEqual(storage.dump(), {})
})

test('resolveRelayConfig overrides and persists ?server=, then restores from storage on later loads', () => {
  const storage = memoryStorage()
  const relayCfg = { ...BASE_CONFIG, allowServerParam: true }

  const first = resolveRelayConfig(relayCfg, {
    search: '?server=https://box.example.com/&project=paper-1',
    storage,
  })
  assert.equal(first.database.http, 'https://box.example.com')
  assert.equal(first.database.ws, 'wss://box.example.com')
  assert.equal(first.store.http, 'https://box.example.com')
  assert.equal(first.store.ws, 'wss://box.example.com')
  assert.equal(first.licenseKey, 'tldraw-domain-key')
  assert.equal(storage.getItem(RELAY_SERVER_STORAGE_KEY), 'https://box.example.com')

  // Subsequent navigation without ?server= keeps the saved backend
  const second = resolveRelayConfig(relayCfg, {
    search: '?project=paper-2',
    storage,
  })
  assert.equal(second.database.http, 'https://box.example.com')
  assert.equal(second.store.ws, 'wss://box.example.com')

  // Invalid ?server= throws loudly instead of silently falling back
  assert.throws(
    () => resolveRelayConfig(relayCfg, { search: '?server=http://insecure.example.com', storage }),
    /invalid \?server=/,
  )
})

test('rewriteRelayFetchUrl routes root-relative /api, /uploads, /docs to selected backend only on relay shells', () => {
  const opts = {
    allowServerParam: true,
    pageOrigin: 'https://static-host.example',
    databaseHttp: 'https://backend.example',
    storeHttp: 'https://backend.example',
  }
  assert.equal(rewriteRelayFetchUrl('/api/projects?foo=1', opts), 'https://backend.example/api/projects?foo=1')
  assert.equal(rewriteRelayFetchUrl('/uploads/img.png', opts), 'https://backend.example/uploads/img.png')
  assert.equal(rewriteRelayFetchUrl('/docs/my-paper/page-1.svg', opts), 'https://backend.example/docs/my-paper/page-1.svg')
  assert.equal(rewriteRelayFetchUrl('/tlda/assets/app.js', opts), null)
  assert.equal(rewriteRelayFetchUrl('https://other.example/api/projects', opts), null)
  assert.equal(rewriteRelayFetchUrl('/api/projects', { ...opts, allowServerParam: false }), null)
})

test('configureSelfhostDaemonYaml records TLDA_FRONTEND_URL into server.yaml classroomReaderUrls idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-selfhost-relay-'))
  try {
    writeFileSync(
      join(dir, 'daemon.yaml'),
      'machineId: old\nenvironments:\n  default: local\n  values:\n    local:\n      database: http://localhost:5176\n      store: http://localhost:5176\n      licenseKey: ""\n',
      'utf8',
    )
    writeFileSync(join(dir, 'server.yaml'), 'broker:\n  url: nats://127.0.0.1:4222\n', 'utf8')

    configureSelfhostDaemonYaml({
      configDir: dir,
      publicOrigin: 'https://tlda.example.com',
      frontendUrl: 'https://static-host.example/tlda',
    })
    configureSelfhostDaemonYaml({
      configDir: dir,
      publicOrigin: 'https://tlda.example.com',
      frontendUrl: 'https://static-host.example/tlda/',
    })

    const serverCfg = parseYaml(readFileSync(join(dir, 'server.yaml'), 'utf8'))
    assert.deepEqual(serverCfg.classroomReaderUrls, ['https://static-host.example/tlda/'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('classroomReaderCors allows Authorization and x-filename headers and Private Network Access preflight', () => {
  const mw = classroomReaderCors(['https://static-host.example/tlda/'])
  const headers = {}
  const res = {
    code: 200,
    set(k, v) { headers[k] = v },
    vary() {},
    sendStatus(code) { this.code = code },
  }
  mw(
    {
      method: 'OPTIONS',
      headers: {
        origin: 'https://static-host.example',
        'access-control-request-private-network': 'true',
      },
    },
    res,
    () => assert.fail('OPTIONS must terminate'),
  )
  assert.equal(res.code, 204)
  assert.equal(headers['Access-Control-Allow-Origin'], 'https://static-host.example')
  assert.equal(headers['Access-Control-Allow-Credentials'], 'true')
  assert.equal(headers['Access-Control-Allow-Private-Network'], 'true')
  assert.match(headers['Access-Control-Allow-Headers'], /Authorization/)
  assert.match(headers['Access-Control-Allow-Headers'], /x-filename/)
})

test('renderRelayIndexHtml rebases assets to basePath, strips build config, and embeds relay bootstrap', () => {
  const sampleBuilt = [
    '<!doctype html>',
    '<html><head>',
    '  <script>window.__TLDA_CONFIG__={"name":"local","database":{"http":"http://localhost:5176"}}</script>',
    '  <script type="module" crossorigin src="/assets/index-abc.js"></script>',
    '  <link rel="modulepreload" crossorigin href="/assets/tldraw-xyz.js">',
    '  <link rel="stylesheet" crossorigin href="/assets/index-abc.css">',
    '</head><body><div id="root"></div></body></html>',
  ].join('\n')

  const out = renderRelayIndexHtml(sampleBuilt, {
    basePath: '/tlda/',
    licenseKey: 'tldraw-example-key',
  })
  assert.doesNotMatch(out, /localhost:5176/)
  assert.match(out, /href="\/tlda\/assets\/tldraw-xyz\.js"/)
  assert.match(out, /href="\/tlda\/assets\/index-abc\.css"/)
  assert.match(out, /"allowServerParam":true/)
  assert.match(out, /"licenseKey":"tldraw-example-key"/)
  assert.match(out, /ENTRY="\/tlda\/assets\/index-abc\.js"/)
  assert.match(out, /data-tlda-relay/)
})
