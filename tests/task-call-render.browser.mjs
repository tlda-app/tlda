#!/usr/bin/env node
// A task-append draws as one block in the real app; a completed delegate,
// report or close call draws nothing and its lifecycle card shows it (the
// 2026-11-11 suppression, chat#10344028); and an expanded block closes from the
// thread card's floating collapse control (useFloatingCollapse), reachable
// from the block's bottom.
//
// Runs against the real app served by `tlda-dev serve --loopback`, on recorded
// events (fixtures/task-call-recorded-events.json) stored into that preview's
// fleet database through the server's own daemon-activity normalizer. Not part
// of the node suite, since it needs a running preview:
//
//   node cli/tlda-dev.mjs serve start --loopback --heap-mib 6144 --state-dir DIR
//   node tests/task-call-render.browser.mjs --url http://127.0.0.1:PORT \
//     --fleet-db DIR/<branch>/fleet.db [--shots DIR]

import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
if (!url || !fleetDb) {
  console.error('usage: task-call-render.browser.mjs --url URL --fleet-db PATH [--shots DIR]')
  process.exit(2)
}
if (shots) mkdirSync(shots, { recursive: true })

const recorded = JSON.parse(readFileSync(path.join(here, 'fixtures/task-call-recorded-events.json'), 'utf8'))

async function seed() {
  const store = new FleetStore(fleetDb, { taskDoc: false })
  const have = new Set(store.db.prepare('SELECT id FROM agents').all().map(r => r.id))
  const at = recorded.events[0].ts
  for (const [id, name] of Object.entries(recorded.agents)) {
    if (have.has(id)) continue
    store.db.prepare('INSERT INTO agents (id, friendly_name, registered_at, last_seen) VALUES (?, ?, ?, ?)').run(id, name, at, at)
  }
  for (const [id, task] of Object.entries(recorded.tasks)) {
    store.db.prepare('INSERT OR REPLACE INTO tasks (id, agent, description, message, delegated_at, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, task.agent, task.description, '', at, 'pending')
  }
  const seeded = store.db.prepare("SELECT metadata FROM events WHERE type = 'activity'").all()
    .map(r => { try { return JSON.parse(r.metadata)?.recordedEventId } catch { return null } })
  for (const ev of recorded.events) {
    if (seeded.includes(ev.id)) continue
    const input = { ...ev.input, ...(ev.recovered?.task_id ? { task_id: ev.recovered.task_id } : {}) }
    const record = buildDaemonActivityRecord(
      { agent_id: ev.from, tool: ev.tool, input, status: ev.status, ts: ev.ts, correlationId: ev.callId, duration: ev.duration, result: ev.result },
      { serverReceivedAtMs: Date.parse(ev.ts), serverBroadcastQueuedAtMs: Date.parse(ev.ts) },
    )
    record.metadata = { ...record.metadata, recordedEventId: ev.id }
    await store.share(record)
  }
  // The delegate event the recorded delegation made, which draws its
  // lifecycle card, stored at the call's own time as the server stores it.
  const delegation = recorded.events.find(e => e.kind === 'delegate')
  const delegatedTask = Object.keys(recorded.tasks).find(id => delegation.result.line.includes(id))
  if (!store.db.prepare("SELECT 1 FROM events WHERE type = 'delegate' AND task_id = ?").get(delegatedTask)) {
    await store.share({
      type: 'delegate', from: delegation.from, to: recorded.tasks[delegatedTask].agent,
      text: recorded.tasks[delegatedTask].description, taskId: delegatedTask,
      metadata: { message: delegation.input.message }, unread: true, timestamp: delegation.ts,
    })
  }
  store.db.close?.()
}

async function main() {
  await seed()
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })
  await page.goto(`${url}/?name=root${arg("--project") ? `&project=${encodeURIComponent(arg("--project"))}` : ""}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.tl-shape[data-shape-id] .fleet-chat-log'), null, { timeout: 60_000 })
  const names = [...new Set(recorded.events.map(e => recorded.agents[e.from]))]
  await page.evaluate((names) => {
    const editor = window.__tldraw_editor__
    const el = [...document.querySelectorAll('.tl-shape[data-shape-id]')].find(s => s.querySelector('.fleet-chat-log'))
    const shape = editor.getShape(el.dataset.shapeId)
    const r = el.getBoundingClientRect()
    const zoom = editor.getZoomLevel()
    editor.updateShape({
      id: shape.id, type: shape.type,
      x: shape.x + (320 - r.left) / zoom,
      y: shape.y + (60 - r.top) / zoom,
      props: { filter: names.map(n => [['from', n]]), w: 620, h: 420 },
    })
  }, names)
  await page.waitForSelector('.fleet-chat-log .task-call-card', { timeout: 60_000 })
  // Wait for each block's task read to land.
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.fleet-chat-log .task-call-card')]
    return cards.length >= 2 && cards.every(c => !/Loading/.test(c.querySelector('.task-call-title')?.textContent || ''))
  }, null, { timeout: 30_000 }).catch(() => {})
  await page.waitForTimeout(800)
  // Owner and to/by names arrive with the agent lookup; report how long the
  // visible ones take to stop being bare ids.
  const settleStart = Date.now()
  let raw = []
  for (;;) {
    raw = await page.evaluate(() => [...document.querySelectorAll('.fleet-chat-log .task-call-owner')]
      .map(e => e.textContent).filter(t => /fleet:[0-9a-f]{8}/.test(t)))
    if (!raw.length || Date.now() - settleStart > 20_000) break
    await page.waitForTimeout(250)
  }
  console.log(raw.length ? `labels still bare after 20s: ${JSON.stringify(raw)}` : `labels named ${Date.now() - settleStart}ms after the blocks drew`)

  let failed = 0
  // The chat log is an anchored list that mounts only the rows near its
  // viewport, so walk it from the top and take each block as it mounts.
  const LOG = '.tl-shape:not(:has-text("No filter set")) .fleet-chat-log'
  const log = page.locator(LOG).first()
  await log.evaluate(el => { el.scrollTop = 0 })
  const seen = []
  const delegateCards = new Set()
  for (let step = 0; step < 200; step++) {
    await page.waitForTimeout(500)
    for (const id of await log.evaluate(el => [...el.querySelectorAll('.lifecycle-card[data-lc-type="delegate"]')]
      .map(card => `${card.dataset.taskId}|${card.closest('.chat-line')?.dataset.msgId}`))) delegateCards.add(id)
    const cards = log.locator('.task-call-operation')
    for (let i = 0; i < await cards.count(); i++) {
      const host = cards.nth(i)
      const info = await host.evaluate(el => {
        const card = el.querySelector('.task-call-card')
        const log = el.closest('.fleet-chat-log').getBoundingClientRect()
        const r = el.getBoundingClientRect()
        return {
          tool: card?.dataset.toolName,
          action: card?.querySelector('.task-call-action')?.textContent,
          title: card?.querySelector('.task-call-title')?.textContent,
          owner: card?.querySelector('.task-call-owner')?.textContent,
          whole: r.top >= log.top && (r.bottom <= log.bottom || r.height > log.height),
        }
      })
      if (!info.whole || seen.some(s => s.action === info.action && s.title === info.title)) continue
      seen.push(info)
      console.log(`block ${seen.length}: ${info.action} | ${info.title} | ${info.owner}`)
      if (shots) await host.screenshot({ path: path.join(shots, `task-call-${seen.length}-${info.action.replace(/\W+/g, '-').toLowerCase()}.png`) })
    }
    const done = await log.evaluate(el => {
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) return true
      el.scrollTop += Math.round(el.clientHeight * 0.2)
      return false
    })
    if (done && step > 0) break
  }
  if (!seen.some(s => s.action === 'Added to')) { failed++; console.log('FAIL no block says "Added to"') }
  for (const left of ['Delegated', 'Reported on', 'Closed']) {
    if (seen.some(s => s.action === left)) { failed++; console.log(`FAIL a completed call drew a "${left}" block beside its lifecycle card`) }
    else console.log(`no "${left}" block: the completed call is left to its lifecycle card`)
  }
  const delegatedTask = Object.keys(recorded.tasks).find(id => recorded.events.find(e => e.kind === 'delegate').result.line.includes(id))
  const cardsForDelegation = [...delegateCards].filter(key => key.startsWith(`${delegatedTask}|`))
  if (cardsForDelegation.length !== 1) { failed++; console.log(`FAIL the delegation drew ${cardsForDelegation.length} lifecycle cards: ${JSON.stringify(cardsForDelegation)}`) }
  else console.log(`delegation ${delegatedTask}: one lifecycle card (${cardsForDelegation[0]}), no task-call block`)
  // The recorded failed close (activity#10681837) is stored, but this chat has
  // not been seen to draw that agent's rows at all ("No messages"), so its
  // absence is reported rather than counted against the block.
  if (!seen.some(s => s.action === 'Closing failed')) console.log('NOT DRAWN the recorded failed close (activity#10681837); the node test covers its block')

  // The append's message folds; open it and Details,
  // put the bottom of the open block at the bottom of the chat, and require the
  // floating collapse in view there, and that pressing it closes the block.
  const host = log.locator('.task-call-operation:has(.task-call-card[data-tool-name="tlda/task-append"])').first()
  await log.evaluate(el => { el.scrollTop = 0 })
  for (let step = 0; step < 200 && !await host.count(); step++) {
    await log.evaluate(el => { el.scrollTop += Math.round(el.clientHeight * 0.2) })
    await page.waitForTimeout(200)
  }
  await host.scrollIntoViewIfNeeded()
  await host.locator('[data-task-call-open="message"]').click()
  await page.waitForTimeout(200)
  await host.locator('[data-task-call-open="details"]').click()
  await page.waitForTimeout(300)
  const geometry = await host.evaluate(el => {
    const log = el.closest('.fleet-chat-log')
    const f = el.getBoundingClientRect()
    const l = log.getBoundingClientRect()
    log.scrollTop += f.bottom - l.bottom
    return { height: Math.round(f.height), viewport: log.clientHeight }
  })
  await page.waitForTimeout(500)
  if (geometry.height <= geometry.viewport) {
    failed++
    console.log(`FAIL the open block (${geometry.height}px) fits in the chat (${geometry.viewport}px); this cannot tell a reachable control from a top one`)
  } else {
    const control = await host.evaluate(el => {
      const log = el.closest('.fleet-chat-log')
      const l = log.getBoundingClientRect()
      return [...el.querySelectorAll('.semantic-operation-collapse')].map(b => {
        const r = b.getBoundingClientRect()
        return { top: Math.round(r.top - l.top), bottom: Math.round(r.bottom - l.top), inView: r.height > 0 && r.top >= l.top && r.bottom <= l.bottom, shell: !!b.closest('.semantic-operation-expanded-shell') }
      })
    })
    if (shots) await log.screenshot({ path: path.join(shots, 'task-call-expanded-bottom.png') })
    const usable = control.filter(c => c.inView && c.shell)
    if (control.length !== 1 || !usable.length) {
      failed++
      console.log(`FAIL no floating collapse in view at the bottom of a ${geometry.height}px open block in a ${geometry.viewport}px chat; controls: ${JSON.stringify(control)}`)
    } else {
      await host.locator('.semantic-operation-collapse').click()
      await page.waitForTimeout(400)
      const closed = await host.evaluate(el => ({
        folded: !!el.querySelector('.task-call-card .code-collapsed'),
        details: !!el.querySelector('.task-call-card pre'),
        control: !!el.querySelector('.semantic-operation-collapse'),
      }))
      if (!closed.folded || closed.details || closed.control) {
        failed++
        console.log(`FAIL pressing the collapse did not close the block: ${JSON.stringify(closed)}`)
      } else {
        console.log(`PASS open ${geometry.height}px in a ${geometry.viewport}px chat; collapse at ${usable[0].top}..${usable[0].bottom}px closed it`)
      }
      if (shots) await log.screenshot({ path: path.join(shots, 'task-call-after-collapse.png') })
    }
  }
  await browser.close()
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
