#!/usr/bin/env node
// App/static visual parity gate (docs/spec/spec.md §3).
//
// The app canvas shows the static content embedded, looking identical, with
// only the drawing overlay and app chrome on top. This gate screenshots each
// page twice — once as the static file, once through injectBridge exactly as
// the dev server serves it to the canvas iframe — and pixel-diffs the pair.
// The only accepted outcome is (near-)zero: any bridge-side visual mutation
// (stripped navigation, hidden titles, restyled gutters) fails the gate.
//
// Usage:
//   node bin/app-static-parity.mjs --static-dir <dir> [--out DIR] [--width 800]
//     [--threshold 0.05] [--pages rel1,rel2] [--settle-ms 2500]
//   <dir> is a published static tree root (page-info.json + book/...), e.g. a
//   test-site static/ checkout. Default pages: title + section + chapter, read
//   from page-info.json. Exit 0 when every page is within threshold, 1 otherwise.
//
// Artifacts in OUT: <slug>.static.png, <slug>.app.png, <slug>.diff.png
// (magenta marks differing pixels over a dimmed static), report.json.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { deflateSync, inflateSync } from 'node:zlib'
import { chromium } from 'playwright-core'

import { injectBridge } from '../server/lib/html-injector.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.ico': 'image/x-icon', '.map': 'application/json',
}

function usage() {
  return 'usage: node bin/app-static-parity.mjs --static-dir <dir> [--out DIR] [--width 800] [--threshold 0.05] [--pages rel1,rel2] [--settle-ms 2500]'
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!flag.startsWith('--')) throw new Error(`${usage()}\nunexpected argument: ${flag}`)
    const key = flag.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${usage()}\nmissing value for ${flag}`)
    args[key] = value
    i++
  }
  if (!args['static-dir']) throw new Error(usage())
  return {
    staticDir: resolve(args['static-dir']),
    out: resolve(args.out || join(HERE, '.parity-out')),
    width: Number(args.width || 800),
    threshold: Number(args.threshold ?? 0.05),
    pages: args.pages ? args.pages.split(',').map((s) => s.trim()).filter(Boolean) : null,
    settleMs: Number(args['settle-ms'] || 2500),
  }
}

function defaultPages(staticDir) {
  const infoPath = join(staticDir, 'page-info.json')
  if (!existsSync(infoPath)) throw new Error(`no page-info.json in ${staticDir}`)
  const entries = JSON.parse(readFileSync(infoPath, 'utf8'))
  const files = entries.map((e) => e.file)
  const pick = (pred, label) => {
    const found = files.find(pred)
    if (!found) throw new Error(`page-info.json names no ${label} page`)
    return found
  }
  return [
    pick((f) => f.endsWith('/index.html') || f === 'index.html', 'title (index.html)'),
    pick((f) => /(^|\/)part[^/]*\.html$/.test(f), 'section (part-*.html)'),
    pick((f) => f.includes('/chapters/'), 'chapter (chapters/*.html)'),
  ]
}

function serve(staticDir) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://parity')
      const bridged = url.searchParams.get('_tldaParityBridge') === '1'
      const rel = decodeURIComponent(url.pathname).replace(/^\//, '') || 'index.html'
      const file = join(staticDir, rel)
      if (!file.startsWith(staticDir) || !existsSync(file)) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let body = await readFile(file)
      // The app side: exactly what the dev server serves the canvas iframe
      // for a plain reader — static bytes through injectBridge, no own-work.
      if (bridged && file.endsWith('.html')) body = Buffer.from(injectBridge(body.toString('utf8'), '/parity/'))
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
      res.end(body)
    } catch (e) {
      res.writeHead(500)
      res.end(String(e))
    }
  })
  return new Promise((resolveServer) => server.listen(0, '127.0.0.1', () => resolveServer(server)))
}

function chromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH && existsSync(process.env.PLAYWRIGHT_CHROMIUM_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_PATH
  }
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), 'Library/Caches/ms-playwright'),
    join(homedir(), '.cache/ms-playwright'),
  ].filter(Boolean)
  const suffixes = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Google Chrome for Testing',
    'chrome-linux/chrome',
  ]
  for (const root of roots) {
    for (const suffix of suffixes) {
      const hit = [`chromium-1234`, `chromium-1232`]
        .map((build) => join(root, build, suffix))
        .find((p) => existsSync(p))
      if (hit) return hit
    }
  }
  return undefined
}

// Minimal PNG codec (8-bit RGB/RGBA, the chromium screenshot format): no deps.
function crc32Init() {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
}
const CRC_TABLE = crc32Init()
function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG')
  let pos = 8
  let w
  let h
  let bitDepth
  let colorType
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0)
      h = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    pos += 12 + len
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported PNG: ${w}x${h} depth ${bitDepth} color ${colorType}`)
  }
  const ch = colorType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat))
  const stride = w * ch
  const px = Buffer.alloc(w * h * ch)
  let p = 0
  for (let y = 0; y < h; y++) {
    const f = raw[p++]
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[y * stride + x - ch] : 0
      const b = y > 0 ? px[(y - 1) * stride + x] : 0
      const c = x >= ch && y > 0 ? px[(y - 1) * stride + x - ch] : 0
      let v = raw[p++]
      if (f === 1) v = (v + a) & 255
      else if (f === 2) v = (v + b) & 255
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255
      else if (f === 4) {
        const q = a + b - c
        const pa = Math.abs(q - a)
        const pb = Math.abs(q - b)
        const pc = Math.abs(q - c)
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      px[y * stride + x] = v
    }
  }
  return { w, h, ch, px }
}
function toRgba(d) {
  if (d.ch === 4) return d.px
  const out = Buffer.alloc(d.w * d.h * 4)
  for (let i = 0, j = 0; i < d.px.length; i += 3, j += 4) {
    out[j] = d.px[i]
    out[j + 1] = d.px[i + 1]
    out[j + 2] = d.px[i + 2]
    out[j + 3] = 255
  }
  return out
}
function encodePng(w, h, rgba) {
  const stride = w * 4
  const raw = Buffer.alloc(h * (stride + 1))
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const CHANNEL_TOLERANCE = 8

function diffShots(a, b) {
  const W = Math.max(a.w, b.w)
  const H = Math.max(a.h, b.h)
  const ra = toRgba(a)
  const rb = toRgba(b)
  const diff = Buffer.alloc(W * H * 4)
  let n = 0
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const io = (y * W + x) * 4
      const inA = x < a.w && y < a.h
      const inB = x < b.w && y < b.h
      if (!inA || !inB) {
        // A pixel that exists on only one side differs, full stop: the two
        // renders are different sizes, which is itself a parity failure.
        n++
        const src = inA ? ra : rb
        const w = inA ? a.w : b.w
        const ii = (y * w + x) * 4
        diff[io] = src[ii]
        diff[io + 1] = (src[ii + 1] * 0.5) | 0
        diff[io + 2] = src[ii + 2]
        diff[io + 3] = 255
        continue
      }
      const ia = (y * a.w + x) * 4
      const ib = (y * b.w + x) * 4
      const dr = Math.abs(ra[ia] - rb[ib])
      const dg = Math.abs(ra[ia + 1] - rb[ib + 1])
      const db = Math.abs(ra[ia + 2] - rb[ib + 2])
      if (dr > CHANNEL_TOLERANCE || dg > CHANNEL_TOLERANCE || db > CHANNEL_TOLERANCE) {
        n++
        diff[io] = 255
        diff[io + 1] = 0
        diff[io + 2] = 255
        diff[io + 3] = 255
      } else {
        diff[io] = (ra[ia] * 0.7) | 0
        diff[io + 1] = (ra[ia + 1] * 0.7) | 0
        diff[io + 2] = (ra[ia + 2] * 0.7) | 0
        diff[io + 3] = 255
      }
    }
  }
  return { pct: (100 * n) / (W * H), png: encodePng(W, H, diff) }
}

const options = parseArgs(process.argv.slice(2))
assert.ok(existsSync(options.staticDir), `static dir is missing: ${options.staticDir}`)
const pages = options.pages || defaultPages(options.staticDir)
mkdirSync(options.out, { recursive: true })

const server = await serve(options.staticDir)
const base = `http://127.0.0.1:${server.address().port}`
const executablePath = chromiumExecutable()
const browser = await chromium.launch(executablePath ? { executablePath } : {})
const page = await browser.newPage({ viewport: { width: options.width, height: 900 } })
const consoleErrors = []
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 200)}`))
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(`console.error: ${m.text().slice(0, 200)}`)
})

const results = []
try {
  for (const rel of pages) {
    const slug = rel.replaceAll('/', '_').replace(/\.html$/, '')
    const shots = {}
    try {
      for (const side of ['static', 'app']) {
        const url = side === 'static' ? `${base}/${rel}` : `${base}/${rel}?_tldaParityBridge=1`
        try {
          await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 })
        } catch (e) {
          // One retry: a live page can miss networkidle under load. A second
          // miss fails the page openly rather than screenshotting mid-load.
          console.log(`retry ${side} ${rel} after ${e.name}`)
          await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 })
        }
        await page.waitForTimeout(options.settleMs)
        const shotPath = join(options.out, `${slug}.${side}.png`)
        // Animations frozen identically on both sides: spinner phases are
        // load timing, not styling, and would otherwise never match.
        await page.screenshot({ path: shotPath, fullPage: true, animations: 'disabled' })
        shots[side] = decodePng(await readFile(shotPath))
      }
    } catch (e) {
      results.push({ page: rel, pass: false, error: `${e.name}: ${String(e.message).slice(0, 200)}` })
      console.log(`FAIL ${rel}: ${e.name} while loading`)
      continue
    }
    const { pct, png } = diffShots(shots.static, shots.app)
    writeFileSync(join(options.out, `${slug}.diff.png`), png)
    const pass = pct <= options.threshold
    results.push({
      page: rel,
      staticSize: `${shots.static.w}x${shots.static.h}`,
      appSize: `${shots.app.w}x${shots.app.h}`,
      differPct: Number(pct.toFixed(3)),
      threshold: options.threshold,
      pass,
    })
    console.log(`${pass ? 'PASS' : 'FAIL'} ${rel}: ${pct.toFixed(3)}% differ (static ${shots.static.w}x${shots.static.h}, app ${shots.app.w}x${shots.app.h})`)
  }
} finally {
  await browser.close()
  server.close()
}

const report = {
  staticDir: options.staticDir,
  width: options.width,
  settleMs: options.settleMs,
  consoleErrors: [...new Set(consoleErrors)].slice(0, 20),
  results,
  pass: results.every((r) => r.pass),
}
writeFileSync(join(options.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
console.log(report.pass ? `PARITY PASS (${results.length} pages)` : `PARITY FAIL (${results.filter((r) => !r.pass).length}/${results.length} pages over threshold)`)
console.log(`artifacts: ${options.out}`)
process.exit(report.pass ? 0 : 1)
