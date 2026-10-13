import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { ResilientWS } from '../../../shared/fleet-transport.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const evidence = process.env.TLDA_ITEM9_EVIDENCE || '/tmp/tlda-item9-evidence'
fs.mkdirSync(evidence, { recursive: true })
assert.ok(process.env.TLDA_CONFIG_DIR && process.env.TLDA_ENV, 'Use an isolated item9 config')
const { getServerUrl, getFleetServerUrl } = await import('../../../shared/config.mjs')
assert.equal(getServerUrl(), 'http://127.0.0.1:5189')
assert.equal(getFleetServerUrl(), 'http://127.0.0.1:5189')
const repo = fileURLToPath(new URL('../../../', import.meta.url))
const project = 'item9-moments-deck'
const server = 'http://127.0.0.1:5189'
const agent = 'fleet:item9-plan-agent'
const wire = new ResilientWS({ url: () => 'ws://127.0.0.1:5189/ws/fleet', label: 'item9-plan-probe', onMessage: () => {} })
wire.connect()
const ws = wire.ws
await once(ws, 'open')
async function request(type, args) {
  const id = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ws.off('message', onMessage); reject(new Error(`timeout ${type}`)) }, 15000)
    function onMessage(data) {
      const result = JSON.parse(data)
      if (result.id !== id) return
      clearTimeout(timeout); ws.off('message', onMessage)
      if (result.error) reject(new Error(JSON.stringify(result.error)))
      else resolve(result.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ type, ...args, id }))
  })
}
const reserved = await request('reserve-shell', { agent_id: agent, name: 'item9-plan-agent' })
assert.ok(reserved, JSON.stringify(reserved))
const transcript = []
const transport = new StdioClientTransport({
  command: process.execPath, args: ['mcp-server/index.mjs'], cwd: repo,
  env: { ...process.env, FLEET_ID: agent, FLEET_NAME: 'item9-plan-agent', FLEET_HARNESS: 'codex' },
  stderr: 'pipe',
})
transport.stderr.on('data', chunk => fs.appendFileSync(`${evidence}/plan-mcp.log`, chunk))
const client = new Client({ name: 'item9-plan-acceptance', version: '1.0' })
async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args })
  transcript.push({ name, args, result })
  fs.writeFileSync(`${evidence}/native-plan.json`, JSON.stringify(transcript, null, 2))
  assert.ok(!result.isError, JSON.stringify(result))
  return result.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
}
try {
  await client.connect(transport)
  const sourceUrl = `${server}/api/projects/${project}/source/rv-head-tail-slides.qmd`
  const source = await (await fetch(sourceUrl)).text()
  const early = 'The mean is a probability-weighted average.'
  const late = 'Only a two-row marginal table is needed.'
  const question = 'This is where we used independence.'
  for (const quote of [early, late, question]) assert.ok(source.includes(quote))
  const text = `${late}\n\n${early}\n\n${question}\n\n[Read the table](/docs/${project}/rv-head-tail-slides.html#rvm-count-table)`
  const since = new Date().toISOString()
  const sent = await request('chat', { from: 'fleet:item9-reader', to: agent, message: text, context: { doc: project } })
  assert.ok(sent.ok, JSON.stringify(sent))
  const id = sent.event_ids?.[0]
  assert.ok(id, JSON.stringify(sent))
  await tool('chat_mark', { message_id: id, quote: late, status: 'live', deck: project, slide_id: 'rvm-one-head' })
  await tool('chat_mark', { message_id: id, quote: early, status: 'live', deck: project, slide_id: 'rvm-count-table' })
  await tool('chat_mark', { message_id: id, quote: question, status: 'question', unplaced: true })
  const thread = await tool('thread', { message_id: id })
  assert.ok(thread.includes('⟦live'), thread)
  assert.ok(thread.includes('⟦question'), thread)
  assert.ok(thread.includes(`/docs/${project}/rv-head-tail-slides.html#rvm-count-table`), thread)
  const plan = await tool('chat_plan', { deck: project, since })
  assert.ok(plan.indexOf('slide #rvm-count-table') < plan.indexOf('slide #rvm-one-head'), plan)
  for (const quote of [early, late, question]) assert.ok(plan.includes(quote), plan)
  assert.ok(plan.includes('unplaced'), plan)
  assert.ok(plan.includes(`chat#${id}`), plan)
  const eventResponse = await (await fetch(`${server}/api/events/chat/${id}`)).json()
  const stored = eventResponse.event || eventResponse
  assert.equal(stored.text, text)
  assert.equal(await (await fetch(sourceUrl)).text(), source)
  fs.writeFileSync(`${evidence}/plan-event.json`, JSON.stringify(stored, null, 2))
  fs.writeFileSync(`${evidence}/plan-outcome.json`, JSON.stringify({
    sourceSha256: createHash('sha256').update(source).digest('hex'), sourceUnchanged: true,
    originalChatUnchanged: true, exactQuotes: true, deckOrder: true, unplacedQuestion: true,
    markedThreadRetainsLink: true, chatEventId: id,
  }, null, 2))
  console.log('Native chat_mark + chat_plan: exact quotes, deck order, unplaced question, event id, unchanged chat/source passed')
} finally {
  await client.close()
  wire.close()
}
