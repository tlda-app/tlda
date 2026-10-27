#!/usr/bin/env node
import { parseProposalRef, validateProposalUpdates } from '../server/lib/git-proposals.mjs'
import { requireSourceOperation } from '../shared/teaching-guard.mjs'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const input = Buffer.concat(chunks).toString('utf8')
const mode = process.argv[2]

try {
  if (mode === 'pre-receive') {
    await requireSourceOperation(process.env.TLDA_GIT_SOURCE_OPERATION, {
      override: process.env.TLDA_GIT_TEACHING_OVERRIDE === 'true',
      ...(process.env.TLDA_GIT_TEACHING_MESSAGE_ID ? { messageId: process.env.TLDA_GIT_TEACHING_MESSAGE_ID } : {}),
    }, process.env.TLDA_GIT_PROJECT)
    await validateProposalUpdates({
      gitDir: process.env.GIT_DIR,
      project: process.env.TLDA_GIT_PROJECT,
      daemonId: process.env.TLDA_GIT_DAEMON_ID,
      input,
    })
  } else if (mode === 'post-receive') {
    for (const line of input.trim().split('\n').filter(Boolean)) {
      const [, revision, ref] = line.trim().split(/\s+/)
      if (!parseProposalRef(ref, process.env.TLDA_GIT_DAEMON_ID)) continue
      process.stdout.write(`SubmittedToBuildQueue ${revision}\n`)
    }
  } else {
    throw new Error(`unknown proposal hook mode: ${mode}`)
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
