// Renaming a project's name in one linked checkout: the daemon side of a
// project rename. The checkout's refs, its work branch, its `tlda` remote and
// the binding key all carry the name; this moves each one to the new name.
//
// No journal. Every step reads the world first and does only what is not yet
// done, so running it again after a stop at any step converges on the same
// end state. Every precondition is checked before anything changes, and a
// state that could have been made by something other than an interrupted
// rename of exactly these two names is refused, naming what was observed.
import { safeRefPart } from './git-project-sync.mjs'

const NAME = /^[a-z0-9][a-z0-9-]*$/
// The refs this checkout keeps under the project's name. `refs/tlda/applied/`
// is keyed by the binding id, which the rename keeps, and `refs/tlda/source/`
// lives on the server.
const PREFIXES = ['refs/heads/tlda/', 'refs/tlda/project/', 'refs/tlda/fetched/']
const ZERO = '0000000000000000000000000000000000000000'

export const RENAME_STEPS = ['create-new-refs', 'move-head', 'set-remote', 'rekey-binding', 'delete-old-refs']

/**
 * @param sourceDir   the bound checkout (a worktree or a plain repository)
 * @param from, to    the project's current and new names
 * @param git         async (args) => stdout, run in sourceDir; throws on failure
 * @param readBindings, writeBindings   the daemon's source-bindings object
 * @param remoteUrl   the `tlda` remote URL for the new name, with credentials
 * @param credentialFree  (url) => url without credentials, for comparing
 * @param afterStep   test hook, called with each step's name once it is done
 */
export async function renameLocalProjectName({ sourceDir, from, to, git, readBindings, writeBindings, remoteUrl, oldRemoteUrl, credentialFree, afterStep = () => {} }) {
  if (!from || !to || from === to) throw new Error(`rename needs two different names (got "${from}" and "${to}")`)
  if (!NAME.test(to)) throw new Error(`"${to}" is not a project name: it must match ${NAME}`)
  const oldPart = safeRefPart(from)
  const newPart = safeRefPart(to)
  if (oldPart === newPart) throw new Error(`"${from}" and "${to}" name the same refs (${newPart}); nothing to rename`)
  const rev = async ref => { try { return (await git(['rev-parse', '--verify', '-q', ref])).trim() || null } catch { return null } }
  const head = async () => { try { return (await git(['symbolic-ref', '-q', 'HEAD'])).trim() } catch { return null } }

  // ---- read everything, refuse before changing anything -------------------
  const refs = []
  for (const prefix of PREFIXES) {
    const oldRef = prefix + oldPart, newRef = prefix + newPart
    const [oldSha, newSha] = [await rev(oldRef), await rev(newRef)]
    if (oldSha && newSha && oldSha !== newSha) {
      throw new Error(`${from} → ${to} refused, nothing changed: ${newRef} already exists at ${newSha} while ${oldRef} is at ${oldSha}`)
    }
    refs.push({ prefix, oldRef, newRef, oldSha, newSha })
  }
  const oldBranch = `refs/heads/tlda/${oldPart}`, newBranch = `refs/heads/tlda/${newPart}`
  const worktrees = (await git(['worktree', 'list', '--porcelain'])).split('\n\n').filter(Boolean)
  const here = (await git(['rev-parse', '--path-format=absolute', '--show-toplevel'])).trim()
  for (const block of worktrees) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1]
    const branch = /^branch (.+)$/m.exec(block)?.[1]
    if (dir && dir !== here && (branch === oldBranch || branch === newBranch)) {
      throw new Error(`${from} → ${to} refused, nothing changed: another worktree, ${dir}, has ${branch} checked out`)
    }
  }
  const bindings = readBindings()
  const bound = bindings[from], boundNew = bindings[to]
  const dirOf = value => (typeof value === 'string' ? value : value?.sourceDir) || null
  if (!bound && !boundNew) throw new Error(`${from} → ${to} refused, nothing changed: no binding for either name on this machine`)
  if (boundNew && bound && !(dirOf(bound) === dirOf(boundNew) && bound.bindingId === boundNew.bindingId)) {
    throw new Error(`${from} → ${to} refused, nothing changed: "${to}" is already bound to ${dirOf(boundNew)} (binding ${boundNew.bindingId || 'without id'})`)
  }
  const boundDir = dirOf(bound || boundNew)
  const resolvedBound = await (async () => { try { return (await git(['-C', boundDir, 'rev-parse', '--path-format=absolute', '--show-toplevel'])).trim() } catch { return null } })()
  if (resolvedBound !== here) {
    throw new Error(`${from} → ${to} refused, nothing changed: the binding is for ${boundDir}, not this checkout ${here}`)
  }
  const merging = await rev('MERGE_HEAD')
  if (merging) throw new Error(`${from} → ${to} refused, nothing changed: a merge is in progress in ${here} (MERGE_HEAD ${merging})`)
  const current = await (async () => { try { return (await git(['remote', 'get-url', 'tlda'])).trim() } catch { return null } })()
  const remoteState = !current ? 'absent'
    : credentialFree(current) === credentialFree(remoteUrl) ? 'new'
    : oldRemoteUrl && credentialFree(current) === credentialFree(oldRemoteUrl) ? 'old' : 'other'
  // A course's item worktrees share one Git configuration, so their single
  // `tlda` remote names whichever item started last, and each start sets it
  // again for its own project. It is rewritten here only when it names the
  // old project; naming another project, it is left for that project.

  const report = []
  const done = (step, action) => { report.push({ step, action }); afterStep(step) }

  // 1. New refs at the old shas. `update-ref <ref> <sha> 0…0` creates only if absent.
  let created = 0
  for (const ref of refs) {
    if (ref.oldSha && !ref.newSha) { await git(['update-ref', ref.newRef, ref.oldSha, ZERO]); created++ }
  }
  done('create-new-refs', created ? `created ${created}` : 'already')

  // 2. The checkout stands on the new branch. Only this worktree's HEAD can
  //    name it (checked above); its branch configuration moves with it.
  const standing = await head()
  if (standing === oldBranch) {
    await git(['symbolic-ref', '-m', `rename ${from} to ${to}`, 'HEAD', newBranch])
    const section = await (async () => { try { return (await git(['config', '--get-regexp', `^branch\\.tlda/${oldPart.replace(/[.]/g, '\\.')}\\.`])).trim() } catch { return '' } })()
    if (section) await git(['config', '--rename-section', `branch.tlda/${oldPart}`, `branch.tlda/${newPart}`])
    done('move-head', 'moved')
  } else done('move-head', standing === newBranch ? 'already' : `not on the work branch (${standing || 'detached'})`)

  // 3. The transport remote names the new project.
  if (remoteState === 'old') { await git(['remote', 'set-url', 'tlda', remoteUrl]); done('set-remote', 'set') }
  else done('set-remote', remoteState === 'new' ? 'already' : remoteState === 'absent' ? 'absent; set on the next start' : 'names another project (shared configuration); left as it is')

  // 4. The binding is keyed by the new name; its binding id is kept.
  if (bound) {
    const next = { ...readBindings() }
    if (!next[to]) next[to] = bound
    delete next[from]
    writeBindings(next)
    done('rekey-binding', 'rekeyed')
  } else done('rekey-binding', 'already')

  // 5. Old refs go last, and only while they still equal the new ones.
  let deleted = 0
  for (const ref of refs) {
    const [oldSha, newSha] = [await rev(ref.oldRef), await rev(ref.newRef)]
    if (!oldSha) continue
    if (oldSha !== newSha) throw new Error(`${from} → ${to} stopped before deleting ${ref.oldRef}: it is at ${oldSha} and ${ref.newRef} at ${newSha || 'nothing'}; it moved during the rename`)
    await git(['update-ref', '-d', ref.oldRef, oldSha])
    deleted++
  }
  done('delete-old-refs', deleted ? `deleted ${deleted}` : 'already')
  return { renamed: true, from, to, sourceDir, steps: report }
}
