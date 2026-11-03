/**
 * Claims a staging directory, stages enough files that its removal takes a
 * measurable moment, announces that it is about to clean up, and then calls the
 * real `release()`. The test's SIGKILL lands during that deletion, which is the
 * interruption under test: cleanup is itself interruptible.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimPreviewWorkDir } from './preview-integration.mjs'

const { workDir, release } = await claimPreviewWorkDir(process.argv[2], { log: () => {} })
for (let dir = 0; dir < 40; dir++) {
  const staged = join(workDir, 'linked', `d${dir}`)
  mkdirSync(staged, { recursive: true })
  for (let file = 0; file < 60; file++) writeFileSync(join(staged, `f${file}`), 'staged bytes\n')
}
process.stdout.write(`${workDir}\n`)
await release()
process.stdout.write('cleaned\n')
