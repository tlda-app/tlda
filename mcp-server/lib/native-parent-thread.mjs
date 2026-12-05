import fs from 'node:fs'
import path from 'node:path'

export function matchesLocalParentThread(threadId, claudeSession, mintSessionId) {
  return Boolean(threadId && (threadId === claudeSession || threadId === mintSessionId))
}

function tailIncludes(filePath, needle, maxBytes = 1024 * 1024) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    fs.readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8').includes(needle)
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function parentTranscriptContainsToolUse(sessionPath, toolUseId) {
  if (!sessionPath || !toolUseId) return false
  return tailIncludes(sessionPath, JSON.stringify(toolUseId))
}

// The native subagent whose transcript holds this tool use, by its Claude
// agent id (<session>/subagents/agent-<id>.jsonl), or null. The calling
// subagent wrote the tool use just now, so only the most recently written
// transcripts are looked at.
export function subagentForToolUse(sessionPath, toolUseId, { recent = 8 } = {}) {
  if (!sessionPath || !toolUseId) return null
  const dir = path.join(sessionPath.replace(/\.jsonl$/, ''), 'subagents')
  let files
  try {
    files = fs.readdirSync(dir).filter(name => /^agent-.+\.jsonl$/.test(name)).map(name => {
      let mtimeMs = 0
      try { mtimeMs = fs.statSync(path.join(dir, name)).mtimeMs } catch { /* removed since the listing: it sorts last and is read as empty */ }
      return { name, mtimeMs }
    })
  } catch {
    return null
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const needle = JSON.stringify(toolUseId)
  for (const { name } of files.slice(0, recent)) {
    if (tailIncludes(path.join(dir, name), needle, 512 * 1024)) return name.slice('agent-'.length, -'.jsonl'.length)
  }
  return null
}

// Claude Code writes each native subagent's transcript to
// <session>/subagents/agent-<id>.jsonl beside the parent's <session>.jsonl,
// before that subagent makes its first tool call. A session with none has no
// native child that could be calling, so a tool use missing from the parent's
// transcript tail is the parent racing its own transcript write -- asking the
// server then cost every ordinary agent a 2-5 s lookup, and refusing on its
// timeout refused ordinary calls (3791b8929). Unknown is not none.
export function sessionMayHaveNativeChildren(sessionPath) {
  if (!sessionPath) return true
  try {
    return fs.readdirSync(path.join(sessionPath.replace(/\.jsonl$/, ''), 'subagents'))
      .some(name => /^agent-.+\.jsonl$/.test(name))
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
}
