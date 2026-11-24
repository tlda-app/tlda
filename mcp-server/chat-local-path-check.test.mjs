// The sender-side file-reference check in the MCP `chat` tool: a path the
// message names must be a file on the sender's own machine. The checks run in
// a child process whose parent (this process) sits in a temp working
// directory, because the MCP reads the agent's cwd from its parent process.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const FIX = "write the file's path relative to your working directory and it uploads"

if (process.env.CHAT_LOCAL_PATH_CHECK_CWD) {
  await runChecks(process.env.CHAT_LOCAL_PATH_CHECK_CWD)
} else {
  test('chat refuses a file reference missing on the sender machine, and nothing else', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'chat-local-path-check-')))
    const previous = process.cwd()
    try {
      process.chdir(cwd)
      const env = { ...process.env, PWD: cwd, CHAT_LOCAL_PATH_CHECK_CWD: cwd }
      delete env.NODE_TEST_CONTEXT
      const run = spawnSync(process.execPath, ['--test-reporter=tap', fileURLToPath(import.meta.url)], { cwd, env, encoding: 'utf8', timeout: 120_000 })
      // The child reports in TAP, asked for explicitly: the default reporter's
      // summary differs across Node versions (`# pass 10` vs `ℹ pass 10`).
      // Ten checks, each must pass.
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
      assert.match(run.stdout, /^# pass 10$/m, run.stdout)
      assert.match(run.stdout, /^# fail 0$/m, run.stdout)
    } finally {
      process.chdir(previous)
      rmSync(cwd, { recursive: true, force: true })
    }
  })
}

async function runChecks(cwd) {
  const { createServer } = await import('node:http')
  const uploads = []
  const upload = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const name = decodeURIComponent(req.headers['x-filename'] || 'file')
      uploads.push(name)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ url: `/api/file?path=/uploads/${uploads.length}-${name}` }))
    })
  })
  await new Promise(resolve => upload.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${upload.address().port}`
  const config = join(cwd, '.config')
  mkdirSync(config, { recursive: true })
  process.env.FLEET_ID = 'fleet:sender'
  process.env.TLDA_CONFIG_DIR = config
  process.env.TLDA_ENV = 'chat-local-path-check'
  writeFileSync(join(config, 'daemon.yaml'), `environments:
  default: chat-local-path-check
  values:
    chat-local-path-check:
      database: ${origin}
      store: ${origin}
      licenseKey: ""
`)
  writeFileSync(join(config, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
  process.env.TLDA_TOKEN_AGENT = 'chat-local-path-check-control'
  mkdirSync(join(cwd, 'notes'), { recursive: true })
  writeFileSync(join(cwd, 'notes', 'present.md'), '# Present\n')
  mkdirSync(join(cwd, 'revision', 'appendix_folder'), { recursive: true })
  writeFileSync(join(cwd, 'revision', 'appendix_folder', 'appendix_b.tex'), '\\section{B}\n')
  const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

  let senderHuman = false
  let sent = []
  __setFleetTransportForTest({
    ephemeral: async (operation, payload) => {
      if (operation === 'store-agents-by-ids') {
        return payload.ids.map(id => ({ id, friendly_name: id.slice(6), status: 'awake', human: id === 'fleet:sender' ? senderHuman : false }))
      }
      if (operation === 'resolve-agent') return { agent: { id: 'fleet:reader', friendly_name: 'reader', status: 'awake' } }
      return null
    },
    durable: async (operation, payload) => {
      sent.push({ operation, payload })
      if (operation === 'chat') return { ok: true, event_ids: [100 + sent.length] }
      if (operation === 'amend') return { ok: true, event_id: 1, amend_id: 2 }
      throw new Error(`unexpected durable ${operation}`)
    },
  })
  const textOf = result => result.content.map(c => c.text || '').join('\n')
  const chat = async args => {
    sent = []
    const result = await handleFleetTool('chat', { to: 'fleet:reader', ...args })
    return { result, text: textOf(result), sent }
  }
  const refusal = (...paths) => `⚠ Message NOT sent — ${paths.length === 1 ? 'a file it names is' : `${paths.length} files it names are`} not on this machine:\n`
    + paths.map(p => `- no file at ${p} (resolved against cwd ${cwd}); ${FIX}`).join('\n')

  const absent = join(cwd, 'no-such-dir', 'gone.md')

  await test('a missing relative path is refused, verbatim, and nothing is sent', async () => {
    const r = await chat({ message: 'The outline is in notes/outline-S8-S9.md for you.' })
    assert.equal(r.text, refusal(join(cwd, 'notes', 'outline-S8-S9.md')))
    assert.equal(r.result.isError, true)
    assert.deepEqual(r.sent, [])
  })

  await test('a missing absolute path is refused', async () => {
    const r = await chat({ message: `See ${absent} and notes/missing.md.` })
    assert.equal(r.text, refusal(absent, join(cwd, 'notes', 'missing.md')))
    assert.deepEqual(r.sent, [])
  })

  await test('a missing path in inline code is refused', async () => {
    const r = await chat({ message: 'Edited `notes/also-missing.md:12` today.' })
    assert.equal(r.text, refusal(join(cwd, 'notes', 'also-missing.md')))
    assert.deepEqual(r.sent, [])
  })

  await test('an existing relative path still uploads, though no server holds it', async () => {
    const before = uploads.length
    const r = await chat({ message: 'Read notes/present.md please.' })
    assert.equal(r.result.isError, undefined, r.text)
    const body = r.sent.find(s => s.operation === 'chat')?.payload
    assert.ok(body, r.text)
    assert.equal(body.message, 'Read {{att:0}} please.')
    assert.equal(body.inline_attachments[0].path, join(cwd, 'notes', 'present.md'))
    assert.match(body.inline_attachments[0].url, /\/api\/file\?path=\/uploads\//)
    assert.equal(uploads.length, before + 1)
  })

  await test('fenced blocks, URLs and an existing quoted path are not refused', async () => {
    const r = await chat({ message: 'Ran:\n\n```\ncat notes/missing-in-fence.md\n```\n\nsee https://example.com/x/readme.md and `notes/present.md`' })
    assert.equal(r.result.isError, undefined, r.text)
    assert.ok(r.sent.some(s => s.operation === 'chat'), r.text)
  })

  await test('a prose word shaped like a file name is not a path', async () => {
    const r = await chat({ message: 'Built with node.js today.' })
    assert.equal(r.result.isError, undefined, r.text)
    assert.ok(r.sent.some(s => s.operation === 'chat'), r.text)
  })

  await test('a backticked bare name that does not resolve is refused', async () => {
    const r = await chat({ message: 'Section S3 is in `appendix_b.tex`.' })
    assert.equal(r.text, refusal(join(cwd, 'appendix_b.tex')))
    assert.deepEqual(r.sent, [])
  })

  await test('a backticked path that resolves is accepted', async () => {
    const r = await chat({ message: 'Section S3 is in `revision/appendix_folder/appendix_b.tex`.' })
    assert.equal(r.result.isError, undefined, r.text)
    assert.ok(r.sent.some(s => s.operation === 'chat'), r.text)
  })

  await test('a human sender is not checked', async () => {
    senderHuman = true
    try {
      const r = await chat({ message: 'The outline is in notes/outline-S8-S9.md for you.' })
      assert.ok(r.sent.some(s => s.operation === 'chat'), r.text)
    } finally { senderHuman = false }
  })

  await test('an amend is not checked', async () => {
    const r = await chat({ amend_id: 7, message: 'Fixed: notes/outline-S8-S9.md' })
    assert.ok(r.sent.some(s => s.operation === 'amend'), r.text)
  })
  upload.close()
}
