// What an executor workspace's revision git holds: the commits a build names,
// two deep, and not the project's whole history.
//
// WHY SHALLOW. A course item's git carries the course's whole history, and
// every item has its own workspace: measured on the office iMac, 35 workspaces
// held the same 450 MB history each. A build reads named commits, never the
// history between them, so the rest was dead weight.
//
// WHAT A BUILD READS, and why depth 2 from each named commit is enough. A
// revision is a merge commit: its first parent is the previous revision and
// its second parent is its build tree (the commit its `Tlda-Build-Tree`
// trailer names). The readers on this git are:
//   - this fetch's own check and `changedFileCount`: the revision and its first
//     parent;
//   - instance assembly: the revision's build tree;
//   - the worker's render relevance and Lean reading scope: tree diffs against
//     the job's scope heads (the previously admitted revision, the last built
//     one, the last successful one) and those heads' build trees.
// The scope heads are earlier revisions the server's journal names and no ref
// points at, as far back as a run of failed builds leaves them, so no fixed
// depth from the revision reaches them. They are fetched BY NAME, each two deep,
// in the same fetch as the revision. Readers that walk history (ancestry,
// merge bases) run on the server against its own git, never here.
//
// One reader names commits the job does not: a reading map records the build
// tree of the render that produced it. When that commit is absent here, the map
// cannot be reused and the paper renders in full (lean-reading-refresh.mjs).
//
// GROWTH. Shallow fetches only add objects, so a workspace grows by each
// build's new objects. When its git exceeds `boundBytes`, or twice what its
// last fresh fetch held if that is larger, it is deleted and fetched afresh,
// under the caller's fetch lock. The fresh size is the floor because a fresh
// fetch is not bounded by `boundBytes`: scope heads far back each bring their
// own tree (measured on a course item: 89 MB with heads 1 and 25 back, 190 MB
// with heads 100 and 130 back), and a bound below that would refetch on every
// build. A git with no recorded fresh size (one fetched with whole history
// before this) is measured against `boundBytes` alone.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WORKSPACE_GIT_BOUND_BYTES = 200 * 1024 * 1024
export const FETCH_DEPTH = 2
// Inside the git directory, so it goes when the git does.
const FRESH_BYTES_FILE = 'tlda-fresh-bytes'

const SCOPE_HEADS = ['publishedHead', 'scopeHead', 'successfulBuildHead']
const SHA = /^[0-9a-f]{40}$/i

/** Bytes git reports for `gitDir`'s objects: packs plus loose. */
export async function gitObjectBytes(gitDir, run) {
  const fields = Object.fromEntries((await run('git', ['--git-dir', gitDir, 'count-objects', '-v']))
    .trim().split('\n').map(line => line.split(': ')).map(([key, value]) => [key, Number(value)]))
  return ((fields['size-pack'] || 0) + (fields.size || 0)) * 1024
}

/**
 * Fetch, into `gitDir`, the server's `refs/tlda/source/*` and the job's revision and
 * scope heads, each two deep. Returns `{ reset }` with the bytes the git held
 * when it was reset for exceeding the bound, or null.
 */
export async function fetchJobRevision({ gitDir, remote, job, run, mark = () => {}, boundBytes = WORKSPACE_GIT_BOUND_BYTES }) {
  let reset = null
  const freshFile = join(gitDir, FRESH_BYTES_FILE)
  if (existsSync(join(gitDir, 'HEAD'))) {
    const bytes = await gitObjectBytes(gitDir, run)
    const fresh = existsSync(freshFile) ? Number(readFileSync(freshFile, 'utf8')) || 0 : 0
    if (bytes > Math.max(boundBytes, 2 * fresh)) {
      rmSync(gitDir, { recursive: true, force: true })
      reset = bytes
    }
  }
  const created = !existsSync(join(gitDir, 'HEAD'))
  if (created) {
    mkdirSync(gitDir, { recursive: true })
    await run('git', ['init', '--bare', '--quiet', gitDir])
  }
  const depth = `--depth=${FETCH_DEPTH}`
  mark('refsFetchStart')
  // Only the published source ref. Every other server ref (proposals, history
  // seeds) names a tree no build reads, and two deep each one brings that whole
  // tree: measured on a course item, 27 MB for the source ref against 177 MB
  // for all of refs/tlda/*.
  await run('git', ['--git-dir', gitDir, 'fetch', '--quiet', depth, remote, '+refs/tlda/source/*:refs/tlda/source/*'])
  mark('refsFetchEnd')
  // Each named commit gets a ref here, so this repository's own gc keeps it.
  const named = [[job.sourceRevision, `refs/tlda/executor-building/${encodeURIComponent(job.name)}`]]
  for (const head of SCOPE_HEADS) {
    const sha = job.scopeHeads?.[head]
    if (typeof sha === 'string' && SHA.test(sha)) named.push([sha, `refs/executor-scope/${head}`])
  }
  mark('revisionFetchStart')
  await run('git', ['--git-dir', gitDir, 'fetch', '--quiet', depth, remote, ...named.map(([sha, ref]) => `+${sha}:${ref}`)])
  mark('revisionFetchEnd')
  const missing = []
  for (const [sha] of named) {
    const type = await run('git', ['--git-dir', gitDir, 'cat-file', '-t', sha]).catch(() => '')
    if (type.trim() !== 'commit') missing.push(sha)
  }
  if (missing.length) {
    throw new Error(`fetched ${job.name} from the server but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in the result (named: revision ${job.sourceRevision}${named.length > 1 ? `, scope heads ${named.slice(1).map(([sha]) => sha.slice(0, 12)).join(', ')}` : ''})`)
  }
  if (created) writeFileSync(freshFile, String(await gitObjectBytes(gitDir, run)))
  return { reset }
}
