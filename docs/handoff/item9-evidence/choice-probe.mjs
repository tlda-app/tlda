import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright'

const evidence = process.env.TLDA_ITEM9_EVIDENCE || '/tmp/tlda-item9-evidence'
fs.mkdirSync(evidence, { recursive: true })
assert.ok(process.env.TLDA_CONFIG_DIR && process.env.TLDA_ENV, 'Use an isolated item9 config')
const { getServerUrl, getFleetServerUrl } = await import('../../../shared/config.mjs')
assert.equal(getServerUrl(), 'http://127.0.0.1:5189')
assert.equal(getFleetServerUrl(), 'http://127.0.0.1:5189')
const repo = fileURLToPath(new URL('../../../', import.meta.url))
const project = 'item9-chat-reading'
const server = 'http://127.0.0.1:5189'
const transcript = []
const transport = new StdioClientTransport({
  command: process.execPath, args: ['mcp-server/index.mjs'], cwd: repo,
  env: { ...process.env, FLEET_ID: 'fleet:item9-reader', FLEET_NAME: 'item9-reader', FLEET_HARNESS: 'codex' },
  stderr: 'pipe',
})
transport.stderr.on('data', chunk => fs.appendFileSync(`${evidence}/mcp.log`, chunk))
const client = new Client({ name: 'item9-acceptance', version: '1.0' })
let browser
async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args })
  transcript.push({ name, args, result })
  fs.writeFileSync(`${evidence}/native-mcp.json`, JSON.stringify(transcript, null, 2))
  assert.ok(!result.isError, JSON.stringify(result))
  return result.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
}
async function waitChoice(shapeId, selectedChoice) {
  const deadline = Date.now() + 5000
  for (;;) {
    const shapes = await (await fetch(`${server}/api/projects/${project}/shapes?type=math-note`)).json()
    if (shapes.find(s => s.id === shapeId)?.props.selectedChoice === selectedChoice) return
    assert.ok(Date.now() < deadline, 'choice did not reach the server list')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}
try {
  await client.connect(transport)
  const sourceBefore = await (await fetch(`${server}/api/projects/${project}/source/chat-rendering.md`)).text()
  const material = await tool('ref', { project, file: 'chat-rendering.md', startLine: 1, endLine: 18 })
  assert.match(material, /Chat rendering and the scroll model/)
  const noteText = 'Keep **the author’s words** and [the passage](/docs/item9-chat-reading/index.html#L20).'
  const existing = await (await fetch(`${server}/api/projects/${project}/shapes?type=math-note`)).json()
  const matching = existing.find(s => s.props.text === noteText)
  const created = matching ? `Created ${matching.id}` : await tool('note', { project, page: 1, text: noteText, choices: ['Keep wording', 'Read the passage'], color: 'orange' })
  const shapeId = created.match(/Created (shape:\S+)/)?.[1]
  assert.ok(shapeId, created)
  const initial = await tool('annotations', { project, type: ['note'] })
  assert.ok(initial.includes('choices: Keep wording | Read the passage'), initial)
  assert.ok(initial.includes(noteText), initial)
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } })
  page.on('pageerror', error => fs.appendFileSync(`${evidence}/browser-errors.log`, error.stack + '\n'))
  await page.goto(`${server}/?project=${project}&name=item9-reader`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Keep wording', exact: true }).waitFor({ timeout: 15000 })
  if (initial.includes('selected: Keep wording')) {
    await page.getByRole('button', { name: 'Keep wording', exact: true }).click()
    await waitChoice(shapeId, -1)
  }
  if (initial.includes('selected: Read the passage')) {
    await page.getByRole('button', { name: 'Read the passage', exact: true }).click()
    await waitChoice(shapeId, -1)
  }
  assert.ok(!(await tool('annotations', { project, type: ['note'] })).includes('selected:'))
  await page.screenshot({ path: `${evidence}/before.png` })
  fs.writeFileSync(`${evidence}/browser-before.txt`, await page.locator('body').innerText())
  console.log('native retrieval and unselected choices passed; browser loaded')
  const first = page.getByRole('button', { name: 'Keep wording', exact: true })
  const hit = await first.evaluate(el => {
    const r = el.getBoundingClientRect()
    return { button: r.toJSON(), hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.tagName }
  })
  assert.equal(hit.hit, 'BUTTON')
  fs.writeFileSync(`${evidence}/first-button-after.json`, JSON.stringify(hit, null, 2))
  await first.click({ timeout: 20000 })
  await waitChoice(shapeId, 0)
  await page.screenshot({ path: `${evidence}/after.png` })
  const selected = await tool('annotations', { project, type: ['note'] })
  assert.ok(selected.includes('selected: Keep wording'), selected)
  await first.click()
  await waitChoice(shapeId, -1)
  await page.screenshot({ path: `${evidence}/cleared.png` })
  const cleared = await tool('annotations', { project, type: ['note'] })
  assert.ok(!cleared.includes('selected:'), cleared)
  const iframe = page.locator('iframe[title="HTML document page: chat-rendering.md"]').first()
  assert.equal(await iframe.evaluate(el => getComputedStyle(el).pointerEvents), 'auto')
  const frame = await (await iframe.elementHandle()).contentFrame()
  await frame.evaluate(() => {
    window.item9PointerDowns = 0
    window.addEventListener('pointerdown', () => window.item9PointerDowns++)
  })
  await frame.getByRole('heading', { name: 'Chat rendering and the scroll model', exact: true }).dblclick()
  assert.ok(await frame.evaluate(() => window.item9PointerDowns >= 2))
  assert.ok(await frame.evaluate(() => window.getSelection().toString().length > 0))
  const href = await page.getByRole('link', { name: 'the passage', exact: true }).getAttribute('href')
  assert.equal(href, '/docs/item9-chat-reading/index.html#L20')
  const linkedMaterial = await browser.newPage()
  await linkedMaterial.goto(new URL(href, server).href, { waitUntil: 'domcontentloaded' })
  await linkedMaterial.getByRole('heading', { name: 'Chat rendering and the scroll model', exact: true }).waitFor()
  await linkedMaterial.close()
  const sourceAfter = await (await fetch(`${server}/api/projects/${project}/source/chat-rendering.md`)).text()
  assert.equal(sourceAfter, sourceBefore)
  const shape = await (await fetch(`${server}/api/projects/${project}/shapes/${encodeURIComponent(shapeId)}`)).json()
  assert.equal(shape.props.text, noteText)
  assert.equal((await (await fetch(`${server}/api/projects/${project}/shapes`)).json()).find(s => s.type === 'html-page').isLocked, true)
  const touch = await browser.newContext({ viewport: { width: 1600, height: 1100 }, hasTouch: true })
  const touchPage = await touch.newPage()
  await touchPage.goto(`${server}/?project=${project}&name=item9-reader`, { waitUntil: 'domcontentloaded' })
  const touchFirst = touchPage.getByRole('button', { name: 'Keep wording', exact: true })
  await touchFirst.tap()
  await waitChoice(shapeId, 0)
  await touchFirst.tap()
  await waitChoice(shapeId, -1)
  await touch.close()
  assert.equal(await (await fetch(`${server}/api/projects/${project}/source/chat-rendering.md`)).text(), sourceBefore)
  fs.writeFileSync(`${evidence}/choice-outcome.json`, JSON.stringify({
    sourceSha256: createHash('sha256').update(sourceBefore).digest('hex'), sourceUnchanged: true,
    noteTextUnchanged: true, pageLocked: true, firstChoiceMouseSelectAndClear: true,
    firstChoiceTouchSelectAndClear: true, iframePointerEvents: 'auto', iframeTextSelection: true,
    noteLinkHrefUnchanged: true, linkDestinationRendered: true,
  }, null, 2))
  console.log('native MCP + first choice mouse/touch select/clear + iframe text selection + preserved link destination/render + unchanged source/note + locked page passed')
} finally {
  await browser?.close()
  await client.close()
}
