#!/usr/bin/env node
// Sweep superseded build asset trees under <projects>/*/output/_assets, once,
// by the rule the server applies hourly (server/lib/asset-retention.mjs). For
// a server that is not running; a running server's own sweep takes the
// publication lock, which this process cannot.
//
// Usage:
//   node bin/sweep-superseded-assets.mjs <projectsDir> [--apply] [--min-age-hours 48]
//
// Without --apply it is a dry run that prints what would go. Exit 0 either way.
import { sweepSupersededAssets } from '../server/lib/asset-retention.mjs'

const args = process.argv.slice(2)
const projectsDir = args.find(a => !a.startsWith('--'))
const apply = args.includes('--apply')
const minAgeIdx = args.indexOf('--min-age-hours')
const minAgeMs = (minAgeIdx >= 0 ? Number(args[minAgeIdx + 1]) : 48) * 3600 * 1000
if (!projectsDir || !Number.isFinite(minAgeMs)) {
  console.error('usage: sweep-superseded-assets.mjs <projectsDir> [--apply] [--min-age-hours N]')
  process.exit(2)
}
const { removed, skippedProjects } = await sweepSupersededAssets(projectsDir, { apply, minAgeMs })
for (const tree of removed) console.log(`${apply ? 'removed' : 'would remove'} ${tree}`)
console.log(`${apply ? 'REMOVED' : 'DRY RUN'}: ${removed.length} trees; ${skippedProjects} projects skipped (page-info not fully time-keyed)`)
