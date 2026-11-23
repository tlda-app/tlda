#!/usr/bin/env node
// Every fold in the chat closes from the floating collapse control, so a fold
// opened onto something long can be closed from its bottom without scrolling
// back to the top of it. Skip: "letting you collapse shit even if it's long
// enough you couldn't find a collapse button in the flow of the shit you
// expanded."
//
// Runs against the real app served by `tlda-dev serve --loopback`, on recorded
// events (fixtures/fold-collapse-recorded-events.json, read with
// `thread(..., types: ["activity"])`) stored into that preview's fleet database
// through the server's own daemon-activity normalizer. Not part of the node
// suite, since it needs a running preview:
//
//   node cli/tlda-dev.mjs serve start --loopback --heap-mib 6144 --state-dir DIR
//   node tests/fold-collapse-reachable.browser.mjs --url http://127.0.0.1:PORT \
//     --fleet-db DIR/<branch>/fleet.db --project NAME [--shots DIR]
//
// For each fold: open it, scroll the chat so the bottom of the open content
// sits at the bottom of the chat, then require a visible collapse control
// inside the chat's viewport whose press closes the fold.

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'
import { FleetStore } from '../server/lib/fleet-store.mjs'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const here = path.dirname(fileURLToPath(import.meta.url))

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : fallback
}

const url = arg('--url')
const fleetDb = arg('--fleet-db')
const shots = arg('--shots')
const project = arg('--project')
const invokedDirectly = import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly && (!url || !fleetDb)) {
  console.error('usage: fold-collapse-reachable.browser.mjs --url URL --fleet-db PATH [--shots DIR]')
  process.exit(2)
}

const recorded = JSON.parse(readFileSync(path.join(here, 'fixtures/fold-collapse-recorded-events.json'), 'utf8'))

export async function seed(fleetDb) {
  const store = new FleetStore(fleetDb, { taskDoc: false })
  const have = new Set(store.db.prepare('SELECT id FROM agents').all().map(r => r.id))
  const seeded = store.db.prepare("SELECT metadata FROM events WHERE type = 'activity'").all()
    .map(r => { try { return JSON.parse(r.metadata)?.recordedEventId } catch { return null } })
  for (const ev of recorded.events) {
    if (!have.has(ev.agent)) {
      store.db.prepare('INSERT INTO agents (id, friendly_name, registered_at, last_seen) VALUES (?, ?, ?, ?)')
        .run(ev.agent, ev.name, ev.ts, ev.ts)
      have.add(ev.agent)
    }
    if (seeded.includes(ev.id)) continue
    const record = buildDaemonActivityRecord(
      { agent_id: ev.agent, tool: ev.tool, arg: ev.arg, input: ev.input, status: ev.status, ts: ev.ts },
      { serverReceivedAtMs: Date.parse(ev.ts), serverBroadcastQueuedAtMs: Date.parse(ev.ts) },
    )
    record.metadata = { ...record.metadata, recordedEventId: ev.id }
    await store.share(record)
  }
  store.db.close?.()
}

// Each fold: how to find it, how to open it, and how to tell it is open.
export const FOLDS = [
  {
    name: 'reasoning (Antigravity thinking, activity#10669115)',
    fold: '.activity-reasoning-block:has(.reasoning-expand)',
    open: f => f.locator('.reasoning-expand').click(),
    isOpen: f => f.evaluate(el => !el.classList.contains('activity-reasoning-folded')),
  },
  {
    name: 'tool-call row argument (invoke_subagent, activity#10669117)',
    fold: '.tool-line.tool-line-expandable[data-tool-name="invoke_subagent"]',
    open: f => f.locator('.tool-arg').click(),
    isOpen: f => f.evaluate(el => el.classList.contains('tool-line-expanded')),
  },
  {
    name: 'bash command block (Bash, activity#10680918)',
    fold: '.code-block-wrap:has(.code-block-toggle):has(.code-bash)',
    open: f => f.locator('.code-block-toggle').click(),
    isOpen: f => f.evaluate(el => !el.querySelector(':scope > .code-collapsed')),
  },
]

// Opens the preview with its chat filtered to the recorded agents, placed and
// sized the same way on every build, and waits for the events to draw.
export async function openChat(browser, url, project) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 })
  await page.goto(`${url}/?name=root${project ? `&project=${encodeURIComponent(project)}` : ''}`, { waitUntil: 'domcontentloaded' })
  // The chat the preview opens with has no filter. Point it at the agents the
  // recorded events came from, as dropping their names onto it would.
  await page.waitForFunction(() => document.querySelector('.tl-shape[data-shape-id] .fleet-chat-log'), null, { timeout: 60_000 })
  const names = [...new Set(recorded.events.map(e => e.name))]
  await page.evaluate((names) => {
    const editor = window.__tldraw_editor__
    const el = [...document.querySelectorAll('.tl-shape[data-shape-id]')]
      .find(s => s.querySelector('.fleet-chat-log') && /No filter set/.test(s.textContent || ''))
    const shape = editor.getShape(el.dataset.shapeId)
    // Dragged clear of the toolbars into the middle of the window, at a
    // height where an open fold is taller than the chat.
    const r = el.getBoundingClientRect()
    const zoom = editor.getZoomLevel()
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      x: shape.x + (320 - r.left) / zoom,
      y: shape.y + (60 - r.top) / zoom,
      props: { filter: names.map(n => [['from', n]]), w: 560, h: 380 },
    })
  }, names)
  await page.waitForSelector('.fleet-chat-log .chat-activity-card', { timeout: 60_000 })
  await page.waitForTimeout(1500)
  return page
}

async function main() {
  await seed(fleetDb)
  const browser = await chromium.launch()
  const page = await openChat(browser, url, project)
  let failed = 0
  for (const [i, spec] of FOLDS.entries()) {
    const fold = page.locator(`.fleet-chat-log ${spec.fold}`).first()
    let verdict = ''
    try {
      await fold.scrollIntoViewIfNeeded()
      await spec.open(fold)
      await page.waitForTimeout(300)
      if (!await spec.isOpen(fold)) throw new Error('the fold did not open')
      // Bottom of the open content at the bottom of the chat viewport.
      const geometry = await fold.evaluate(el => {
        const log = el.closest('.fleet-chat-log')
        const f = el.getBoundingClientRect()
        const l = log.getBoundingClientRect()
        log.scrollTop += f.bottom - l.bottom
        return { foldHeight: Math.round(f.height), viewport: log.clientHeight }
      })
      if (geometry.foldHeight <= geometry.viewport) {
        throw new Error(`the open fold (${geometry.foldHeight}px) fits in the chat (${geometry.viewport}px), so this cannot tell a reachable control from the top one`)
      }
      await page.waitForTimeout(400)
      const control = await fold.evaluate(el => {
        const log = el.closest('.fleet-chat-log')
        const l = log.getBoundingClientRect()
        const candidates = [...el.querySelectorAll('.semantic-operation-collapse, .code-block-toggle')]
          .filter(b => b.offsetParent !== null && /collapse/i.test(b.textContent || ''))
        const seen = candidates.map(b => {
          const r = b.getBoundingClientRect()
          const inView = r.height > 0 && r.top >= l.top && r.bottom <= l.bottom
          return { cls: b.className, top: Math.round(r.top - l.top), bottom: Math.round(r.bottom - l.top), inView }
        })
        return { viewport: Math.round(l.height), seen }
      })
      const reachable = control.seen.find(c => c.inView)
      if (!reachable) {
        throw new Error(`no collapse control in view at the bottom of a ${geometry.foldHeight}px open fold in a ${geometry.viewport}px chat; collapse controls found: ${JSON.stringify(control.seen)}`)
      }
      if (shots) await page.screenshot({ path: path.join(shots, `fold-${i + 1}.png`) })
      if (reachable.cls.includes('semantic-operation-collapse')) {
        await fold.locator('.semantic-operation-collapse').first().dispatchEvent('pointerup')
      } else {
        await fold.locator('.code-block-toggle').first().click()
      }
      await page.waitForTimeout(300)
      if (await spec.isOpen(fold)) throw new Error('pressing the collapse control left the fold open')
      verdict = `PASS ${spec.name}: open ${geometry.foldHeight}px in a ${geometry.viewport}px chat; control at ${reachable.top}..${reachable.bottom}px`
    } catch (err) {
      failed++
      verdict = `FAIL ${spec.name}: ${err.message}`
      if (shots) await page.screenshot({ path: path.join(shots, `fold-${i + 1}-fail.png`) }).catch(() => {})
    }
    console.log(verdict)
  }
  await browser.close()
  process.exit(failed ? 1 : 0)
}

if (invokedDirectly) main().catch(err => { console.error(err); process.exit(1) })
