// Read the same book specification and bindings as the app, without rendering.
// Each member comes from its live source: its bound checkout, else course main.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { CONFIG_DIR, getActiveEnvName } from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { bookGit, bookSourceBindings, localMountedPath } from '../cli/lib/book-path.mjs'
import { courseItemPlacement, courseMainWorktree, deriveCourseBookSpec, liveCourseSources } from '../shared/course-book-spec.mjs'

/** The class publisher's book specification for the bound index checkout `directory`. */
export async function prepareClassPublishSpec(directory) {
  const root = realpathSync(directory)
  let environment
  try { environment = getActiveEnvName() || 'default' }
  catch { environment = process.env.TLDA_ENV || 'default' }
  const rows = bookSourceBindings(CONFIG_DIR, daemonStateSuffix(environment))
  const bindings = {}
  for (const row of rows) {
    if (bindings[row.name] && realpathSync(bindings[row.name].sourceDir) !== realpathSync(row.sourceDir)) {
      throw new Error(`Ambiguous source binding for ${row.name}`)
    }
    bindings[row.name] = row
  }
  if (!bindings.index || realpathSync(bindings.index.sourceDir) !== root) throw new Error('Index binding changed before preparation')
  const mainPath = courseMainWorktree(root, { git: bookGit })
  if (!mainPath) throw new Error(`No worktree of course main exists for ${root}; create one with: git -C ${root} worktree add <path> main`)
  const main = localMountedPath(mainPath)
  const dirty = bookGit(main, ['status', '--porcelain', '--untracked-files=no'])
  if (dirty) throw new Error(`Course main worktree ${main} has tracked changes, so its files are not main:\n${dirty}`)
  const { files, paths: sourcePaths, owners: sourceOwners } = liveCourseSources(bindings, main, {
    git: bookGit, resolvePath: path => localMountedPath(path, { allowMissing: true }),
  })
  // A scheduled deliverable whose only copy sits in another item's project is
  // read by nothing here: its own project's source is absent, so the schedule
  // would withhold it with no message. Refuse, naming where it actually is.
  const placement = courseItemPlacement(bindings, main, {
    git: bookGit, resolvePath: path => localMountedPath(path, { allowMissing: true }),
  })
  if (placement.errors.length) {
    throw new Error(`Course items are in the wrong projects (observed ${new Date().toISOString()} from ${main} and the source bindings); nothing was prepared:\n`
      + placement.errors.map(error => `  - ${error.message}`).join('\n'))
  }
  const spec = await deriveCourseBookSpec(root, { sourceFiles: files })
  return { ...spec, sourcePaths, sourceOwners }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, ...extra] = process.argv.slice(2)
  if (!directory || extra.length) throw new Error('usage: class-publish-spec.mjs <bound-index-checkout>')
  console.log(JSON.stringify(await prepareClassPublishSpec(directory)))
}
