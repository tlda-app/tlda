import { execFile } from 'node:child_process'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'

const run = promisify(execFile)
const git = async (cwd, ...args) => (await run('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout.trim()
// Path -> "mode type object": a symlink can share a file's blob, and a mode
// change is a build input, so the object ID alone is not the same entry.
const treeEntries = async (cwd, revision) => new Map((await git(cwd, 'ls-tree', '-r', '-z', revision)).split('\0').filter(Boolean)
  .map(line => { const tab = line.indexOf('\t'); return [line.slice(tab + 1), line.slice(0, tab)] }))

/**
 * The build tree an accepted revision names (its Tlda-Build-Tree trailer) is
 * the commit its inputs were assembled from: the branch commit on an ordinary
 * settle, an overlay for a browser submission. The accepted inputs are this
 * head's only when that build tree is the head or carries the head's exact
 * tree; a later browser edit or deletion names another build tree, and the
 * head's next projected submission would undo it. Parent positions are not
 * this contract: the revision's parent reducer drops the branch commit when
 * another parent already contains it.
 */
export async function formedFromHead(cwd, acceptedRevision, revision) {
  const named = parseBuildTreeTrailer(await git(cwd, 'log', '-1', '--format=%B', acceptedRevision))
  if (!named) return { ok: false, named: null }
  if (named === revision) return { ok: true, named }
  const [namedTree, headTree] = await Promise.all([
    git(cwd, 'rev-parse', '--verify', '-q', `${named}^{tree}`).catch(() => null),
    git(cwd, 'rev-parse', `${revision}^{tree}`),
  ])
  return { ok: namedTree === headTree, named }
}

/** Accepted tree entries that `revision` does not carry with the same mode, type and object. */
export async function uncarriedAcceptedEntries(cwd, acceptedRevision, revision) {
  const [accepted, item] = await Promise.all([treeEntries(cwd, acceptedRevision), treeEntries(cwd, revision)])
  return [...accepted].filter(([path, entry]) => item.get(path) !== entry).map(([path]) => path)
}

/**
 * Whether linking HEAD continues the server's accepted source head without
 * adopting history. Either HEAD descends from it, or it is a project-revision
 * commit formed from HEAD (it contains HEAD) whose every entry HEAD still
 * carries. Returns which relation held; throws with the refusal otherwise.
 */
export async function auditServerSourceHead({ project, sourceDir, serverHead, linkHead, mirror }) {
  if ((await mirror.containsCommitsInHistory({ sourceDir, ref: linkHead, hashes: [serverHead] })).ok) return 'descends'
  if (!(await mirror.containsCommits({ sourceDir, hashes: [serverHead] })).ok) {
    throw new Error(`${project} was not linked: the server's accepted source head ${serverHead} is not in ${sourceDir}`)
  }
  if (!(await mirror.containsCommitsInHistory({ sourceDir, ref: serverHead, hashes: [linkHead] })).ok) {
    throw new Error(`${project} was not linked: the server's accepted source head ${serverHead} is present in ${sourceDir} but is not an ancestor of HEAD (${linkHead}), and HEAD is not in its history either`)
  }
  const formed = await formedFromHead(sourceDir, serverHead, linkHead)
  if (!formed.ok) {
    throw new Error(`${project} was not linked: the server's accepted source head ${serverHead} was not formed from HEAD (${linkHead}); it names build tree ${formed.named || 'none'}, so a later accepted revision is not in this checkout`)
  }
  const uncarried = await uncarriedAcceptedEntries(sourceDir, serverHead, linkHead)
  if (uncarried.length) {
    throw new Error(`${project} was not linked: the server's accepted source head ${serverHead} has ${uncarried.length} file(s) that HEAD (${linkHead}) does not carry: ${uncarried.slice(0, 5).join(', ')}${uncarried.length > 5 ? ', …' : ''}`)
  }
  return 'formed-from'
}

async function courseCheckout(sourceSync, book) {
  const sourceDir = sourceSync.getSourceDir(book)
  const binding = sourceSync.bindingRecords().find(row => row.project === book)
  if (!sourceDir || !binding) throw new Error(`${book}: no linked course checkout on this machine`)
  return { sourceDir, bindingId: binding.bindingId,
    common: await git(sourceDir, 'rev-parse', '--path-format=absolute', '--git-common-dir') }
}

/** Record only the branch already merged by the caller; never merge or close it. */
export async function inspectCompletedBookItem({ project, book, acceptedRevision, sourceSync }) {
  const course = await courseCheckout(sourceSync, book)
  const sourceDir = sourceSync.getSourceDir(project)
  if (!sourceDir) throw new Error(`${project}: no linked item checkout on this machine`)
  const [common, branch, revision, status] = await Promise.all([
    git(sourceDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(sourceDir, 'symbolic-ref', '--short', 'HEAD'), git(sourceDir, 'rev-parse', 'HEAD'),
    git(sourceDir, 'status', '--porcelain', '--untracked-files=all'),
  ])
  if (common !== course.common) throw new Error(`${project}: its checkout and ${book} do not share course Git history`)
  if (branch !== `tlda/${project}`) throw new Error(`${project}: completion requires its existing editing branch tlda/${project}, but ${sourceDir} is on ${branch}`)
  if (status) throw new Error(`${project}: completion refused because ${sourceDir} has unsaved or untracked work: ${status}`)
  // An accepted revision is a project-revision commit with the branch head it
  // was formed from as a parent, so it contains the branch, never the reverse.
  await git(sourceDir, 'merge-base', '--is-ancestor', revision, acceptedRevision)
    .catch(() => { throw new Error(`${project}: item branch ${branch} at ${revision} has commits not contained in accepted source ${acceptedRevision}`) })
  const formed = await formedFromHead(sourceDir, acceptedRevision, revision)
  if (!formed.ok) {
    throw new Error(`${project}: accepted source ${acceptedRevision} was not formed from item branch ${branch} at ${revision}; it names build tree ${formed.named || 'none'}, so a later accepted revision has not reached the branch`)
  }
  // The accepted tree holds the project's source files. A browser edit can be
  // accepted after the branch head it descends from, so its files must also be
  // what the item branch carries into course main.
  const unmerged = await uncarriedAcceptedEntries(sourceDir, acceptedRevision, revision)
  if (unmerged.length) {
    throw new Error(`${project}: accepted source ${acceptedRevision} has ${unmerged.length} file(s) that item branch ${branch} at ${revision} does not carry: ${unmerged.slice(0, 5).join(', ')}${unmerged.length > 5 ? ', …' : ''}`)
  }
  await git(sourceDir, 'merge-base', '--is-ancestor', revision, 'refs/heads/main')
    .catch(() => { throw new Error(`${project}: item branch ${branch} at ${revision} has not been merged into course main`) })
  return { book, branch, revision, courseBindingId: course.bindingId }
}

/** Explicit Edit only: recreate the retained worktree, then use normal linking. */
export async function editCompletedBookItem({ project, completedBook, projectMetadata, sourceSync, linkSource }) {
  if (basename(project) !== project || project === '.' || project === '..') throw new Error('Invalid book item project name')
  const course = await courseCheckout(sourceSync, completedBook.book)
  if (course.bindingId !== completedBook.courseBindingId) throw new Error(`${project}: the retained course binding has changed`)
  const sourceDir = join(course.sourceDir, '_projects', project)
  const branchRef = `refs/heads/${completedBook.branch}`
  await git(course.sourceDir, 'show-ref', '--verify', branchRef)
  await git(course.sourceDir, 'merge-base', '--is-ancestor', completedBook.revision, branchRef)
    .catch(() => { throw new Error(`${project}: retained branch ${completedBook.branch} no longer contains completed revision ${completedBook.revision}`) })
  const linked = sourceSync.getSourceDir(project)
  if (linked && linked !== sourceDir) throw new Error(`${project}: already linked at ${linked}; Edit did not replace it with ${sourceDir}`)
  const destination = await lstat(sourceDir).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (destination) {
    if (!destination.isDirectory() || destination.isSymbolicLink()) throw new Error(`${project}: Edit destination ${sourceDir} already exists and is not an item worktree`)
    const [root, common, branch, status] = await Promise.all([
      git(sourceDir, 'rev-parse', '--show-toplevel'),
      git(sourceDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      git(sourceDir, 'symbolic-ref', '--short', 'HEAD'),
      git(sourceDir, 'status', '--porcelain', '--untracked-files=all'),
    ])
    if (await realpath(root) !== await realpath(sourceDir) || common !== course.common || branch !== completedBook.branch) {
      throw new Error(`${project}: Edit destination ${sourceDir} belongs to a different checkout or branch; it was preserved`)
    }
    if (status) throw new Error(`${project}: Edit destination ${sourceDir} has unsaved or untracked work and was preserved: ${status}`)
  } else {
    await mkdir(dirname(sourceDir), { recursive: true })
    await git(course.sourceDir, 'worktree', 'add', sourceDir, completedBook.branch)
  }
  try {
    const documentRoots = (projectMetadata.documentRoots || []).map(root => typeof root === 'string' ? root : root.path)
    const result = await linkSource({ project, sourceDir, projectMetadata, documentRoots, continueServerSourceHead: true })
    if (!result.workBranch?.ok || sourceSync.getSourceDir(project) !== sourceDir
      || await git(sourceDir, 'symbolic-ref', '--short', 'HEAD') !== completedBook.branch) {
      throw new Error(`link did not confirm the retained branch and checkout (${result.workBranch?.reason || result.workBranch?.status || 'no branch result'})`)
    }
    return { project, sourceDir, branch: completedBook.branch, ...result }
  } catch (error) {
    throw new Error(`${project}: Edit did not finish. Checkout ${sourceDir} and branch ${completedBook.branch} were retained: ${error.message}`)
  }
}
