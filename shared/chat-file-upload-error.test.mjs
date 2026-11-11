// An upload that cannot connect says why, not "fetch failed".
// 2026-11-11: two chat references reached readers with no link, and the only
// record of each upload failure was "(fetch failed)".
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import test from 'node:test'
import { uploadBufferToServer } from './chat-file-processing.mjs'

test('a refused upload names the address, the time and the refusal', async () => {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  await assert.rejects(
    uploadBufferToServer(Buffer.from('x'), 'notes.md', `http://127.0.0.1:${port}`),
    error => {
      assert.match(error.message, new RegExp(`POST http://127\\.0\\.0\\.1:${port}/api/upload at \\d{4}-\\d\\d-\\d\\dT[^ ]+ failed: ECONNREFUSED`))
      assert.doesNotMatch(error.message, /^fetch failed$/)
      return true
    },
  )
})

test('an answer without a url, or not JSON, names the address and the status', async () => {
  const { createServer: createHttpServer } = await import('node:http')
  for (const [body, expected] of [['{}', /answered HTTP 200 without a url/], ['<html>', /answered HTTP 200 with a body that is not JSON/]]) {
    const server = createHttpServer((req, res) => { req.resume(); req.on('end', () => res.end(body)) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    try {
      await assert.rejects(uploadBufferToServer(Buffer.from('x'), 'notes.md', `http://127.0.0.1:${port}`), error => {
        assert.match(error.message, new RegExp(`POST http://127\\.0\\.0\\.1:${port}/api/upload at \\S+ `))
        assert.match(error.message, expected)
        return true
      })
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  }
})
