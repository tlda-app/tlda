// A stdio MCP server that takes SLOW_MCP_DELAY_MS to answer initialize and
// records Claude's tool listing the way mcp-server/index.mjs does.
import { markMcpToolsListed } from '../../shared/mcp-ready.mjs'

const delay = Number(process.env.SLOW_MCP_DELAY_MS || 6000)
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
let buffer = ''
process.stdin.on('data', async (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      await new Promise((resolve) => setTimeout(resolve, delay))
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'slowtlda', version: '1' } } })
    } else if (message.method === 'tools/list') {
      markMcpToolsListed(process.env.FLEET_MCP_READY_FILE)
      send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'login', description: 'Log in to the fleet.', inputSchema: { type: 'object', properties: {} } }] } })
    } else if (message.id !== undefined && message.method) {
      send({ jsonrpc: '2.0', id: message.id, result: {} })
    }
  }
})
