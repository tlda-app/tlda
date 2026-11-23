#!/usr/bin/env node
// Every hover or preview popup closes by the one rule (Skip, chat#10686806):
// opened by hover, it closes when the pointer leaves the link and the popup;
// opened by a click or tap, it closes on any outside click or tap and on Esc;
// and no popup blocks typing in or sending from the composer.
//
// One block of checks per popup type, on a desktop mouse and on a phone
// (`isMobile`, `hasTouch`): the task, commit and file chip popovers, the
// Markdown chip and annotation chip previews (the annotation viewer), and the
// agent card. A reload must open with no popup.
//
// Runs against the real app served by `tlda-dev serve --loopback`, with chat
// rows stored into that preview's fleet database through its own store. Not
// part of the node suite, since it needs a running preview:
//
//   node cli/tlda-dev.mjs serve start --loopback --heap-mib 8192 --state-dir DIR --foreground
//   node tests/popup-dismissal.browser.mjs --url http://127.0.0.1:PORT \
//     --fleet-db DIR/<branch>/fleet.db --project NAME [--only desktop|desktop-click|desktop-hover|phone] [--shots DIR]
//
// NAME is any project the preview serves; the checks put a chat over it. The
// first run against a new state directory creates each test device's panels,
// which the app lays out again after the run has placed its chat, so that run
// fails at opening; the runs after it are the measurement.

import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { FleetStore } from '../server/lib/fleet-store.mjs'

const require = createRequire(import.meta.url)
const { chromium, devices } = require('playwright')

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : fallback
}

const url = arg('--url')
const fleetDb = arg('--fleet-db')
const project = arg('--project')
const only = arg('--only')
const shots = arg('--shots')
if (!url || !fleetDb || !project) {
  console.error('usage: popup-dismissal.browser.mjs --url URL --fleet-db PATH --project NAME [--only desktop|desktop-click|desktop-hover|phone] [--shots DIR]')
  process.exit(2)
}
if (shots) mkdirSync(shots, { recursive: true })

const AGENT = { id: 'fleet:popup-probe-agent', name: 'popup-probe-agent' }
const TASK = 'fleet:5a5a-popupprobe1'
const HOVER_DEVICE = 'pwhover1'
const NOTE_ID = 'shape:popup-probe-note'

const MESSAGE = [
  `Task ${TASK} is open.`,
  'Commit 11b73086a closes the eye.',
  'File src/previewEye.ts:120 has the binding.',
  'Notes: [probe-notes.md](/api/file?path=/tmp/popup-probe/probe-notes.md).',
  `Annotation «annotation:Probe note#${NOTE_ID}».`,
].join('\n\n')

async function seed() {
  const store = new FleetStore(fleetDb, { taskDoc: false })
  const at = '2026-11-23T12:00:00.000Z'
  if (!store.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(AGENT.id)) {
    store.db.prepare('INSERT INTO agents (id, friendly_name, registered_at, last_seen) VALUES (?, ?, ?, ?)').run(AGENT.id, AGENT.name, at, at)
  }
  store.db.prepare('INSERT OR REPLACE INTO tasks (id, agent, description, message, delegated_at, status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(TASK, AGENT.id, 'Popup probe task', 'A task whose chip previews.', at, 'pending')
  const have = store.db.prepare("SELECT 1 FROM events WHERE type = 'chat' AND from_id = ? AND text = ?").get(AGENT.id, MESSAGE)
  if (!have) await store.share({ type: 'chat', from: AGENT.id, to: 'fleet:root', text: MESSAGE, timestamp: at })
  store.db.close?.()
}

function storedChat(text) {
  const store = new FleetStore(fleetDb, { taskDoc: false })
  try {
    return !!store.db.prepare("SELECT 1 FROM events WHERE type = 'chat' AND from_id = 'fleet:root' AND text = ?").get(text)
  } finally {
    store.db.close?.()
  }
}

// One device reads previews on hover; every other device keeps the default
// (click). A loaded page saves the profile map back, so this is written again
// before each device opens.
function seedHoverDevice() {
  const store = new FleetStore(fleetDb, { taskDoc: false })
  store.db.prepare('INSERT OR REPLACE INTO fleet_prefs (user_id, key, value) VALUES (?, ?, ?)')
    .run('fleet:root', 'readability-profiles', JSON.stringify({ [HOVER_DEVICE]: { linkPreview: 'hover' } }))
  store.db.close?.()
}

const POPUPS = [
  { name: 'task chip', chip: `.ref-chip[data-task-ref="${TASK}"]`, popup: '.chip-hover-popover' },
  { name: 'commit chip', chip: '.ref-chip[data-commit-ref="11b73086a"]', popup: '.chip-hover-popover' },
  { name: 'file chip', chip: '.file-line-ref[data-file="src/previewEye.ts"]', popup: '.chip-hover-popover' },
  { name: 'markdown chip', chip: '.ref-chip-doc[data-path$="probe-notes.md"]', popup: '.annotation-viewer' },
  { name: 'annotation chip', chip: '.ref-chip-annotation[data-bounds]', popup: '.annotation-viewer' },
  // Hover only: a tap on a name opens that agent's chat (openAgentChatFromTarget).
  { name: 'agent card', chip: `.agent-nick[data-agent-id="${AGENT.id}"]`, popup: '.fleet-skill-hover-pane', nick: true, hoverOnly: true },
]

let failed = 0
const results = []
function record(device, popup, check, ok, detail = '') {
  results.push({ device, popup, check, ok })
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} [${device}] ${popup}: ${check}${detail ? ` — ${detail}` : ''}`)
}

async function openApp(context, deviceId) {
  await context.addInitScript(id => {
    try { localStorage.setItem('tlda-device-id', id) } catch { /* private mode */ }
  }, deviceId)
  const page = await context.newPage()
  page.on('pageerror', e => console.log(`pageerror: ${e.message.slice(0, 160)}`))
  await page.goto(`${url}/?name=root&project=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded' })
  await placeChat(page, deviceId)
  // A device's first load into a new room lays its panels out again after
  // this placement; its second load keeps them.
  await page.waitForTimeout(3000)
  if (!await page.locator(POPUPS[0].chip).first().isVisible()) {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await placeChat(page, deviceId)
  }
  return page
}

// This device's first chat, filtered to the probe agent, on the right of the
// screen and in front; this device's other panels out of the way; and an
// annotation note on the canvas for the annotation chip to name.
async function placeChat(page, deviceId) {
  const chatId = `shape:fleet-chat-0-root-${deviceId}`
  await page.waitForFunction(id => window.__tldraw_editor__?.getShape(id), chatId, { timeout: 60_000 })
  // A new device's panels are laid out after they appear; place over that.
  page.probeChat = { chatId, deviceId }
  await page.waitForTimeout(4000)
  await ensurePlaced(page)
  await page.waitForSelector(`.tl-shape[data-shape-id="${chatId}"] .fleet-chat-log`, { timeout: 30_000 })
  await trigger(page, POPUPS[0])
  await page.waitForTimeout(800)
}

async function ensurePlaced(page) {
  const { chatId, deviceId } = page.probeChat
  for (let attempt = 0; attempt < 4; attempt++) {
    const inView = await page.evaluate(id => {
      const r = document.querySelector(`.tl-shape[data-shape-id="${id}"] .fleet-chat-log`)?.getBoundingClientRect()
      return !!r && r.width > 100 && r.left >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1
    }, chatId)
    if (inView) return
    await place(page, chatId, deviceId)
    await page.waitForTimeout(1500)
  }
}

async function placeChatHeight(page, h) {
  page.probeChat.h = h
  await place(page, page.probeChat.chatId, page.probeChat.deviceId, h)
  await page.waitForTimeout(800)
}

async function place(page, chatId, deviceId, height = page.probeChat?.h) {
  await page.evaluate(({ agent, noteId, chatId, deviceId, height }) => {
    const editor = window.__tldraw_editor__
    if (!editor.getShape(noteId)) editor.createShape({ id: noteId, type: 'geo', x: 40, y: 40, props: { w: 200, h: 80 } })
    const vw = window.innerWidth, vh = window.innerHeight
    // A phone opens fitted to the page; chat text and eyes at full size.
    editor.setCamera({ ...editor.getCamera(), z: 1 })
    const zoom = editor.getZoomLevel()
    const w = Math.min(560, vw - 16), h = height || Math.min(560, vh - 120)
    const at = editor.screenToPage({ x: vw - w - 8, y: vh - h - 40 })
    const chat = editor.getShape(chatId)
    editor.updateShape({
      id: chat.id, type: chat.type, x: at.x, y: at.y,
      props: { filter: [[['from', agent]], [['to', agent]]], w: w / zoom, h: h / zoom },
    })
    const away = editor.screenToPage({ x: -20000, y: -20000 })
    for (const s of editor.getCurrentPageShapes()) {
      if (s.id === chatId || !s.id.endsWith(`-root-${deviceId}`)) continue
      editor.updateShape({ id: s.id, type: s.type, x: away.x, y: away.y })
    }
    editor.bringToFront([chatId])
  }, { agent: AGENT.name, noteId: NOTE_ID, chatId, deviceId, height })
}

const open = (page, sel) => page.locator(sel).filter({ visible: true }).count().then(n => n > 0)

async function waitOpen(page, popup, ms = 4000) {
  try { await page.locator(popup).first().waitFor({ state: 'visible', timeout: ms }); return true } catch { return false }
}
async function waitClosed(page, popup, ms = 1500) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (!await open(page, popup)) return true
    await page.waitForTimeout(100)
  }
  return !await open(page, popup)
}

// The trigger is the eye before a link, or an agent's name itself.
async function trigger(page, p) {
  await ensurePlaced(page)
  const chip = page.locator(p.chip).first()
  // The log mounts only rows near its viewport; the probe message is its first.
  for (let i = 0; i < 40 && !await chip.count(); i++) {
    await page.locator('.fleet-chat-log').filter({ visible: true }).first().evaluate(el => { el.scrollTop = 0 })
    await page.waitForTimeout(300)
  }
  await chip.scrollIntoViewIfNeeded()
  if (p.nick) return chip
  return chip.locator('xpath=preceding-sibling::*[1][contains(@class,"tlda-preview-eye")]')
}

async function center(locator) {
  const b = await locator.boundingBox()
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}

// A point on the page that is in no popup and no chat.
async function outsidePoint(page) {
  return page.evaluate(() => {
    const avoid = [...document.querySelectorAll('.chip-hover-popover, .annotation-viewer, .fleet-skill-hover-pane, textarea')]
      .map(e => e.getBoundingClientRect())
    const vw = window.innerWidth, vh = window.innerHeight
    for (let y = 60; y < vh - 20; y += 23) {
      for (let x = vw - 20; x > 20; x -= 31) {
        if (avoid.some(r => x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4)) continue
        const hit = document.elementFromPoint(x, y)
        if (!hit || hit.closest('button, a, input, textarea, [role="button"], .tlda-preview-eye, .ref-chip, .file-line-ref, .agent-nick, .chat-line-gutter')) continue
        return { x, y }
      }
    }
    return null
  })
}

async function press(page, touch, point) {
  if (touch) await page.touchscreen.tap(point.x, point.y)
  else await page.mouse.click(point.x, point.y)
}

async function reset(page, label = '', name = '') {
  // A pinned viewer is no longer a preview and keeps its own close; one left
  // by a check is reported and closed so it does not cover the next.
  const pinned = page.locator('.annotation-viewer--pinned button[aria-label="Close viewer"]')
  if (await pinned.count()) {
    if (label) record(label, name, 'leaves no pinned viewer', false, 'a press meant for something else pinned the preview')
    await pinned.first().click({ force: true }).catch(() => {})
  }
  await page.keyboard.press('Escape').catch(() => {})
  const point = await outsidePoint(page)
  if (point) await page.mouse.move(point.x, point.y)
  for (const sel of ['.chip-hover-popover', '.annotation-viewer', '.fleet-skill-hover-pane']) await waitClosed(page, sel, 1500)
  await page.waitForTimeout(300)
}

// One retry: a rest that began while the previous popup was closing can be
// taken as part of that leave.
async function openByPress(page, p, touch) {
  if (await pressOpen(page, p, touch)) return true
  await reset(page)
  return pressOpen(page, p, touch)
}

async function pressOpen(page, p, touch) {
  const t = await trigger(page, p)
  const at = await center(t)
  if (touch) await page.touchscreen.tap(at.x, at.y)
  else {
    // A nick opens on rest; a mouse rests there, and the press is the click.
    await page.mouse.move(at.x, at.y)
    if (!p.nick) await page.mouse.click(at.x, at.y)
  }
  return waitOpen(page, p.popup)
}

const composer = page => page.locator('.tl-shape:has(.fleet-chat-log) textarea').filter({ visible: true }).first()

async function sendsWithPopupOpen(page, p, touch, label) {
  // The popup is open while the composer already holds focus and text.
  const field = composer(page)
  await field.scrollIntoViewIfNeeded()
  const fieldAt = await center(field)
  await press(page, touch, fieldAt)
  await field.fill('')
  const text = `popup probe ${label} ${Date.now()}`
  await page.keyboard.type(text.slice(0, 8))
  // The viewer centres on its chip; with the chip at the foot of the log it
  // lies over the composer, the case where a press meant for the field
  // lands on the preview.
  // The viewer centres on its chip; a short chat puts the chip near the
  // composer, and the viewer over it: the case where a press meant for the
  // field lands on the preview.
  if (p.popup === '.annotation-viewer') await placeChatHeight(page, 260)
  const opened = await openByPress(page, p, touch)
  if (!opened) return { ok: false, detail: 'popup did not open' }
  const covered = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.chip-hover-popover, .annotation-viewer, .fleet-skill-hover-pane'), fieldAt)
  if (p.popup === '.annotation-viewer' && !covered) {
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-not-covered.png`) })
    const geometry = await page.evaluate(() => JSON.stringify([document.querySelector('.annotation-viewer')?.getBoundingClientRect()]))
    return { ok: false, detail: `the viewer did not cover the composer at ${Math.round(fieldAt.x)},${Math.round(fieldAt.y)} (viewer ${geometry}), so this measured nothing` }
  }
  // Back to the composer: a tap on it reaches it, typing lands, Enter sends.
  await press(page, touch, fieldAt)
  await page.keyboard.type(text.slice(8))
  const value = await field.inputValue()
  if (value !== text) return { ok: false, detail: `composer holds ${JSON.stringify(value)}, expected ${JSON.stringify(text)}` }
  await page.keyboard.press('Enter')
  // Sent means the server stored it. The log mounts only rows near its
  // viewport, which the checks keep at the probe message, so the store is read.
  const start = Date.now()
  let stored = false
  while (!stored && Date.now() - start < 8000) {
    await page.waitForTimeout(250)
    stored = storedChat(text)
  }
  if (!stored) return { ok: false, detail: `"${text}" was not stored within 8 s; composer now ${JSON.stringify(await field.inputValue())}` }
  return { ok: true, detail: covered ? 'the popup covered the composer' : '' }
}

async function runDevice(label, contextOptions, { touch, hover }) {
  seedHoverDevice()
  const browser = await chromium.launch()
  const context = await browser.newContext(contextOptions)
  const deviceId = hover ? HOVER_DEVICE : `pw${label}`
  const page = await openApp(context, deviceId)
  // The device's Link previews setting arrives with its preferences.
  if (hover) await page.waitForTimeout(3000)
  for (const p of POPUPS) {
    if (touch && p.hoverOnly) {
      console.log(`N/A  [${label}] ${p.name}: no tap opens it`)
      continue
    }
    await reset(page)
    // Opened by hover: leaving the trigger and the popup closes it.
    if (hover) {
      const t = await trigger(page, p)
      const at = await center(t)
      await page.mouse.move(at.x, at.y, { steps: 4 })
      let opened = await waitOpen(page, p.popup)
      if (!opened) {
        await reset(page)
        const again = await center(await trigger(page, p))
        await page.mouse.move(again.x, again.y, { steps: 4 })
        opened = await waitOpen(page, p.popup)
      }
      if (!opened) {
        record(label, p.name, 'hover opens', false, 'nothing opened on rest')
        if (shots) await page.screenshot({ path: path.join(shots, `${label}-${p.name.replace(/\W+/g, '-')}-not-open.png`) })
      }
      else {
        const away = await outsidePoint(page)
        await page.mouse.move(away.x, away.y, { steps: 6 })
        record(label, p.name, 'hover-off closes', await waitClosed(page, p.popup))
      }
      await reset(page)
      continue
    }
    // Opened by click or tap: an outside click or tap closes it.
    if (!await openByPress(page, p, touch)) {
      record(label, p.name, `${touch ? 'tap' : 'click'} opens`, false, 'nothing opened')
      if (shots) await page.screenshot({ path: path.join(shots, `${label}-${p.name.replace(/\W+/g, '-')}-not-open.png`) })
      continue
    }
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-${p.name.replace(/\W+/g, '-')}-open.png`) })
    const away = await outsidePoint(page)
    if (!away) record(label, p.name, `outside ${touch ? 'tap' : 'click'} closes`, false, 'the popup leaves no point outside it')
    else {
      await press(page, touch, away)
      record(label, p.name, `outside ${touch ? 'tap' : 'click'} closes`, await waitClosed(page, p.popup), `pressed at ${Math.round(away.x)},${Math.round(away.y)}`)
    }
    await reset(page)
    // Esc closes it.
    if (await openByPress(page, p, touch)) {
      await page.keyboard.press('Escape')
      record(label, p.name, 'Esc closes', await waitClosed(page, p.popup))
    } else record(label, p.name, 'Esc closes', false, 'did not reopen')
    await reset(page)
    // The composer types and sends with it open.
    const sent = await sendsWithPopupOpen(page, p, touch, `${label}-${p.name.replace(/\W+/g, '-')}`)
    record(label, p.name, 'composer types and sends with it open', sent.ok, sent.detail)
    await reset(page, label, p.name)
    if (page.probeChat.h) await placeChatHeight(page, undefined)
  }
  // A reload opens with no popup, even one left open.
  if (!hover) {
    const p = POPUPS[0]
    if (await openByPress(page, p, touch)) {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForFunction(id => document.querySelector(`.tl-shape[data-shape-id="${id}"] .fleet-chat-log`), `shape:fleet-chat-0-root-${deviceId}`, { timeout: 60_000 })
      await page.waitForTimeout(2500)
      const left = []
      for (const sel of ['.chip-hover-popover', '.annotation-viewer', '.fleet-skill-hover-pane']) if (await open(page, sel)) left.push(sel)
      record(label, 'reload', 'a reload opens with no popup', left.length === 0, left.join(', '))
    }
  }
  await browser.close()
}

await seed()
const DESKTOP = { viewport: { width: 1280, height: 800 } }
const runs = {
  'desktop-click': () => runDevice('desktop-click', DESKTOP, { touch: false, hover: false }),
  'desktop-hover': () => runDevice('desktop-hover', DESKTOP, { touch: false, hover: true }),
  phone: () => runDevice('phone', { ...devices['iPhone 13 Mini'], hasTouch: true, isMobile: true }, { touch: true, hover: false }),
}
for (const [name, run] of Object.entries(runs)) {
  if (!only || only === name || (only === 'desktop' && name.startsWith('desktop'))) await run()
}
console.log(`\n${results.filter(r => r.ok).length} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
