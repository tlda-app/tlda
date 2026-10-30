#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { assemblePublishedSitePreview } from '../server/lib/publish-copy.mjs'

const args = process.argv.slice(2)
const options = {}
const allowed = new Set(['site', 'into', 'dist', 'config', 'course', 'existing-manifest', 'handout', 'solution', 'solution-sha256'])
const required = new Set(allowed)
allowed.add('frontend')
for (let i = 0; i < args.length; i += 2) {
  const key = args[i].replace(/^--/, '')
  if (!args[i].startsWith('--') || !allowed.has(key) || !args[i + 1] || options[key]) throw new Error(`Supply each required option once: ${[...allowed].map(key => '--' + key).join(' ')}`)
  options[key] = args[i + 1]
}
if ([...required].some(key => !options[key]) || !/^[0-9a-f]{64}$/.test(options['solution-sha256'])
  || (options.frontend && !['tlda', 'classroom'].includes(options.frontend))) throw new Error(`Supply each required option once and an accepted solution SHA256: ${[...required].map(key => '--' + key).join(' ')}; optional --frontend tlda|classroom`)
const existing = JSON.parse(await readFile(options['existing-manifest'], 'utf8'))
const entries = Object.entries(existing.documents || {})
if (entries.length !== 1) throw new Error('The existing file reader must name exactly one document')
const result = await assemblePublishedSitePreview({ siteDir: options.site, into: options.into, distDir: options.dist,
  configDir: options.config, courseId: options.course, document: { name: entries[0][0], record: entries[0][1] },
  frontend: options.frontend,
  requiredPages: [{ file: options.handout }, { file: options.solution, sha256: options['solution-sha256'] }] })
console.log(JSON.stringify({ prepared: true, pages: result.pages, skipped: result.skipped, rootSha256: result.inventory.rootSha256, files: result.inventory.files.length, output: options.into }))
