#!/usr/bin/env node
// node bin/client-profile-digest.mjs --base <configDir> --day YYYY-MM-DD [--audience human] [--repo <checkout>]
//
// Aggregates one UTC day of retained browser profiles (server/lib/client-profile-digest.mjs),
// writes <base>/client-evidence/digests/<audience>/<day>.json, and prints the digest, compared
// with the most recent earlier aggregate, on stdout. Read-only on the profiles themselves.
// The server runs it once a day under `nice`; it can also be run by hand.

import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { aggregateDay, renderDigest } from '../server/lib/client-profile-digest.mjs'
import { clientEvidenceDirFor } from '../server/lib/client-evidence-store.mjs'

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []))
const base = args.base
const day = args.day
const audience = args.audience || 'human'
const repo = args.repo || join(dirname(fileURLToPath(import.meta.url)), '..')
if (!base || !/^\d{4}-\d{2}-\d{2}$/.test(day || '')) {
  console.error(`usage: client-profile-digest --base <configDir> --day YYYY-MM-DD [--audience human] [--repo <checkout>]; got base=${JSON.stringify(base)} day=${JSON.stringify(day)}`)
  process.exit(2)
}
const run = promisify(execFile)
const evidence = clientEvidenceDirFor(base)
const digests = join(evidence, 'digests', audience)

const aggregate = await aggregateDay({
  dir: join(evidence, audience),
  day,
  readMap: async (sha, bundle) => JSON.parse(await readFile(join(base, 'source-maps', sha, `${bundle}.map`), 'utf8')),
  readSource: async (sha, path) => (await run('git', ['-C', repo, 'show', `${sha}:${path}`], { maxBuffer: 64 * 1024 * 1024 })).stdout,
})
await mkdir(digests, { recursive: true })
const earlier = (await readdir(digests)).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n) && n < `${day}.json`).sort()
const previous = earlier.length ? JSON.parse(await readFile(join(digests, earlier.at(-1)), 'utf8')) : null
const out = join(digests, `${day}.json`)
await writeFile(`${out}.partial`, JSON.stringify(aggregate))
await rename(`${out}.partial`, out)
process.stdout.write(renderDigest(aggregate, previous) + '\n')
