import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { isPendingPublicationAhead, acquireDestinationCheckoutLock } from '../cli/lib/publish-class-site.mjs'
import { reviewDigest } from '../server/lib/reviewed-fleet-action.mjs'
import { requestWriterReview, inspectWriterReview } from '../shared/reviewed-writer.mjs'

const gitBytes = (root, ...args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 })
const git = (root, ...args) =>
  gitBytes(root, ...args)
    .toString('utf8')
    .trim()

function delta(root, before, after) {
  const fields = new TextDecoder('utf-8', { fatal: true })
    .decode(
      gitBytes(root, 'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--no-commit-id', before, after)
    )
    .split('\0')
  fields.pop()
  const changes = []
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, mode, oldBlob, blob, status] = fields[i].slice(1).split(' ')
    changes.push({ path: fields[i + 1], status, oldMode, mode, oldBlob, blob })
  }
  return changes
}

export async function reviewCourseItem({
  target,
  destination,
  remote,
  ref,
  url,
  project,
  environment,
  documentRoots,
  inventory,
  before,
  remoteHead,
  pages,
  sourceBinding,
  readInventory,
  readDocumentRoots,
  acquireLock,
  readBinding,
}) {
  const address = { checkout: destination, remote, ref, url, pages }
  const strip = process.env.CLASS_PUBLISH_STRIP
  if (!strip) throw new Error('Use the configured course publisher for an actionable review')
  const course = dirname(dirname(strip))
  const tree = git(target, 'write-tree')
  const pendingCommits = git(target, 'rev-list', '--reverse', remoteHead + '..' + before.head)
    .split('\n')
    .filter(Boolean)
    .map((commit) => {
      const parent = git(target, 'rev-parse', commit + '^')
      return {
        commit,
        parent,
        tree: git(target, 'rev-parse', commit + '^{tree}'),
        changes: delta(target, parent, commit),
      }
    })
  if (remoteHead !== before.head && !isPendingPublicationAhead(target, remoteHead, before.head))
    throw new Error('Unreviewable pending history')
  if (pendingCommits.some((c) => c.changes.some((row) => row.path.startsWith('.github/'))))
    throw new Error('Pending commits touch workflow configuration')
  const changes = delta(target, remoteHead, tree)
  const needsCommit = tree !== git(target, 'rev-parse', before.head + '^{tree}')
  if (!needsCommit && !pendingCommits.length) return console.log('The reviewed destination already has this tree')
  // Transfer only the reviewed tree from scratch. The existing checkout
  // creates any publication commit after claim, with its normal hooks and
  // signing configuration. That new commit ID isn't known until it exists.
  if (needsCommit) git(target, 'update-ref', 'refs/tlda-review/course-tree', tree)
  const inputs = (info, roots, binding) => {
    if (
      !(info.files || []).every((file) => /^[a-f0-9]{64}$/.test(file.sha256)) ||
      !(info.homeworkInputs || []).every((item) => item.root && item.sourceRevision && item.buildId)
    ) {
      throw new Error('Missing pinned output or homework provenance')
    }
    return {
      project,
      environment,
      revision: info.sourceRevision ?? null,
      documentRoots: roots,
      binding,
      files: info.files.map(({ path, sha256 }) => ({ path, sha256 })).sort((a, b) => a.path.localeCompare(b.path)),
      homeworkInputs: info.homeworkInputs || [],
    }
  }
  const manifest = {
    version: 1,
    kind: 'course',
    source: inputs(inventory, documentRoots, sourceBinding),
    destination: address,
    prior: { head: before.head, remoteHead, branch: before.branch, clean: true },
    pendingCommits,
    changes,
    tree,
    commit: needsCommit ? { parent: before.head, subject: 'Post served ' + project } : { existing: before.head },
  }
  const review = await requestWriterReview(manifest)
  const unlock = await acquireLock(destination)
  try {
    // Resolve from the same course main again. This includes ambiguity,
    // cleanliness, the named remote, its sole configured ref and upstream.
    let observed
    const differences = []
    try {
      const fields = execFileSync('python3', [join(course, 'bin/resolve-publish-destination.py'), course, remote], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
        .trimEnd()
        .split('\n')
      const [checkout, freshRemote, freshRef, freshUrl] = fields
      if (fields.length !== 4) throw new Error('Destination no longer resolves')
      const remoteLine = git(destination, 'ls-remote', '--exit-code', url, ref)
      const [observedHead, observedRef] = remoteLine.split('\t')
      if (observedRef !== ref) throw new Error('Different destination ref')
      const current = {
        ...manifest,
        source: inputs(await readInventory(), await readDocumentRoots(), readBinding()),
        destination: { checkout, remote: freshRemote, ref: freshRef, url: freshUrl, pages },
        prior: {
          head: git(destination, 'rev-parse', 'HEAD'),
          remoteHead: observedHead,
          branch: git(destination, 'symbolic-ref', 'HEAD'),
          clean: !git(destination, 'status', '--porcelain'),
        },
        tree: git(target, 'write-tree'),
      }
      for (const field of ['source', 'destination', 'prior', 'tree']) {
        const stamp = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
        const expected = stamp(manifest[field]),
          actual = stamp(current[field])
        if (expected !== actual) differences.push({ field, expected, observed: actual })
      }
      observed = reviewDigest(current)
    } catch {
      // A missing or unreadable input cannot authorize writing. This
      // observation always differs from the digest of a JSON manifest.
      differences.push({ field: 'source or configured destination', observed: 'unavailable or changed' })
      observed = createHash('sha256').update('course input or destination unavailable').digest('hex')
    }
    const claim = await review.claim(observed, differences)
    let stage = 'verify pinned tree'
    let finalHead = before.head
    const effects = []
    try {
      if (git(target, 'write-tree') !== tree) throw new Error('Prepared tree differs')
      if (needsCommit) {
        stage = 'install reviewed tree'
        git(destination, 'fetch', '--no-tags', '--no-write-fetch-head', target, 'refs/tlda-review/course-tree')
        git(destination, 'read-tree', '-m', '-u', before.head, tree)
        if (git(destination, 'write-tree') !== tree) throw new Error('Staged tree differs')
        effects.push({ stagedTree: tree })
        stage = 'commit reviewed tree'
        git(destination, 'commit', '-m', manifest.commit.subject)
        finalHead = git(destination, 'rev-parse', 'HEAD')
        effects.push({ localHead: finalHead })
        if (git(destination, 'rev-list', '--parents', '-n1', finalHead) !== finalHead + ' ' + before.head)
          throw new Error('Commit parent differs')
      }
      if (
        git(destination, 'rev-parse', 'HEAD^{tree}') !== tree ||
        git(destination, 'symbolic-ref', 'HEAD') !== before.branch ||
        git(destination, 'remote', 'get-url', '--push', '--all', remote) !== url ||
        git(destination, 'status', '--porcelain')
      )
        throw new Error('Local readback differs')
      git(destination, 'merge-base', '--is-ancestor', remoteHead, finalHead)
      stage = 'record reviewed push head'
      await review.recordPushHead(claim, finalHead, tree, needsCommit ? before.head : null)
      stage = 'conditional push'
      if (
        git(destination, 'remote', 'get-url', '--push', '--all', remote) !== url ||
        git(destination, 'config', '--get-all', 'branch.' + before.branch.slice('refs/heads/'.length) + '.merge') !==
          ref
      ) {
        throw new Error('Configured push destination changed')
      }
      git(
        destination,
        '-c',
        'http.postBuffer=524288000',
        'push',
        '--no-follow-tags',
        '--force-with-lease=' + ref + ':' + remoteHead,
        '--',
        remote,
        finalHead + ':' + ref
      )
      stage = 'read back remote ref'
      if (git(destination, 'ls-remote', '--exit-code', url, ref) !== finalHead + '\t' + ref)
        throw new Error('Remote head unconfirmed')
      effects.push({ ref, head: finalHead, tree })
    } catch (error) {
      await review.finish(claim, { state: effects.length ? 'partial' : 'unknown', stage, effects })
      throw error
    }
    await review.finish(claim, {
      state: 'pushed',
      stage,
      effects,
      observedHead: finalHead,
      observedTree: tree,
      observedRef: ref,
      parent: needsCommit ? before.head : null,
    })
    console.log('Pushed · live page not yet verified')
  } finally {
    await unlock()
  }
}

export async function reconcileCourseItem({ id, project, environment, destination, remote, ref, url }) {
  const { manifest, record } = await inspectWriterReview(id, 'course')
  const bound = manifest.destination
  if (
    project !== manifest.source.project ||
    environment !== manifest.source.environment ||
    destination !== bound.checkout ||
    remote !== bound.remote ||
    ref !== bound.ref ||
    url !== bound.url
  )
    throw new Error('Review belongs to a different course destination')
  const unlock = await acquireDestinationCheckoutLock(destination)
  try {
    if (
      git(destination, 'symbolic-ref', 'HEAD') !== manifest.prior.branch ||
      git(destination, 'remote', 'get-url', '--push', '--all', remote) !== url
    )
      throw new Error('Configured destination changed')
    const localHead = git(destination, 'rev-parse', 'HEAD')
    const [remoteHead, remoteRef] = git(destination, 'ls-remote', '--exit-code', url, ref).split('\t')
    if (remoteRef !== ref) throw new Error('Reviewed ref unavailable')
    const matchesCommit = manifest.commit.existing
      ? remoteHead === manifest.commit.existing
      : git(destination, 'rev-list', '--parents', '-n1', remoteHead) === remoteHead + ' ' + manifest.commit.parent &&
        git(destination, 'show', '-s', '--format=%s', remoteHead) === manifest.commit.subject
    const observed = await record({
      localHead,
      remoteHead,
      localTree: git(destination, 'rev-parse', localHead + '^{tree}'),
      remoteTree: git(destination, 'rev-parse', remoteHead + '^{tree}'),
      matchesCommit,
      clean: !git(destination, 'status', '--porcelain'),
    })
    console.log('Read-only course observation · ' + observed.state)
  } finally {
    await unlock()
  }
}
