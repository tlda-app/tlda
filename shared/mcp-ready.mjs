// The moment a Claude session can call its tlda tools.
//
// A launch types its kickoff ("Call login()…") into the session. Typed before
// Claude has listed the tlda MCP's tools, the turn runs without them: a resumed
// session is told the server is disconnected and not to search for its tools,
// and the agent refuses its kickoff and every notice after it. Claude's prompt
// appears well before that (the MCP took 5.9s to connect on the Mini, the
// prompt is up in about one), and the server learns of the MCP's fleet channel
// as soon as the MCP process starts, before Claude's handshake. What says the
// tools are there is Claude asking the MCP for them, so the MCP records that,
// and the launcher waits for the record.
//
// Each launch names a fresh file and hands it only to the MCP it spawns, so a
// record can come from no other launch: not one of the same session name on
// another tmux socket, and not a late write from an earlier MCP of the same
// session. The file lives under the fence's temp root, which a fenced agent
// may write.
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'

export const MCP_READY_ROOT = '/tmp/tlda-fence-env/mcp-ready'

/** A readiness file no earlier launch has named. */
export function newMcpReadyFile() {
  return path.join(MCP_READY_ROOT, `${randomUUID()}.json`)
}

/** The MCP side: Claude has listed the tools. Written once; never throws. */
export function markMcpToolsListed(file, { pid = process.pid, now = () => new Date() } = {}) {
  if (!file) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ pid, listedAt: now().toISOString() }))
    return true
  } catch (error) {
    process.stderr.write(`[mcp-ready] could not record the tool listing at ${file}: ${error.message}\n`)
    return false
  }
}

/** Once the kickoff is delivered the record has done its job. */
export function discardMcpReady(file) {
  try { fs.rmSync(file, { force: true }) } catch { /* a leftover file gates nothing */ }
}

/** Whether this launch's MCP has had its tools listed. */
export function mcpToolsListed(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}
