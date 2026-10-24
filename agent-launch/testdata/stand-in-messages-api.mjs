// Stands in for the Messages API: appends one JSON line per request to
// STAND_IN_API_LOG (whether it offered the slowtlda tools, whether it told the
// model a server was unavailable) and answers every turn with "ok".
import http from 'node:http'
import { appendFileSync } from 'node:fs'

const log = (entry) => appendFileSync(process.env.STAND_IN_API_LOG, `${JSON.stringify(entry)}\n`)
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    let request = {}
    try { request = JSON.parse(body) } catch { /* recorded as no tools */ }
    log({
      at: Date.now(),
      toolCount: Array.isArray(request.tools) ? request.tools.length : 0,
      offersSlowTools: body.includes('mcp__slowtlda'),
      saysUnavailable: /no longer available|still connecting|disconnected/i.test(body),
      asksLogin: body.includes('Call login()'),
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    event('message_start', { type: 'message_start', message: { id: 'msg_stand_in', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
    event('content_block_stop', { type: 'content_block_stop', index: 0 })
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
    event('message_stop', { type: 'message_stop' })
    res.end()
  })
})
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`))
