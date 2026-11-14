import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { harnessFromEnv } from './harness-adapters.mjs'
import { createEducationGate, CHAT_NOT_SENT_LINE, NOT_SENT_LINES } from './education-gate.mjs'

const root = mkdtempSync(path.join(tmpdir(), 'education-gate-'))
after(() => rmSync(root, { recursive: true, force: true }))
const configDir = path.join(root, 'agent-config')
mkdirSync(path.join(configDir, 'skills', 'talking-to-people'), { recursive: true })
writeFileSync(path.join(configDir, 'skills', 'talking-to-people', 'SKILL.md'), '# talking to people\n')

function setup({ owed = ['talking-to-people'], respond, harness = 'codex' } = {}) {
  const calls = []
  const warnings = []
  const env = { FLEET_ID: 'fleet:test', FLEET_HARNESS: harness, TLDA_AGENT_CONFIG_DIR: configDir }
  const fetchImpl = async (url) => {
    calls.push(new URL(url))
    if (respond) return respond(url)
    return new Response(JSON.stringify({ skills: owed }), { status: 200 })
  }
  const g = createEducationGate({
    server: 'http://edu.test', harnessFromEnv, sharedSkillsDir: path.join(root, 'shared'),
    env, fetchImpl, stderr: { write: s => warnings.push(s) }, homedir: () => path.join(root, 'home'),
  })
  return { g, calls, warnings }
}

const text = r => r.content.map(c => c.text).join('\n')

test('(a) an owed skill blocks chat with isError and the MESSAGE NOT SENT retry line', async () => {
  const { g, calls } = setup()
  const r = await g.gate('chat', { to: 'claude-cloud-pm', message: 'hello' })
  assert.ok(r, 'chat must be gated')
  assert.equal(r.isError, true)
  assert.ok(text(r).startsWith(CHAT_NOT_SENT_LINE), text(r))
  assert.equal(CHAT_NOT_SENT_LINE, '⛔ MESSAGE NOT SENT — your chat() call did NOT deliver anything. Clear the required skill(s) below and call chat() again immediately.')
  assert.match(text(r), /talking-to-people: `.*agent-config\/skills\/talking-to-people\/SKILL\.md`/)
  assert.match(text(r), /dismiss/)
  assert.equal(calls[0].searchParams.get('tool'), 'tlda/chat')
  assert.equal(calls[0].searchParams.get('content'), 'hello')
})

test('report keeps its gate and its text has no MESSAGE NOT SENT line', async () => {
  const { g, calls } = setup()
  const r = await g.gate('report', {})
  assert.equal(r.isError, true)
  assert.ok(!text(r).includes('MESSAGE NOT SENT'))
  assert.equal(calls[0].searchParams.get('tool'), 'tlda/report')
})

test('claude harness is never gated here', async () => {
  const { g, calls } = setup({ harness: 'claude' })
  assert.equal(await g.gate('chat', { to: 'x', message: 'm' }), null)
  assert.equal(calls.length, 0)
})

test('(b) education server 500 fails open and chat proceeds', async () => {
  const { g, warnings } = setup({ respond: () => new Response('boom', { status: 500 }) })
  assert.equal(await g.gate('chat', { to: 'fleet:skip', message: 'm' }), null)
  assert.match(warnings.join(''), /check returned 500 for tlda\/chat — failing open/)
})

test('(b) unreachable education server fails open and chat proceeds', async () => {
  const { g, warnings } = setup({ respond: () => { throw new TypeError('fetch failed') } })
  assert.equal(await g.gate('chat', { to: 'fleet:skip', message: 'm' }), null)
  assert.match(warnings.join(''), /check unreachable for tlda\/chat \(fetch failed\) — failing open/)
})

test('(c) a required skill with no SKILL.md fails open with a stderr warning', async () => {
  const { g, warnings } = setup({ owed: ['no-such-skill'] })
  assert.equal(await g.gate('chat', { to: 'fleet:skip', message: 'm' }), null)
  const w = warnings.join('')
  assert.match(w, /chat: required skill no-such-skill has no readable SKILL\.md at .*no-such-skill\/SKILL\.md.* — failing open/)
})

test('(c) a missing skill is dropped while a readable one still blocks', async () => {
  const { g } = setup({ owed: ['no-such-skill', 'talking-to-people'] })
  const r = await g.gate('chat', { to: 'x', message: 'm' })
  assert.equal(r.isError, true)
  assert.match(text(r), /clear 1 required skill\(s\): `talking-to-people`/)
  assert.ok(!text(r).includes('no-such-skill'))
})

test('(d) a blocked message to Skip offers no dismiss, and dismiss is refused until it sends', async () => {
  const { g } = setup()
  const r = await g.gate('chat', { to: 'fleet:skip', message: 'answer' })
  assert.equal(r.isError, true)
  assert.ok(text(r).startsWith(CHAT_NOT_SENT_LINE))
  assert.ok(!/`dismiss`|skills: \[/.test(text(r)), text(r))
  assert.match(text(r), /cannot be dismissed past/)

  for (const args of [{ reason: 'n/a' }, { skills: ['talking-to-people'], reason: 'n/a' }]) {
    const refused = await g.gate('dismiss', args)
    assert.ok(refused, `dismiss ${JSON.stringify(args)} must be refused`)
    assert.equal(refused.isError, true)
    assert.match(text(refused), /Dismiss refused: your message to Skip/)
  }
  assert.equal(await g.gate('dismiss', { skills: ['some-other-skill'], reason: 'x' }), null)
})

test('dismiss is allowed again once the chat to Skip goes through', async () => {
  let owed = ['talking-to-people']
  const { g } = setup({ respond: () => new Response(JSON.stringify({ skills: owed }), { status: 200 }) })
  await g.gate('chat', { to: 'skip', message: 'a' })
  assert.ok(await g.gate('dismiss', { reason: 'x' }))
  owed = []
  assert.equal(await g.gate('chat', { to: 'skip', message: 'a' }), null)
  assert.equal(await g.gate('dismiss', { reason: 'x' }), null)
})

test('a blocked message to anyone else still offers dismiss and does not hold it', async () => {
  const { g } = setup()
  const r = await g.gate('chat', { to: 'skipper-bot-not', message: 'm' })
  assert.match(text(r), /Use the tlda `dismiss` tool/)
  assert.equal(await g.gate('dismiss', { reason: 'x' }), null)
})

test('an owed skill blocks delegate with isError and the DELEGATION NOT SENT retry line', async () => {
  mkdirSync(path.join(configDir, 'skills', 'staffing'), { recursive: true })
  writeFileSync(path.join(configDir, 'skills', 'staffing', 'SKILL.md'), '# staffing\n')
  const { g, calls } = setup({ owed: ['staffing'] })
  const r = await g.gate('delegate', { task: 'do a thing' })
  assert.equal(r.isError, true)
  assert.ok(text(r).startsWith(NOT_SENT_LINES.delegate), text(r))
  assert.equal(NOT_SENT_LINES.delegate, '⛔ DELEGATION NOT SENT — your delegate() call did NOT delegate anything. Clear the required skill(s) below and call delegate() again immediately.')
  assert.match(text(r), /staffing: `.*agent-config\/skills\/staffing\/SKILL\.md`/)
  assert.match(text(r), /Use the tlda `dismiss` tool/)
  assert.equal(calls[0].searchParams.get('tool'), 'tlda/delegate')
})

test('delegate fails open on a 500, an unreachable server, and a missing SKILL.md', async () => {
  for (const respond of [() => new Response('boom', { status: 500 }), () => { throw new TypeError('fetch failed') }]) {
    const { g, warnings } = setup({ respond })
    assert.equal(await g.gate('delegate', {}), null)
    assert.match(warnings.join(''), /tlda\/delegate .*failing open|for tlda\/delegate.*failing open/)
  }
  const { g, warnings } = setup({ owed: ['no-such-skill'] })
  assert.equal(await g.gate('delegate', {}), null)
  assert.match(warnings.join(''), /delegate: required skill no-such-skill has no readable SKILL\.md/)
})

test('the gate sends the caller surface from the generated config marker', async () => {
  const dir = path.join(root, '.tlda', 'configs', 'class', 'codex')
  mkdirSync(path.join(dir, 'skills', 'talking-to-people'), { recursive: true })
  writeFileSync(path.join(dir, 'skills', 'talking-to-people', 'SKILL.md'), '# t\n')
  writeFileSync(path.join(dir, '.guidance-manifest.json'), JSON.stringify({ surface: 'class' }))
  const calls = []
  const g = createEducationGate({
    server: 'http://edu.test', harnessFromEnv, env: { FLEET_ID: 'fleet:test', FLEET_HARNESS: 'codex', TLDA_AGENT_CONFIG_DIR: dir },
    fetchImpl: async url => { calls.push(new URL(url)); return new Response('{}', { status: 200 }) },
    stderr: { write() {} }, homedir: () => path.join(root, 'home'),
  })
  assert.equal(await g.gate('chat', { to: 'x', message: 'm' }), null)
  assert.equal(calls[0].searchParams.get('surface'), 'class')
})
