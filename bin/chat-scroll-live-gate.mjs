// Chat-scroll live gate: the pre-landing E2E for fleet-chat scrolling.
//
// Drives a real served app over Playwright: opens its own scratch canvas page,
// mounts a fleet-chat shape, then watches live traffic through three phases —
// following, scrolled-up (anchored), and re-engage — sampling the rendered
// slice at 20Hz. Verdicts:
//
//   - reversal while following: down-leg >= 8px then up >= 10px within 1.5s
//   - anchored drift: an arrival moving the view > 8px while scrolled up
//   - engage failure: wheeling to the bottom never hides the go-bottom button
//   - detector lines: any [chat-scroll] arrival-reversal / tail-engage-failure
//     console event from the in-client detectors (zero expected)
//   - pageerrors / console.errors
//
// Fails on no live signal (< 3 arrivals in the run): a gate that watches an
// empty room proves nothing. Cleans up its layout shapes in `finally`.
//
// Sensitivity, stated honestly: headless clamps the sampler to ~5Hz, so a
// down-then-up inside one 200ms window reads as a monotonic net move — the
// sampler is the coarse backstop for sustained/visible motion. Same-flush
// reversals are the in-client detector's job (it samples every geometry
// move exactly); the gate collects its console lines as failures. Fast
// paths are covered deterministically by tests/chat-arrival-settle.test.tsx.
//
// Usage:
//   node bin/chat-scroll-live-gate.mjs [--server URL] [--project NAME]
//     [--name NAME] [--artifacts DIR] [--headed] [--phase-ms N]
//     [--agents comma,separated,names]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getReadToken, getServerUrl } from '../shared/config.mjs'

const SAMPLE_HZ = 20
const MIN_ARRIVALS = 3
const REVERSAL_DOWN_PX = 8
const REVERSAL_UP_PX = 10
const REVERSAL_WINDOW_MS = 1500
const ANCHORED_DRIFT_PX = 8
const SETTLE_AFTER_WHEEL_MS = 2000

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    if (arg === '--headed') {
      out.headed = true
      continue
    }
    const key = arg.slice(2)
    out[key] = argv[i + 1]
    i++
  }
  return out
}

// --- in-page fns (serialized into evaluate; no closure over node) ---

// Fleet-chat shapes render only inside the HUD viewport for their owner
// (FleetHudRenderGate + isShapeHidden), so the gate opens chat the way a
// person does: drag the fleet pill left onto the single-chat preset. pw=1
// sessions deliberately get no auto layout (FleetIconPill anti-debris rule),
// and applying the preset writes ~6 shapes under this run's fresh identity —
// invisible to everyone else, deleted in `finally` by id diff.
function pillBadgeBoxFn() {
  const badge = document.querySelector('.fleet-icon-pill-badge')
  if (!badge) return null
  const r = badge.getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height }
}

function currentShapeIdsFn() {
  const ed = window.__tldraw_editor__
  if (!ed) return []
  return ed.getCurrentPageShapes().map((s) => s.id)
}

function deleteShapesFn(ids) {
  const ed = window.__tldraw_editor__
  if (!ed) return { ok: false }
  try {
    ed.deleteShapes(ids)
  } catch {
    // a concurrent layout replace may have taken them already
  }
  return { ok: true }
}

// The layout positions panes against the CURRENT camera, and the doc reframes
// it as it loads — so the gate waits for camera stability BEFORE dragging.
// Never move the camera after: HUD panes are camera-anchored overlays, and a
// post-layout move slides them off-screen instead of framing them.
function cameraJsonFn() {
  const ed = window.__tldraw_editor__
  if (!ed) return ''
  const c = ed.getCamera()
  return `${Math.round(c.x * 10)},${Math.round(c.y * 10)},${Math.round(c.z * 1000)}`
}

function cleanupChatFn() {
  const ed = window.__tldraw_editor__
  if (!ed) return { ok: false }
  // Legacy scratch pages from gate probing; normal runs create none.
  const pages = ed.getPages().filter((p) => p.name === '__chat_gate__')
  for (const p of pages) {
    try {
      ed.deletePage(p.id)
    } catch {
      // last-page refusal or a race with another gate run; stale pages are
      // reused by name, so a leftover is untidy, not wrong
    }
  }
  return { ok: true, removed: pages.length }
}

function samplerInstallFn() {
  if (window.__chatGate) return { ok: true, reused: true }
  // Several chat logs can sit in the DOM (owner-hidden shapes still mount).
  // Sample the one with the largest on-screen box — the panel under test.
  const pickLog = () => {
    let best = null
    let bestArea = 0
    for (const el of document.querySelectorAll('.fleet-chat-log-anchored')) {
      const r = el.getBoundingClientRect()
      const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0))
      const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0))
      if (visW * visH > bestArea) {
        bestArea = visW * visH
        best = el
      }
    }
    return best
  }
  const parseY = (log) => {
    const slice = log?.querySelector('.fleet-chat-anchored-slice')
    const t = slice?.style?.transform || ''
    // React serializes large offsets in scientific notation (9.9945e+06).
    const m = /translateY\((-?[\d.eE+-]+)px\)/.exec(t)
    return m ? Number(m[1]) : null
  }
  const st = { samples: [], timer: 0, pickLog }
  // Headless clamps this to ~10Hz; all analysis is time-based, so the rate
  // only sets granularity, never correctness.
  st.timer = window.setInterval(() => {
    if (st.samples.length >= 24000) return
    const log = pickLog()
    const keys = log
      ? [...log.querySelectorAll('[data-chat-item-key]')].map((e) => e.getAttribute('data-chat-item-key'))
      : []
    st.samples.push({
      t: Date.now(),
      sliceY: parseY(log),
      keys: keys.length,
      tail3: keys.slice(-3).join(','),
      goBottom: !!document.querySelector('.fleet-go-bottom'),
      sensorTop: log ? log.scrollTop : null,
    })
  }, 1000 / 20)
  window.__chatGate = st
  return { ok: true, reused: false }
}

function samplerReadFn() {
  const st = window.__chatGate
  if (!st) return { ok: false, samples: [] }
  return { ok: true, samples: st.samples }
}

function samplerStopFn() {
  const st = window.__chatGate
  if (st) window.clearInterval(st.timer)
  return { ok: true }
}

function logCenterFn() {
  // Wheel aim: center of the VISIBLE rect (box ∩ viewport), verified by
  // elementFromPoint. Clamping the box center into the viewport once aimed
  // at the canvas toolbar over a half-off-screen panel — 18 dead notches.
  let best = null
  let bestArea = 0
  for (const el of document.querySelectorAll('.fleet-chat-log-anchored')) {
    const r = el.getBoundingClientRect()
    const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0))
    const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0))
    if (visW * visH > bestArea) {
      bestArea = visW * visH
      best = el
    }
  }
  if (!best || bestArea < 200 * 200) return { ok: false }
  const r = best.getBoundingClientRect()
  const vx0 = Math.max(r.left, 0)
  const vx1 = Math.min(r.right, window.innerWidth)
  const vy0 = Math.max(r.top, 0)
  const vy1 = Math.min(r.bottom, window.innerHeight)
  const x = (vx0 + vx1) / 2
  const y = (vy0 + vy1) / 2
  const under = document.elementFromPoint(x, y)
  const inside = under ? !!under.closest?.('.fleet-chat-log-anchored') : false
  return { ok: inside, x, y }
}

function chatVisibleBoxFn() {
  // Self-contained (each in-page fn serializes alone): same pick as logCenterFn.
  let best = null
  let bestArea = 0
  for (const el of document.querySelectorAll('.fleet-chat-log-anchored')) {
    const r = el.getBoundingClientRect()
    const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0))
    const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0))
    if (visW * visH > bestArea) {
      bestArea = visW * visH
      best = r
    }
  }
  if (!best || bestArea < 200 * 200) return { ok: false, visibleArea: Math.round(bestArea) }
  return {
    ok: true,
    box: { x: Math.round(best.x), y: Math.round(best.y), w: Math.round(best.width), h: Math.round(best.height) },
    visibleArea: Math.round(bestArea),
  }
}

// Live traffic arrives only through a server-fed `chat:` buffer, which needs
// a NON-empty filter (empty reads the global store, and nothing has fed it
// received mail since efc152156). So the gate watches an OR of hot agent
// pairs — from/to each — via the same updateShape the filter picker uses.
// Defaults are the night shift's loudest; --agents overrides.
function setGateFilterFn({ agents, shapeId }) {
  const ed = window.__tldraw_editor__
  if (!ed) return { ok: false }
  // Never find() by type: earlier runs' owner-hidden debris shares the page.
  // The caller passes this run's own chat shape id from the pre/post diff.
  const shape = ed.getShape(shapeId)
  if (!shape || shape.type !== 'fleet-chat') return { ok: false, reason: 'own-shape-not-found' }
  const filter = []
  for (const name of agents) {
    // One single-term AND-group per direction: [[role, label]].
    filter.push([['from', name]], [['to', name]])
  }
  ed.updateShape({ id: shape.id, type: 'fleet-chat', props: { filter } })
  return { ok: true, id: shape.id, groups: filter.length }
}

// This run's own chat shape id: present now, absent before the drag.
function ownChatShapeIdFn(beforeIds) {
  const ed = window.__tldraw_editor__
  if (!ed) return { ok: false }
  const before = new Set(beforeIds)
  const mine = ed.getCurrentPageShapes().filter((s) => s.type === 'fleet-chat' && !before.has(s.id))
  if (mine.length !== 1) return { ok: false, count: mine.length }
  return { ok: true, id: mine[0].id }
}

// Row count in the panel under test. Setup waits for depth: wheeling a
// 2-row chat proves nothing, and a starved room (sync down) must verdict
// no-signal, not pass vacuously.
function rowCountFn() {
  let best = null
  let bestArea = 0
  for (const el of document.querySelectorAll('.fleet-chat-log-anchored')) {
    const r = el.getBoundingClientRect()
    const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0))
    const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0))
    if (visW * visH > bestArea) {
      bestArea = visW * visH
      best = el
    }
  }
  return best ? best.querySelectorAll('[data-chat-item-key]').length : 0
}

// --- node-side analysis ---

function arrivalIndices(samples) {
  const out = []
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]
    const b = samples[i]
    if (b.keys !== a.keys || b.tail3 !== a.tail3) out.push(i)
  }
  return out
}

// While following (go-bottom hidden): a down-leg (sliceY falling — the view
// moving down-list) of >= 8px followed within 1.5s by an up-move >= 10px.
// Leg-starts inside a wheel-settle window are skipped; everything else scans,
// including all of phase A.
function findReversals(samples, wheelMarks) {
  const inSettle = (t) => wheelMarks.some((w) => t >= w && t < w + SETTLE_AFTER_WHEEL_MS)
  const out = []
  let i = 0
  while (i < samples.length) {
    const s = samples[i]
    if (s.sliceY == null || s.goBottom || inSettle(s.t)) {
      i++
      continue
    }
    // Accumulate a down-leg from here.
    let legStart = s.sliceY
    let legMin = s.sliceY
    let j = i + 1
    for (; j < samples.length; j++) {
      const c = samples[j]
      if (c.sliceY == null || c.goBottom || c.t - s.t > REVERSAL_WINDOW_MS) break
      if (c.sliceY > legMin + 1) break // up-move ends the leg
      legMin = Math.min(legMin, c.sliceY)
    }
    const downPx = legStart - legMin
    if (downPx >= REVERSAL_DOWN_PX) {
      // Measure the up-move following the leg bottom.
      let legMax = legMin
      let k = j
      for (; k < samples.length; k++) {
        const c = samples[k]
        if (c.sliceY == null || c.goBottom || c.t - s.t > REVERSAL_WINDOW_MS) break
        if (c.sliceY < legMax - 1) break // down again ends the up-move
        legMax = Math.max(legMax, c.sliceY)
      }
      const upPx = legMax - legMin
      if (upPx >= REVERSAL_UP_PX) {
        out.push({ at: s.t, downPx: Math.round(downPx * 10) / 10, upPx: Math.round(upPx * 10) / 10 })
        i = k
        continue
      }
    }
    i = j > i ? j : i + 1
  }
  return out
}

// While scrolled up (go-bottom visible): sliceY must not move across an
// arrival. Compares the last sample before to the first sample >= 600ms
// after each arrival; arrivals inside wheel-settle are skipped.
function findAnchoredDrift(samples, arrivals, wheelMarks) {
  const out = []
  for (const ai of arrivals) {
    const before = samples[ai - 1]
    if (!before || before.goBottom !== true) continue
    if (wheelMarks.some((w) => before.t < w + SETTLE_AFTER_WHEEL_MS)) continue
    const after = samples.find((s, si) => si > ai && s.t >= samples[ai].t + 600)
    if (!after || after.sliceY == null || before.sliceY == null) continue
    const drift = after.sliceY - before.sliceY
    if (Math.abs(drift) > 2) {
      out.push({ at: before.t, driftPx: Math.round(drift * 10) / 10 })
    }
  }
  return out
}

async function wheelUntil(page, deltaY, wantGoBottom, timeoutMs) {
  const center = await page.evaluate(logCenterFn)
  assert.ok(center.ok, `wheel aim missed the log ${JSON.stringify(center)}`)
  await page.mouse.move(center.x, center.y)
  const before = await page.evaluate(samplerReadFn)
  const firstY = before.samples.length ? before.samples[before.samples.length - 1].sliceY : null
  const start = Date.now()
  let notches = 0
  for (;;) {
    const state = await page.evaluate(samplerReadFn)
    const last = state.samples[state.samples.length - 1]
    if (last && last.goBottom === wantGoBottom) return { ok: true, notches }
    if (Date.now() - start > timeoutMs) {
      const movedPx = last && firstY != null && last.sliceY != null ? Math.abs(last.sliceY - firstY) : null
      return { ok: false, notches, movedPx }
    }
    await page.mouse.wheel(0, deltaY)
    notches++
    await page.waitForTimeout(400)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const server = args.server || getServerUrl()
  const project = args.project || 'balancing-act'
  const name = args.name || 'chat-gate'
  const phaseMs = Number(args['phase-ms'] || 60000)
  const token = getReadToken()
  assert.ok(token, 'no read token: TLDA_TOKEN_READ or tokens.json')
  const artifactsDir = args.artifacts || join('.scratch', 'chat-gate', new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(artifactsDir, { recursive: true })

  const { chromium } = await import('playwright')
  const browser = await chromium.launch({
    headless: !args.headed,
    // Headless throttles timers in an occluded page (measured 4Hz on a 20Hz
    // sampler); the gate's analysis is time-based, but granularity still
    // matters for fast reversals.
    args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
  })
  const consoleLines = []
  const detectorLines = []
  const failures = []
  const warnings = []
  const createdShapeIds = []
  let page = null
  try {
    page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    page.on('pageerror', (error) => failures.push(`pageerror: ${String(error.message).slice(0, 300)}`))
    page.on('response', (response) => {
      const status = response.status()
      if (status < 400) return
      const url = response.url()
      consoleLines.push(`[http-${status}] ${url.slice(0, 200)}`)
      if (url.endsWith('/favicon.ico')) return
      // 5xx fails (serving broken); 4xx warns (content/build state — a failed
      // project build 404s page-info without implicating chat scroll, and the
      // gate already asserts its needs behaviorally: panel visible, rows
      // present, arrivals flowing).
      if (status >= 500) failures.push(`http-${status}: ${url.slice(0, 200)}`)
      else warnings.push(`http-${status}: ${url.slice(0, 200)}`)
    })
    page.on('console', (entry) => {
      const text = entry.text()
      consoleLines.push(`[${entry.type()}] ${text.slice(0, 300)}`)
      if (entry.type() === 'error') {
        // Resource-load twins of the response verdicts above: same 4xx-warn /
        // 5xx-fail split, by status code in the text. Favicon twins skipped.
        if (text.startsWith('Failed to load resource') && (entry.location()?.url || '').endsWith('/favicon.ico')) return
        const statusMatch = /status of (\d+)/.exec(text)
        if (text.startsWith('Failed to load resource') && statusMatch && Number(statusMatch[1]) < 500) {
          warnings.push(`console.error: ${text.slice(0, 300)}`)
          return
        }
        failures.push(`console.error: ${text.slice(0, 300)}`)
      }
      if (text.startsWith('[chat-scroll] arrival-reversal') || text.startsWith('[chat-scroll] tail-engage-failure')) {
        detectorLines.push(text.slice(0, 500))
      }
    })
    const url = `${server}/?project=${encodeURIComponent(project)}&name=${encodeURIComponent(name)}&token=${token}&pw=1`
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await page.waitForFunction(() => !!window.__tldraw_editor__, null, { timeout: 120000, polling: 1000 })
    // Dismiss the onboarding guide so screenshots read clean.
    const guideDismiss = page.locator('.fleet-hud-guide-dismiss')
    if (await guideDismiss.count()) await guideDismiss.first().click({ timeout: 5000 }).catch(() => {})
    // Camera stability: the doc reframes on load, and the layout anchors to
    // the camera it finds. Dragging mid-reframe strands panes off-screen.
    {
      let stableSince = Date.now()
      let lastCam = await page.evaluate(cameraJsonFn)
      const deadline = Date.now() + 60000
      for (;;) {
        await page.waitForTimeout(500)
        const cam = await page.evaluate(cameraJsonFn)
        if (cam !== lastCam) {
          lastCam = cam
          stableSince = Date.now()
        }
        if (Date.now() - stableSince > 3000) break
        assert.ok(Date.now() < deadline, 'setup: camera never stabilized')
      }
    }
    // Pill drag onto the single-chat preset (index 0 of 6; the slider maps
    // distance-from-button-left in 48px slots, nearest button = last index,
    // so index 0 sits 240-288px left of the badge's left edge). Setup
    // failures verdict here (with a screenshot) instead of throwing past the
    // artifacts; `finally` still cleans up the room.
    const shapeIdsBefore = new Set(await page.evaluate(currentShapeIdsFn))
    const recordCreatedShapes = async () => {
      // Idempotent: re-diffs, pushes only ids not already recorded.
      const shapeIdsAfter = await page.evaluate(currentShapeIdsFn)
      for (const id of shapeIdsAfter) {
        if (!shapeIdsBefore.has(id) && !createdShapeIds.includes(id)) createdShapeIds.push(id)
      }
    }
    try {
      const badge = await page.evaluate(pillBadgeBoxFn)
      assert.ok(badge, 'fleet pill badge not found')
      await page.mouse.move(badge.x + badge.w / 2, badge.y + badge.h / 2)
      try {
        await page.mouse.down()
        const targetX = badge.x - 264
        for (let i = 1; i <= 8; i++) {
          await page.mouse.move(badge.x + badge.w / 2 + ((targetX - badge.x - badge.w / 2) * i) / 8, badge.y + badge.h / 2, { steps: 2 })
          await page.waitForTimeout(60)
        }
        await page.screenshot({ path: join(artifactsDir, 'preset-fan.png') })
        await page.mouse.up()
        await page.locator('.fleet-chat-log-anchored').first().waitFor({ timeout: 60000 })
      } finally {
        // Whatever the drag produced — even on failure — is this run's to
        // delete in the outer `finally`. The extra mouse.up is a no-op when
        // the drag already released.
        await page.mouse.up().catch(() => {})
        await recordCreatedShapes()
      }
      // Hot filter on THIS run's own chat shape (see setGateFilterFn note).
      // No camera move after: the layout framed the panel for this camera
      // (cameraJsonFn note).
      const gateAgents = (args.agents || 'skip,agent-kaql,book-app-pm-agent,book-rapid-edit,book-semester-acceptance,tlda,todd,dev,chief-apprentice,ops-oncall').split(',').map((s) => s.trim()).filter(Boolean)
      const ownChat = await page.evaluate(ownChatShapeIdFn, [...shapeIdsBefore])
      assert.ok(ownChat.ok, `own chat shape not identified ${JSON.stringify(ownChat)}`)
      const filterResult = await page.evaluate(setGateFilterFn, { agents: gateAgents, shapeId: ownChat.id })
      assert.ok(filterResult.ok, `filter update failed ${JSON.stringify(filterResult)}`)
      await page.waitForTimeout(2000)
      const chatBox = await page.evaluate(chatVisibleBoxFn)
      assert.ok(chatBox.ok, `chat panel not substantially in viewport ${JSON.stringify(chatBox)}`)
      // Depth: wait for a scrollable room (unfiltered traffic backfills fast
      // when sync is healthy; a starved room verdicts no-signal below).
      {
        const deadline = Date.now() + 120000
        let rows = 0
        while (Date.now() < deadline) {
          rows = await page.evaluate(rowCountFn)
          if (rows >= 10) break
          await page.waitForTimeout(3000)
        }
        assert.ok(rows >= 10, `no scrollable content: ${rows} rows after 120s (sync down?)`)
      }
    } catch (e) {
      failures.push(`SETUP: ${e.message}`)
      try {
        await page.screenshot({ path: join(artifactsDir, 'setup-failure.png') })
      } catch {
        // Screenshotting a dead page must not mask the setup failure.
      }
      writeFileSync(join(artifactsDir, 'verdict.json'), JSON.stringify({ ok: false, server, project, failures }, null, 2))
      writeFileSync(join(artifactsDir, 'console-lines.txt'), consoleLines.join('\n'))
      console.error(`chat-scroll gate FAILED in setup:\n- ${failures.join('\n- ')}`)
      console.error(`artifacts: ${artifactsDir}`)
      process.exitCode = 1
      return
    }
    await page.screenshot({ path: join(artifactsDir, 'start.png') })
    await page.evaluate(samplerInstallFn)

    // Phase A: following. Require live signal before asserting anything.
    const phaseAEnd = Date.now() + Math.round(phaseMs * 1.5)
    let arrivals = 0
    while (Date.now() < phaseAEnd) {
      await page.waitForTimeout(5000)
      const { samples } = await page.evaluate(samplerReadFn)
      arrivals = arrivalIndices(samples).length
      if (arrivals >= MIN_ARRIVALS && Date.now() > phaseAEnd - 20000) break
    }
    if (arrivals < MIN_ARRIVALS) {
      failures.push(`no live signal: ${arrivals} arrivals in phase A, need ${MIN_ARRIVALS}`)
    }

    // Phase B: scrolled up. Wheel away from the tail, then watch arrivals hold.
    const leftTail = await wheelUntil(page, -240, true, 15000)
    if (!leftTail.ok) {
      failures.push(
        `setup: wheeling up never showed the go-bottom button (${leftTail.notches} notches, view moved ${leftTail.movedPx ?? 'unknown'}px)`,
      )
    }
    const wheelUpAt = Date.now()
    await page.waitForTimeout(phaseMs)

    // Phase C: re-engage. Wheeling down must hide go-bottom: the 9/30
    // "scroll back up and scroll down again" is this failing.
    const reengaged = await wheelUntil(page, 240, false, 15000)
    if (!reengaged.ok) {
      failures.push(
        `ENGAGE: wheeling to the bottom never hid the go-bottom button (${reengaged.notches} notches, view moved ${reengaged.movedPx ?? 'unknown'}px)`,
      )
    }
    const wheelDownAt = Date.now()
    await page.waitForTimeout(phaseMs)

    await page.evaluate(samplerStopFn)
    const { samples } = await page.evaluate(samplerReadFn)
    await page.screenshot({ path: join(artifactsDir, 'end.png') })

    const allArrivals = arrivalIndices(samples)
    const wheelMarks = [wheelUpAt, wheelDownAt]
    const realReversals = findReversals(samples, wheelMarks)
    for (const r of realReversals) {
      failures.push(`REVERSAL: down ${r.downPx}px then up ${r.upPx}px at ${new Date(r.at).toISOString()}`)
    }
    const drifts = findAnchoredDrift(samples, allArrivals, wheelMarks)
    for (const d of drifts.filter((d) => Math.abs(d.driftPx) > ANCHORED_DRIFT_PX)) {
      failures.push(`DRIFT: arrival moved the view ${d.driftPx}px while scrolled up at ${new Date(d.at).toISOString()}`)
    }
    for (const line of detectorLines) failures.push(`DETECTOR: ${line}`)

    const verdict = {
      ok: failures.length === 0,
      server,
      project,
      samples: samples.length,
      arrivals: allArrivals.length,
      reversals: realReversals,
      drifts: drifts.filter((d) => Math.abs(d.driftPx) > 2),
      detectorLines,
      warnings,
      failures,
    }
    writeFileSync(join(artifactsDir, 'samples.json'), JSON.stringify(samples))
    writeFileSync(join(artifactsDir, 'verdict.json'), JSON.stringify(verdict, null, 2))
    writeFileSync(join(artifactsDir, 'console-lines.txt'), consoleLines.join('\n'))
    if (!verdict.ok) {
      console.error(`chat-scroll gate FAILED (${failures.length}):\n- ${failures.join('\n- ')}`)
      console.error(`artifacts: ${artifactsDir}`)
      process.exitCode = 1
    } else {
      console.log(`chat-scroll gate PASSED: ${verdict.arrivals} arrivals, ${samples.length} samples. artifacts: ${artifactsDir}`)
      if (warnings.length) console.log(`warnings (${warnings.length}):\n- ${warnings.join('\n- ')}`)
    }
  } finally {
    try {
      // Delete this run's layout shapes (owner-hidden, but still room debris)
      // and any leftover scratch pages from earlier probing.
      if (page && createdShapeIds.length) await page.evaluate(deleteShapesFn, createdShapeIds)
      if (page) await page.evaluate(cleanupChatFn)
    } catch {
      // cleanup is courtesy; leftovers are owner-hidden, never visible debris
    }
    await browser.close()
  }
}

await main()
