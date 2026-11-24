import assert from 'node:assert/strict'
import test from 'node:test'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

// The composer's usage-limit notice: the dead-agent notice's element and
// classes, offering the move the server names, and nothing when it names none.

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, React, IS_REACT_ACT_ENVIRONMENT: true })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

const { FleetUsageLimitNotice } = await import('../src/shapes/FleetUsageLimitNotice.tsx')
type Props = import('../src/shapes/FleetUsageLimitNotice.tsx').FleetUsageLimitNoticeProps
type Reply = Awaited<ReturnType<Props['move']>>
const { usageLimitedTarget } = await import('../src/fleet/usage-limited-target.ts')

const LIMITED = { id: 'fleet:limited', name: 'limited', at: '2026-11-24T05:01:00.000Z' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function mount(props: Props) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(<FleetUsageLimitNotice {...props} />) })
  return {
    host,
    rerender: (next: Partial<Props>) => act(async () => { root.render(<FleetUsageLimitNotice {...props} {...next} />) }),
    unmount: () => act(async () => { root.unmount(); host.remove() }),
  }
}

const click = (el: Element) => act(async () => {
  el.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
})

test('a limited agent the server can move shows the prompt in the dead notice markup', async () => {
  const asked: string[] = []
  const view = await mount({
    target: LIMITED,
    loadOffer: async (id: string) => { asked.push(id); return { ok: true, usage_limit_move: 'team' } },
    move: async () => ({ ok: true }),
  })
  try {
    assert.deepEqual(asked, ['fleet:limited'])
    assert.equal(view.host.innerHTML,
      '<div class="fleet-dead-agent-notice"><span>limited hit its usage limit</span>'
      + '<span class="fleet-dead-reanimate" role="button">move to team?</span></div>')
  } finally { await view.unmount() }
})

test('the click sends move-account with that account: moving..., then restarted on it', async () => {
  const moves: Array<[string, string]> = []
  const reply = deferred<Reply>()
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: (id: string, account: string) => { moves.push([id, account]); return reply.promise },
  })
  try {
    await click(view.host.querySelector('.fleet-dead-reanimate')!)
    assert.deepEqual(moves, [['fleet:limited', 'team']])
    const pending = view.host.querySelector('.fleet-dead-reanimate')!
    assert.equal(pending.className, 'fleet-dead-reanimate is-pending')
    assert.equal(pending.textContent, 'moving...')
    await click(pending)
    assert.equal(moves.length, 1, 'a pending move is not sent twice')

    // The move's lifecycle event clears the limit, which can reach the browser
    // before the reply does; the line stays for the move in flight.
    await view.rerender({ target: null })
    await act(async () => { reply.resolve({ ok: true, agent: 'limited', account: 'team', action: 'respawned' }) })
    assert.equal(view.host.innerHTML,
      '<div class="fleet-dead-agent-notice"><span>limited hit its usage limit</span>'
      + '<span class="fleet-dead-reanimate-status">restarted on team</span></div>')
  } finally { await view.unmount() }
})

test('a failed move shows the server error verbatim in the red variant', async () => {
  const error = 'could not hibernate limited on mini:testing before moving to account "team": kill-session held'
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: async () => { throw new Error(error) },
  })
  try {
    await click(view.host.querySelector('.fleet-dead-reanimate')!)
    const notice = view.host.querySelector('div')!
    assert.equal(notice.className, 'fleet-dead-agent-notice fleet-dead-agent-notice-error')
    assert.equal(notice.querySelector('.fleet-dead-reanimate-status')!.textContent, error)
    assert.equal(notice.querySelector('.fleet-dead-reanimate')!.textContent, 'move to team?', 'it can be tried again')
  } finally { await view.unmount() }
})

test('nothing is shown when the server names no account, or the agent is not limited', async () => {
  for (const reply of [{ ok: true, accounts: [], usage_limit_move: null }, { ok: true, usage_limit_move: null }]) {
    const view = await mount({ target: LIMITED, loadOffer: async () => reply, move: async () => ({ ok: true }) })
    try { assert.equal(view.host.innerHTML, '') } finally { await view.unmount() }
  }
  let asked = 0
  const view = await mount({ target: null, loadOffer: async () => { asked++; return { usage_limit_move: 'team' } }, move: async () => ({ ok: true }) })
  try {
    assert.equal(view.host.innerHTML, '')
    assert.equal(asked, 0)
  } finally { await view.unmount() }
})

test('the notice clears when later activity clears the limit', async () => {
  const view = await mount({ target: LIMITED, loadOffer: async () => ({ usage_limit_move: 'team' }), move: async () => ({ ok: true }) })
  try {
    assert.match(view.host.textContent || '', /hit its usage limit/)
    await view.rerender({ target: null })
    assert.equal(view.host.innerHTML, '')
  } finally { await view.unmount() }
})

test('the target is a live limited agent; dead agents and humans are left to their own notice', () => {
  type Row = { id: string; friendly_name: string; dead?: boolean; human?: boolean; usage_limit: { at: string; text: string } | null }
  const resolve = (label: string, agents: Row[]) => agents.find(agent => agent.friendly_name === label)
  const name = (agent: Row) => agent.friendly_name
  const limit = { at: LIMITED.at, text: "You've hit your 5-hour limit" }
  assert.deepEqual(usageLimitedTarget(['limited'], [{ id: 'fleet:limited', friendly_name: 'limited', usage_limit: limit }], resolve, name), LIMITED)
  assert.equal(usageLimitedTarget(['gone'], [{ id: 'fleet:gone', friendly_name: 'gone', dead: true, usage_limit: limit }], resolve, name), null)
  assert.equal(usageLimitedTarget(['skip'], [{ id: 'fleet:skip', friendly_name: 'skip', human: true, usage_limit: limit }], resolve, name), null)
  assert.equal(usageLimitedTarget(['fine'], [{ id: 'fleet:fine', friendly_name: 'fine', usage_limit: null }], resolve, name), null)
})
