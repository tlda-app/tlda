// Read the same book specification and bindings as the app, without rendering.
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { CONFIG_DIR, getActiveEnvName } from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { bookSourceBindings } from '../cli/lib/book-path.mjs'
import { deriveCourseBookSpec } from '../shared/course-book-spec.mjs'
import { bookItemProjectName } from '../shared/quarto-project-config.mjs'

const [directory, ...extra] = process.argv.slice(2)
if (!directory || extra.length) throw new Error('usage: class-publish-spec.mjs <bound-index-checkout>')
const root = realpathSync(directory)
let environment
try { environment = getActiveEnvName() || 'default' }
catch { environment = process.env.TLDA_ENV || 'default' }
const rows = bookSourceBindings(CONFIG_DIR, daemonStateSuffix(environment))
const bindings = {}
const sourcePaths = {}
const sourceOwners = {}
for (const row of rows) {
  if (bindings[row.name] && realpathSync(bindings[row.name].sourceDir) !== realpathSync(row.sourceDir)) {
    throw new Error(`Ambiguous source binding for ${row.name}`)
  }
  bindings[row.name] = row
  for (const entry of row.documentRoots) {
    const path = typeof entry === 'string' ? entry : entry?.path
    if (typeof path === 'string' && path.endsWith('.qmd') && bookItemProjectName(path) === row.name) {
      if (path.startsWith('/') || path.split(/[\\/]/).includes('..')) throw new Error(`Invalid source root: ${path}`)
      sourcePaths[path] = resolve(row.sourceDir, path)
      sourceOwners[path] = row.name
    }
  }
}
if (!bindings.index || realpathSync(bindings.index.sourceDir) !== root) throw new Error('Index binding changed before preparation')
const spec = await deriveCourseBookSpec(root, { sourceBindings: bindings })
console.log(JSON.stringify({ ...spec, sourcePaths, sourceOwners }))
