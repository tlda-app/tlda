import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitRemotes } from '../shared/git-remotes.mjs'
import { proposalRef } from '../shared/history-seed-ref.mjs'

const defaultExecFile = promisify(execFileCb)

export function createRemoteGitBridge({ sourceDir, remote = 'origin', branch = 'main', mode = 'branch', project = null, daemonId = null, onRemoteSettled, onPublishFailed = async () => {}, execFile = defaultExecFile, log = console, withCheckout } = {}) {
  if (!sourceDir || typeof onRemoteSettled !== 'function') throw new Error('sourceDir and onRemoteSettled are required')
  // The checkout's serialization (the sync's chain): every merge runs in it.
  if (typeof withCheckout !== 'function') throw new Error('withCheckout is required: the remote bridge merges only inside the checkout\'s serialized chain')
  if (mode === 'tlda-project' && (!project || !daemonId)) throw new Error('tlda-project remote bridge requires project and daemonId')
  const observedRef = 'refs/tlda/remote/observed'
  const publishedRef = 'refs/tlda/remote/published'
  let operation = Promise.resolve()

  async function git(args) {
    return execFile('git', args, { cwd: sourceDir, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 })
  }
  async function rev(ref) { try { return (await git(['rev-parse', '--verify', `${ref}^{commit}`])).stdout.trim() } catch { return null } }
  async function ancestor(a, b) { try { await git(['merge-base', '--is-ancestor', a, b]); return true } catch { return false } }
  async function conflictedFiles() {
    return (await git(['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean)
  }

  // The network part, outside the checkout's serialized chain: a slow or hung
  // remote must not hold up the checkout's settles.
  async function fetchRemote() {
    await createGitRemotes({ sourceDir }).list({ fetch: true, names: [remote] })
  }

  // The checkout part, inside the chain (`withCheckout`, the sync's own
  // serialization): reading what was fetched, recording it, and merging it
  // into the checkout a settle commits in. Beside a settle, the merge moved the
  // branch under it, left MERGE_HEAD for it to refuse, or failed to write the
  // index.
  function mergeFetched() {
    return withCheckout(async () => {
      const fetched = await rev(`refs/remotes/${remote}/${branch}`)
      const observed = await rev(observedRef)
      const held = await conflictedFiles()
      if (held.length) return { ok: false, status: 'conflicted', conflicted: held, revision: fetched }
      if (!fetched || fetched === observed) return { ok: true, status: 'unchanged', revision: fetched }
      await git(['update-ref', observedRef, fetched, observed || '0000000000000000000000000000000000000000'])
      const published = await rev(publishedRef)
      if (fetched === published) return { ok: true, status: 'publication-acknowledged', revision: fetched }
      try {
        // The commit just recorded, not the ref by name: a fetch outside the
        // chain (the remote panel's) may move the ref before the merge runs.
        // The message is git's own for the remote-tracking branch.
        await git(['merge', '--no-edit', '-m', await mergeMessage(fetched), fetched])
      } catch (error) {
        const conflicted = await conflictedFiles()
        if (!conflicted.length) throw error
        return { ok: false, status: 'conflicted', conflicted, revision: fetched }
      }
      await onRemoteSettled({ revision: await rev('HEAD'), remoteRevision: fetched })
      return { ok: true, status: 'merged', revision: fetched }
    })
  }

  // git's merge message for the remote-tracking branch, as a merge by name
  // writes it, for a merge of the commit that branch named.
  async function mergeMessage(commit) {
    const dir = mkdtempSync(join(tmpdir(), 'tlda-merge-msg-'))
    try {
      const source = join(dir, 'source')
      writeFileSync(source, `${commit}\t\tremote-tracking branch 'refs/remotes/${remote}/${branch}'\n`)
      return (await git(['fmt-merge-msg', '-F', source])).stdout.trim()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  async function pollOnce() {
    await fetchRemote()
    return mergeFetched()
  }

  async function publishOnce(revision) {
    if (mode === 'tlda-project') {
      const ref = proposalRef({ daemonId, branch, revision })
      try {
        const existing = (await git(['ls-remote', '--refs', remote, ref])).stdout.trim().split(/\s+/)[0] || null
        if (existing) {
          if (existing !== revision) throw new Error(`remote proposal ${ref} does not identify ${revision}`)
          return { ok: true, status: 'proposal-present', revision, ref }
        }
        const pushed = await git(['push', remote, `${revision}:${ref}`])
        const output = `${pushed.stdout || ''}\n${pushed.stderr || ''}`
        if (!output.includes(`SubmittedToBuildQueue ${revision}`)) {
          throw new Error(`remote did not return a proposal-acceptance receipt for ${revision}: ${output.trim() || 'no response'}`)
        }
        return { ok: true, status: 'proposal-accepted', revision, ref }
      } catch (error) {
        await onPublishFailed({ project, revision, remote, branch, error })
        throw error
      }
    }
    try {
      await git(['fetch', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`])
    } catch (error) {
      if (!/couldn't find remote ref|remote ref does not exist/i.test(error.stderr || error.message || '')) throw error
    }
    const remoteHead = await rev(`refs/remotes/${remote}/${branch}`)
    // Just fetched: what remains is the checkout part.
    if (remoteHead && !(await ancestor(remoteHead, revision))) return mergeFetched()
    try {
      await createGitRemotes({ sourceDir }).push(remote, branch, revision)
    } catch (error) {
      log.warn?.(`remote push rejected; fetching and merging: ${error.message}`)
      const result = await pollOnce()
      if (!result?.revision) {
        await onPublishFailed({ project, revision, remote, branch, error })
        throw error
      }
      return result
    }
    const previous = await rev(publishedRef)
    await git(['update-ref', publishedRef, revision, previous || '0000000000000000000000000000000000000000'])
    return { ok: true, status: 'published', revision }
  }

  function serialized(run) {
    operation = operation.then(run, run)
    return operation
  }

  const poll = () => serialized(pollOnce)
  const publish = revision => serialized(() => publishOnce(revision))

  return { poll, publish, refs: { observedRef, publishedRef } }
}
