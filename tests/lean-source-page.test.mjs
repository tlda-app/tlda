import assert from 'node:assert/strict'
import test from 'node:test'
import { sendLeanSourcePage } from '../server/lib/lean-source-page.mjs'

const response = () => {
  const res = { statusCode: 200, headers: {}, kind: '', body: '' }
  res.status = code => { res.statusCode = code; return res }
  res.set = headers => { Object.assign(res.headers, headers); return res }
  res.type = kind => { res.kind = kind; return res }
  res.send = body => { res.body = body; return res }
  return res
}
const source = '-- header\ntheorem t : True := trivial\n-- <tail> & more\n'

test('a shared Lean file without a line is shown whole, escaped, with nothing marked', async () => {
  const res = await sendLeanSourcePage(response(), '/uploads/1795-plain.lean', {}, async () => source)
  assert.equal(res.statusCode, 200)
  assert.equal(res.kind, 'html')
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
  assert.match(res.headers['Content-Security-Policy'], /^sandbox;/)
  assert.match(res.body, /<header>1795-plain\.lean<\/header>/, 'the file name, not its server path')
  assert.ok(res.body.includes('<pre>-- header\ntheorem t : True := trivial\n-- &lt;tail&gt; &amp; more\n</pre>'))
  assert.ok(!res.body.includes('<mark'))
})

test('a cited line is still marked, and a line past the end or a non-Lean file is refused', async () => {
  const cited = await sendLeanSourcePage(response(), '/uploads/plain.lean', { line: '2' }, async () => source)
  assert.match(cited.body, /<mark id="L2">theorem t : True := trivial<\/mark>/)
  assert.equal((await sendLeanSourcePage(response(), '/uploads/plain.lean', { line: '9' }, async () => source)).statusCode, 404)
  assert.equal((await sendLeanSourcePage(response(), '/uploads/notes.txt', {}, async () => source)).statusCode, 400)
  assert.equal((await sendLeanSourcePage(response(), '/uploads/plain.lean', { line: 'x' }, async () => source)).statusCode, 400)
})
