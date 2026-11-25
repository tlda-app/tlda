import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { isPendingPublicationAhead } from '../cli/lib/publish-class-site.mjs'
import { reviewDigest } from '../server/lib/reviewed-fleet-action.mjs'
import { requestWriterReview } from '../shared/reviewed-writer.mjs'

const gitBytes = (root, ...args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 })
const git = (root, ...args) => gitBytes(root, ...args).toString('utf8').trim()

function delta(root, before, after) {
  const fields = new TextDecoder('utf-8', { fatal: true }).decode(gitBytes(root, 'diff-tree', '-r', '-z', '--raw',
    '--no-abbrev', '--no-renames', '--no-commit-id', before, after)).split('\0')
  fields.pop()
  const changes = []
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, mode, oldBlob, blob, status] = fields[i].slice(1).split(' ')
    changes.push({ path: fields[i + 1], status, oldMode, mode, oldBlob, blob })
  }
  return changes
}

export async function reviewCourseItem({ target, destination, remote, ref, url, project, environment, mainFile,
  inventory, before, remoteHead, readInventory, readMainFile, acquireLock, readBinding }) {
  const address = { checkout: destination, remote, ref, url }
  const strip = process.env.CLASS_PUBLISH_STRIP
  if (!strip) throw new Error('Use the configured course publisher for an actionable review')
  const course = dirname(dirname(strip))
  const tree = git(target, 'write-tree')
  const pendingCommits = git(target, 'rev-list', '--reverse', remoteHead + '..' + before.head).split('\n').filter(Boolean).map(commit => {
    const parent = git(target, 'rev-parse', commit + '^')
    return { commit, parent, tree: git(target, 'rev-parse', commit + '^{tree}'), changes: delta(target, parent, commit) }
  })
  if (remoteHead !== before.head && !isPendingPublicationAhead(target, remoteHead, before.head)) throw new Error('Unreviewable pending history')
  if (pendingCommits.some(c => c.changes.some(row => row.path.startsWith('.github/')))) throw new Error('Pending commits touch workflow configuration')
  const changes = delta(target, remoteHead, tree)
  const needsCommit = tree !== git(target, 'rev-parse', before.head + '^{tree}')
  if (!needsCommit && !pendingCommits.length) return console.log('The reviewed destination already has this tree')
  // Pin the commit before approval too. New commits keep the existing user
  // and repository commit settings; create them only in the isolated clone.
  let finalHead = before.head
  if (needsCommit) {
    const author = git(destination, 'var', 'GIT_AUTHOR_IDENT')
    const committer = git(destination, 'var', 'GIT_COMMITTER_IDENT')
    const ident = line => /^(.*) <([^<>]+)> (\d+ [+-]\d+)$/.exec(line)
    const a = ident(author), c = ident(committer)
    if (!a || !c) throw new Error('Cannot identify publication commit producer')
    finalHead = execFileSync('git', ['-C', target, 'commit-tree', tree, '-p', before.head, '-m', 'Post served ' + project], {
      encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: a[1], GIT_AUTHOR_EMAIL: a[2], GIT_AUTHOR_DATE: a[3],
        GIT_COMMITTER_NAME: c[1], GIT_COMMITTER_EMAIL: c[2], GIT_COMMITTER_DATE: c[3] },
    }).trim()
    git(target, 'update-ref', 'refs/heads/reviewed-course-item', finalHead)
  }
  const inputs = (info, main, binding) => {
    if (!info.sourceRevision) throw new Error('Served revision unavailable for an actionable review')
    return { project, environment, revision: info.sourceRevision, mainFile: main, binding,
      files: info.files.map(({ path, sha256 }) => ({ path, sha256 })).sort((a,b) => a.path.localeCompare(b.path)),
      homeworkInputs: info.homeworkInputs || [] }
  }
  const binding = readBinding()
  const manifest = { version: 1, kind: 'course', source: inputs(inventory, mainFile, binding), destination: address,
    prior: { head: before.head, remoteHead, branch: before.branch, clean: true }, pendingCommits, changes, tree, finalHead }
  const review = await requestWriterReview(manifest)
  const unlock = await acquireLock(destination)
  try {
    // Resolve from the same course main again. This includes ambiguity,
    // cleanliness, the named remote, its sole configured ref and upstream.
    let observed
    try {
      const fields = execFileSync('python3', [join(course, 'bin/resolve-publish-destination.py'), course, remote],
        { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trimEnd().split('\n')
      const [checkout, freshRemote, freshRef, freshUrl] = fields
      if (fields.length !== 4) throw new Error('Destination no longer resolves')
      const remoteLine = git(destination, 'ls-remote', '--exit-code', url, ref)
      const [observedHead, observedRef] = remoteLine.split('\t')
      if (observedRef !== ref) throw new Error('Different destination ref')
      observed = reviewDigest({ ...manifest, source: inputs(await readInventory(), await readMainFile(), readBinding()),
        destination: { checkout, remote: freshRemote, ref: freshRef, url: freshUrl },
        prior: { head: git(destination, 'rev-parse', 'HEAD'), remoteHead: observedHead, branch: git(destination, 'symbolic-ref', 'HEAD'),
          clean: !git(destination, 'status', '--porcelain') }, tree: git(target, 'write-tree') })
    } catch {
      // A missing or unreadable input cannot authorize writing. This
      // observation always differs from the digest of a JSON manifest.
      observed = createHash('sha256').update('course input or destination unavailable').digest('hex')
    }
    const claim = await review.claim(observed)
    let stage = 'verify pinned commit'
    const effects = []
    try {
      if (git(target, 'rev-parse', finalHead + '^{tree}') !== tree) throw new Error('Prepared tree differs')
      git(target, 'merge-base', '--is-ancestor', remoteHead, finalHead)
      if (needsCommit) {
        stage = 'install reviewed commit'
        git(destination, 'fetch', '--no-tags', '--no-write-fetch-head', target, finalHead)
        git(destination, 'merge', '--ff-only', '--no-edit', finalHead)
        effects.push({ localHead: git(destination, 'rev-parse', 'HEAD') })
      }
      if (git(destination, 'rev-parse', 'HEAD') !== finalHead || git(destination, 'rev-parse', 'HEAD^{tree}') !== tree) throw new Error('Local readback differs')
      stage = 'conditional push'
      git(destination, '-c', 'http.postBuffer=524288000', 'push', '--no-follow-tags', '--force-with-lease=' + ref + ':' + remoteHead,
        '--', url, finalHead + ':' + ref)
      stage = 'read back remote ref'
      if (git(destination, 'ls-remote', '--exit-code', url, ref) !== finalHead + '\t' + ref) throw new Error('Remote head unconfirmed')
      effects.push({ ref, head: finalHead, tree })
    } catch (error) {
      await review.finish(claim, { state: effects.length ? 'partial' : 'unknown', stage, effects })
      throw error
    }
    await review.finish(claim, { state: 'pushed', stage, effects, observedHead: finalHead })
    console.log('Pushed · live page not yet verified')
  } finally { await unlock() }
}
