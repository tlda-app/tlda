/**
 * Claims a preview staging directory, stages a file in it, prints the path and
 * then waits to be killed. The test's SIGKILL is the interruption under test:
 * nothing here unwinds, exits or releases.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { claimPreviewWorkDir } from './preview-integration.mjs'

const { workDir } = await claimPreviewWorkDir(process.argv[2], { log: () => {} })
mkdirSync(join(workDir, 'linked'), { recursive: true })
writeFileSync(join(workDir, 'linked', 'staged.txt'), 'the bytes a killed run strands\n')
process.stdout.write(`${workDir}\n`)
setInterval(() => {}, 1000)
