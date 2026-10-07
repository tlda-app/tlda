#!/usr/bin/env node
/**
 * PostToolUse hook: after an edit lands, print the reread notice
 * (docs/spec/reread-notice.md) — the `rereadNotice` text from daemon.yaml,
 * defaulting to Skip's rereading test verbatim. Post, not pre: a pre-edit
 * block is the refused route, and the thing to reread has to be sitting there
 * with the means to fix it (re-edit).
 *
 * Reads the hook payload from STDIN. Claude Code does not set
 * $CLAUDE_TOOL_INPUT — the 2026-09-06 bracket-fixer read that variable and
 * never fired. A hook that cannot see its input fails silent, never loud:
 * every unexpected condition below exits 0 with no output, except a malformed
 * rereadNotice block, which prints its reason so the outage is visible
 * (AGENTS.md §Failure messages).
 */

import { getRereadNotice } from '../shared/config.mjs'

// Tools that put bytes into a file. region_transfer is absent on purpose: it
// moves bytes the agent already read, so there is nothing new to reread.
const GUARDED = new Set(['Edit', 'MultiEdit', 'Write'])

setTimeout(() => process.exit(0), 5000)

let input = {}
try {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  input = JSON.parse(Buffer.concat(chunks).toString())
} catch {
  process.exit(0)
}

const toolName = input.tool_name || ''
if (!GUARDED.has(toolName)) process.exit(0)

const filePath = input.tool_input?.file_path || input.tool_input?.path || ''
const ext = filePath.includes('.') ? filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase() : ''

let reread
try {
  reread = getRereadNotice()
} catch (e) {
  // The edit surface is unusable without its config, and the failure is
  // machine-wide rather than file-specific — print the reason on every guarded
  // edit until it is fixed, rather than swallowing it.
  process.stdout.write(`reread notice disabled: ${e.message}\n`)
  process.exit(0)
}
if (!reread.text || !reread.surfaces.includes('edit')) process.exit(0)
if (!ext || !reread.editExtensions.includes(ext)) process.exit(0)

// Verbatim: `{amend}` expands to a chat call, and there is no message id on
// the edit path, so a custom text carrying it prints as written.
process.stdout.write(`${reread.text}\n`)
process.exit(0)
