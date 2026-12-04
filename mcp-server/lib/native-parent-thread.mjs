import fs from 'node:fs'
import path from 'node:path'

export function matchesLocalParentThread(threadId, claudeSession, mintSessionId) {
  return Boolean(threadId && (threadId === claudeSession || threadId === mintSessionId))
}

export function parentTranscriptContainsToolUse(sessionPath, toolUseId) {
  if (!sessionPath || !toolUseId) return false
  let fd
  try {
    fd = fs.openSync(sessionPath, 'r')
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, 1024 * 1024)
    const buffer = Buffer.alloc(length)
    fs.readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8').includes(JSON.stringify(toolUseId))
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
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
