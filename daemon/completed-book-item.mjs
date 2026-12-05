import { execFile } from 'node:child_process'
import { lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'
import { isBookLevelPath } from './disk-source-members.mjs'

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

/**
 * Accepted tree entries that `revision` does not carry with the same mode, type
 * and object. Book-owned paths are not compared: a settle carries them only from
 * the accepted base and drops any edit the item makes to them, so they never hold
 * an accepted edit the branch could lack, only the base's copy, which falls
 * behind the branch whenever the branch takes newer course files (a reline onto
 * main, say).
 */
export async function uncarriedAcceptedEntries(cwd, acceptedRevision, revision) {
  const [accepted, item] = await Promise.all([treeEntries(cwd, acceptedRevision), treeEntries(cwd, revision)])
  return [...accepted].filter(([path, entry]) => !isBookLevelPath(path) && item.get(path) !== entry).map(([path]) => path)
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
    throw new Error(`${project} was not linked: the server's accepted source head ${serverHead} names build tree ${formed.named || 'none'} and this checkout's HEAD is ${linkHead}; their build inputs are not established to be the same`)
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

const GENERATED_UNTRACKED_RE = /^(?:_book\/|_freeze\/|\.quarto\/|\.playwright-mcp\/|shared\/shared-code_generated\/|bin\/__pycache__\/|(?:.+\/)?\.?_?\.DS_Store$|(?:.+\/)?[^/]+_(?:cache|files)\/$)/

async function cleanGeneratedUntracked(sourceDir) {
  const normal = await git(sourceDir, 'status', '--porcelain', '--untracked-files=normal')
  if (!normal) return
  for (const line of normal.split('\n')) {
    if (!line.startsWith('?? ')) continue
    const rel = line.slice(3).trim()
    if (rel && !rel.startsWith('..') && GENERATED_UNTRACKED_RE.test(rel)) {
      await rm(join(sourceDir, rel), { recursive: true, force: true })
    }
  }
}

async function findMainWorktree(courseDir) {
  const out = await git(courseDir, 'worktree', 'list', '--porcelain')
  let currentWt = null
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) currentWt = line.slice('worktree '.length).trim()
    else if (line === 'branch refs/heads/main' && currentWt) return currentWt
    else if (!line.trim()) currentWt = null
  }
  return null
}

async function mergeItemBranchIntoCourseMain({ project, course, branch, revision }) {
  const alreadyMerged = await git(course.sourceDir, 'merge-base', '--is-ancestor', revision, 'refs/heads/main')
    .then(() => true, () => false)
  if (alreadyMerged) return
  const mainSha = await git(course.sourceDir, 'rev-parse', 'refs/heads/main')
  const canFf = await git(course.sourceDir, 'merge-base', '--is-ancestor', mainSha, revision)
    .then(() => true, () => false)
  let mergedTree = null
  if (!canFf) {
    mergedTree = await git(course.sourceDir, 'merge-tree', '--write-tree', 'refs/heads/main', revision)
      .catch(() => {
        throw new Error(`${project}: item branch ${branch} at ${revision} conflicts with course main and could not be merged automatically`)
      })
  }
  const mainWt = await findMainWorktree(course.sourceDir)
  if (mainWt) {
    const wtStatus = await git(mainWt, 'status', '--porcelain', '--untracked-files=no')
    if (wtStatus) {
      throw new Error(`${project}: cannot merge ${branch} into course main because ${mainWt} has uncommitted changes: ${wtStatus}`)
    }
    if (canFf) await git(mainWt, 'merge', '--ff-only', revision)
    else await git(mainWt, 'merge', '--no-edit', branch)
    return
  }
  if (canFf) {
    await git(course.sourceDir, 'update-ref', 'refs/heads/main', revision, mainSha)
  } else {
    const mergeSha = await git(course.sourceDir, 'commit-tree', mergedTree, '-p', mainSha, '-p', revision, '-m', `Merge branch '${branch}'`)
    await git(course.sourceDir, 'update-ref', 'refs/heads/main', mergeSha, mainSha)
  }
}

// The book is built from its own work branch in the course checkout
// (tlda/<book>), while items merge into course main in its own worktree. Without
// this step the book never saw a completed item: qtm285-book was built from Nov
// 19's source for 13 days while course main moved on (fleet task
// fleet:8bb1-mx6a8kw7). An ordinary merge, never a reset or a forced one; a
// course checkout that is itself on main already carries it.
async function mergeCourseMainIntoBook({ book, course }) {
  const branch = await git(course.sourceDir, 'symbolic-ref', '--short', 'HEAD')
  if (branch === 'main') return
  if (branch !== `tlda/${book}`) {
    throw new Error(`${book}: course main was not merged into the book, because ${course.sourceDir} is on ${branch}, not its work branch tlda/${book}`)
  }
  const carried = await git(course.sourceDir, 'merge-base', '--is-ancestor', 'refs/heads/main', 'HEAD').then(() => true, () => false)
  if (carried) return
  const status = await git(course.sourceDir, 'status', '--porcelain', '--untracked-files=no')
  if (status) throw new Error(`${book}: course main was not merged into the book, because ${course.sourceDir} has uncommitted changes: ${status}`)
  await git(course.sourceDir, 'merge-tree', '--write-tree', 'HEAD', 'refs/heads/main').catch(() => {
    throw new Error(`${book}: course main conflicts with the book's branch tlda/${book} in ${course.sourceDir} and was not merged automatically`)
  })
  await git(course.sourceDir, 'merge', '--no-edit', 'main').catch(error => {
    throw new Error(`${book}: merging course main into tlda/${book} in ${course.sourceDir} failed: ${String(error.stderr || error.message).trim()}`)
  })
}

/** Audit (and optionally merge into course main) the item branch before completing it. */
export async function inspectCompletedBookItem({ project, book, acceptedRevision, sourceSync, mergeIntoMain = false }) {
  const course = await courseCheckout(sourceSync, book)
  const sourceDir = sourceSync.getSourceDir(project)
  if (!sourceDir) throw new Error(`${project}: no linked item checkout on this machine`)
  await cleanGeneratedUntracked(sourceDir)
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
    throw new Error(`${project}: accepted source ${acceptedRevision} names build tree ${formed.named || 'none'} and item branch ${branch} is at ${revision}; their build inputs are not established to be the same`)
  }
  // The accepted tree holds the project's source files. A browser edit can be
  // accepted after the branch head it descends from, so its files must also be
  // what the item branch carries into course main.
  const unmerged = await uncarriedAcceptedEntries(sourceDir, acceptedRevision, revision)
  if (unmerged.length) {
    throw new Error(`${project}: accepted source ${acceptedRevision} has ${unmerged.length} file(s) that item branch ${branch} at ${revision} does not carry: ${unmerged.slice(0, 5).join(', ')}${unmerged.length > 5 ? ', …' : ''}`)
  }
  if (mergeIntoMain) {
    await mergeItemBranchIntoCourseMain({ project, course, branch, revision })
    await mergeCourseMainIntoBook({ book, course })
  }
  await git(sourceDir, 'merge-base', '--is-ancestor', revision, 'refs/heads/main')
    .catch(() => { throw new Error(`${project}: item branch ${branch} at ${revision} has not been merged into course main`) })
  return { book, branch, revision, courseBindingId: course.bindingId }
}

/** Close a completed book item's editing checkout: unbind from sourceSync, remove the worktree, and delete the merged branch. */
export async function closeCompletedBookItem({ project, completedBook, sourceSync, unlinkSource }) {
  if (basename(project) !== project || project === '.' || project === '..') throw new Error('Invalid book item project name')
  const course = await courseCheckout(sourceSync, completedBook.book)
  const boundDir = sourceSync.getSourceDir(project)
  const sourceDir = boundDir || join(course.sourceDir, '_projects', project)
  await git(course.sourceDir, 'merge-base', '--is-ancestor', completedBook.revision, 'refs/heads/main')
    .catch(() => { throw new Error(`${project}: completed revision ${completedBook.revision} is not in course main`) })
  const exists = await lstat(sourceDir).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (exists) {
    await cleanGeneratedUntracked(sourceDir)
    const status = await git(sourceDir, 'status', '--porcelain', '--untracked-files=all')
    if (status) throw new Error(`${project}: worktree ${sourceDir} was not removed because it has unsaved or untracked work: ${status}`)
  }
  if (boundDir && unlinkSource) {
    await unlinkSource({ project, sourceDir: boundDir })
  }
  if (exists) {
    await git(course.sourceDir, 'worktree', 'remove', sourceDir)
  }
  const branchRef = `refs/heads/${completedBook.branch}`
  const branchSha = await git(course.sourceDir, 'rev-parse', '--verify', '-q', branchRef).catch(() => null)
  if (branchSha) {
    const branchInMain = await git(course.sourceDir, 'merge-base', '--is-ancestor', branchSha, 'refs/heads/main')
      .then(() => true, () => false)
    if (branchInMain) {
      await git(course.sourceDir, 'branch', '-d', completedBook.branch).catch(() => {})
    }
  }
  return { ok: true, project, closedSourceDir: sourceDir, branch: completedBook.branch }
}

/** Explicit Edit only: recreate the retained worktree (and branch if closed), then use normal linking. */
export async function editCompletedBookItem({ project, completedBook, projectMetadata, sourceSync, linkSource }) {
  if (basename(project) !== project || project === '.' || project === '..') throw new Error('Invalid book item project name')
  const course = await courseCheckout(sourceSync, completedBook.book)
  if (course.bindingId !== completedBook.courseBindingId) throw new Error(`${project}: the retained course binding has changed`)
  const sourceDir = join(course.sourceDir, '_projects', project)
  const branchRef = `refs/heads/${completedBook.branch}`
  const branchExists = await git(course.sourceDir, 'show-ref', '--verify', '-q', branchRef).then(() => true, () => false)
  if (branchExists) {
    await git(course.sourceDir, 'merge-base', '--is-ancestor', completedBook.revision, branchRef)
      .catch(() => { throw new Error(`${project}: retained branch ${completedBook.branch} no longer contains completed revision ${completedBook.revision}`) })
  } else {
    await git(course.sourceDir, 'merge-base', '--is-ancestor', completedBook.revision, 'refs/heads/main')
      .catch(() => { throw new Error(`${project}: course main no longer contains completed revision ${completedBook.revision}`) })
  }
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
    if (branchExists) {
      await git(course.sourceDir, 'worktree', 'add', sourceDir, completedBook.branch)
    } else {
      await git(course.sourceDir, 'worktree', 'add', '-b', completedBook.branch, sourceDir, completedBook.revision)
    }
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
