/**
 * Claims a preview staging directory, stages a file in it, prints the path and
 * then waits to be killed, before cleanup starts. Neither signal calls our
 * release(): SIGTERM runs proper-lockfile's exit handler; SIGKILL cannot.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { claimPreviewWorkDir } from './preview-integration.mjs'

const { workDir } = await claimPreviewWorkDir(process.argv[2], { log: () => {} })
mkdirSync(join(workDir, 'linked'), { recursive: true })
writeFileSync(join(workDir, 'linked', 'staged.txt'), 'the bytes a killed run strands\n')
process.stdout.write(`${workDir}\n`)
setInterval(() => {}, 1000)
