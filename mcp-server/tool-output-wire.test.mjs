import '../server/lib/test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('real stdio MCP advertises output and saves ref response bytes', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'output-wire-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  const backend = createServer((req, res) => {
    if (req.url === '/api/projects/output-wire/source/README.md') return res.end(source)
    if (req.url === '/api/projects/output-wire') {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ mainFile: 'README.md', pages: 1, buildStatus: 'ready' }))
    }
    res.statusCode = 404; res.end('Not found')
  })
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve))
  t.after(() => { backend.closeAllConnections(); backend.close() })
  const url = `http://127.0.0.1:${backend.address().port}`
  await writeFile(join(dir, 'daemon.yaml'), `environments:\n  default: output-wire\n  values:\n    output-wire:\n      database: ${url}\n      store: ${url}\n      licenseKey: ""\n`)
  await writeFile(join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [new URL('./index.mjs', import.meta.url).pathname], stderr: 'pipe',
    env: { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'output-wire', FLEET_ID: '', FLEET_HARNESS: 'claude', TLDA_TOKEN_AGENT: 'output-wire-token' },
  })
  let stderr = ''
  transport.stderr?.on('data', bytes => { stderr += bytes })
  const client = new Client({ name: 'output-wire-test', version: '1' })
  t.after(() => client.close())
  try { await client.connect(transport) } catch (error) { throw new Error(`${error.message}\n${stderr}`) }
  const catalog = await client.listTools()
  for (const tool of catalog.tools) assert.equal(tool.inputSchema.properties.output.type, 'string', tool.name)
  t.diagnostic(`Shared output catalog: ${catalog.tools.map(tool => tool.name).join(', ')}`)
  const call = output => client.callTool({ name: 'ref', arguments: { project: 'output-wire', ...(output ? { output } : {}) } })
  const context = await call()
  assert.ok(!context.isError, JSON.stringify(context))
  assert.match(context.content[0].text, /tlda/i)
  const destination = join(dir, 'readme.md')
  const saved = await call(destination)
  assert.equal(saved.content[0].text, destination)
  assert.deepEqual(await readFile(destination), Buffer.from(context.content.filter(block => block.type === 'text').map(block => block.text).join('')))
  const missing = join(dir, 'missing', 'readme.md')
  const failed = await call(missing)
  assert.equal(failed.isError, true)
  assert.ok(failed.content[0].text.includes(missing))
  assert.match(failed.content[0].text, /ENOENT/)
})
