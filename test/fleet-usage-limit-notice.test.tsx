import assert from 'node:assert/strict'
import test from 'node:test'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

// The dated refusal belongs to the agent. The optional account choice is manual.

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

test('an offered account is an explicit move with unknown remaining usage', async () => {
  const asked: string[] = []
  const view = await mount({
    target: LIMITED,
    loadOffer: async (id: string) => { asked.push(id); return { ok: true, usage_limit_move: 'team' } },
    move: async () => ({ ok: true }),
  })
  try {
    assert.deepEqual(asked, ['fleet:limited'])
    assert.equal(view.host.querySelector('time')?.dateTime, LIMITED.at)
    assert.match(view.host.textContent || '', /its reset time was not stated/i)
    assert.match(view.host.textContent || '', /remaining usage on team is unknown/i)
    assert.match(view.host.querySelector('[role="button"]')?.textContent || '', /move it to team/i)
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
    assert.match(view.host.textContent || '', /moving limited to team/i)
    assert.equal(view.host.querySelector('[role="button"]'), null)

    // The move's lifecycle event clears the limit, which can reach the browser
    // before the reply does; the line stays for the move in flight.
    await view.rerender({ target: null })
    await act(async () => { reply.resolve({ ok: true, agent: 'limited', account: 'team', action: 'respawned' }) })
    assert.match(view.host.textContent || '', /limited restarted on team/i)
    assert.doesNotMatch(view.host.textContent || '', /hit its usage limit/i)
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
    assert.equal(notice.className, 'fleet-dead-agent-notice fleet-usage-limit-notice fleet-dead-agent-notice-error')
    assert.equal(notice.querySelector('.fleet-dead-reanimate-status')!.textContent, error)
    assert.equal(notice.querySelector('.fleet-dead-reanimate')!.textContent, 'move it to team', 'it can be tried again')
  } finally { await view.unmount() }
})

test('a reported refusal remains visible while the lookup is pending, empty or unavailable', async () => {
  const lookup = deferred<Reply>()
  for (const loadOffer of [
    () => lookup.promise,
    async () => ({ ok: true, accounts: [], usage_limit_move: null }),
    async () => ({ ok: false, error: 'offline' }),
    async () => { throw new Error('unreachable') },
  ]) {
    const view = await mount({ target: LIMITED, loadOffer, move: assert.fail })
    try {
      assert.match(view.host.textContent || '', /limited hit its usage limit/)
      assert.match(view.host.textContent || '', /its reset time was not stated/i)
      assert.equal(view.host.querySelector('time')?.dateTime, LIMITED.at)
      assert.equal(view.host.querySelector('[role="button"]'), null)
    } finally { await view.unmount() }
  }
})

test('a target without a confirmed refusal shows no usage notice', async () => {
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
  assert.deepEqual(usageLimitedTarget(['limited'], [{ id: 'fleet:limited', friendly_name: 'limited', usage_limit: limit }], resolve, name), { ...LIMITED, text: limit.text })
  assert.equal(usageLimitedTarget(['gone'], [{ id: 'fleet:gone', friendly_name: 'gone', dead: true, usage_limit: limit }], resolve, name), null)
  assert.equal(usageLimitedTarget(['skip'], [{ id: 'fleet:skip', friendly_name: 'skip', human: true, usage_limit: limit }], resolve, name), null)
  assert.equal(usageLimitedTarget(['fine'], [{ id: 'fleet:fine', friendly_name: 'fine', usage_limit: null }], resolve, name), null)
})

test('a late lookup for the previous refusal cannot offer its account on the next one', async () => {
  const old = deferred<Reply>()
  const view = await mount({ target: LIMITED, loadOffer: () => old.promise, move: assert.fail })
  try {
    const next = { ...LIMITED, name: 'other', id: 'fleet:other', at: '2026-11-24T06:00:00.000Z' }
    await view.rerender({ target: next, loadOffer: async () => ({ usage_limit_move: null }) })
    await act(async () => old.resolve({ usage_limit_move: 'team' }))
    assert.match(view.host.textContent || '', /other hit its usage limit/)
    assert.equal(view.host.querySelector('time')?.dateTime, next.at)
    assert.equal(view.host.querySelector('[role="button"]'), null)
  } finally { await view.unmount() }
})

test('an account that changed before the click reports the unchanged result', async () => {
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: async () => ({ ok: true, action: 'unchanged' }),
  })
  try {
    await click(view.host.querySelector('[role="button"]')!)
    assert.match(view.host.textContent || '', /limited is already on team/)
    assert.doesNotMatch(view.host.textContent || '', /restarted/)
  } finally { await view.unmount() }
})

test('an agent with no recorded account gets no move offer, and the notice says why', async () => {
  const error = 'limited has no recorded Claude account: its mint mint-l has no claudeCenter in launch_recipe, so the account it runs on is unknown. It is not inferred from the default account.'
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ ok: false, error, usage_limit_move: null }),
    move: async () => assert.fail('nothing to move to'),
  })
  try {
    assert.match(view.host.textContent || '', /hit its usage limit/i)
    assert.equal(view.host.querySelector('[role="button"]'), null, 'no move is offered')
    assert.equal(view.host.querySelector('.fleet-dead-reanimate-status')?.textContent, `No account move can be offered: ${error}`)
  } finally { await view.unmount() }
})

// Skip, 2026-12-01 (chat#11020020): the agent's own line read "You've hit
// your 5-hour limit · resets 5:10am (America/New_York)" while the card under
// it said "Reset time unknown", in a run of fragments that was neither a
// paragraph nor a list.
const REFUSAL = "You've hit your 5-hour limit · resets 5:10am (America/New_York)"
const OBSERVED = '2026-12-01T07:55:00.000Z' // 2:55 AM in New York

test('the card reads the reset from the refusal itself, in one paragraph', async () => {
  const view = await mount({
    target: { id: 'fleet:jr', name: 'tuesday-deck-writer-jr', at: OBSERVED, text: REFUSAL },
    loadOffer: async () => ({ ok: true, usage_limit_move: 'max' }),
    move: async () => ({ ok: true }),
  })
  try {
    const text = (view.host.textContent || '').replace(/\s+/g, ' ')
    assert.match(text, /^tuesday-deck-writer-jr hit its 5-hour usage limit at \S.*; it resets at \S.*\. You can move it to max now; remaining usage on max is unknown\.$/)
    assert.doesNotMatch(text, /reset time|not stated/i)
    const times = [...view.host.querySelectorAll('time')].map(time => time.dateTime)
    assert.deepEqual(times, [OBSERVED, '2026-12-01T10:10:00.000Z'], 'resets at 5:10 AM New York time, 10:10 UTC')
    assert.equal(view.host.querySelectorAll('br, p, li').length, 0, 'one paragraph, no forced lines')
  } finally { await view.unmount() }
})
