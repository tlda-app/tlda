import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeRefComponent } from './source-git-store.mjs'
import { parseHistorySeedRef, parseProposalRef } from '../../shared/history-seed-ref.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'
export { parseProposalRef, parseDaemonProposalRef, proposalRef } from '../../shared/history-seed-ref.mjs'

const ZERO = '0000000000000000000000000000000000000000'

function runGit(gitDir, args, { input = null, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--git-dir', gitDir, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', code => {
      const out = Buffer.concat(stdout).toString('utf8')
      const err = Buffer.concat(stderr).toString('utf8')
      if (code === 0) resolve({ stdout: out, stderr: err })
      else reject(Object.assign(new Error(err.trim() || `git ${args.join(' ')} exited ${code}`), { code, stdout: out, stderr: err }))
    })
    child.stdin.end(input == null ? undefined : input)
  })
}

export async function validateProposalUpdates({ gitDir, project, daemonId, input }) {
  const headRef = `refs/tlda/source/${encodeRefComponent(project)}`
  const head = await runGit(gitDir, ['rev-parse', '--verify', '--quiet', headRef])
    .then(result => result.stdout.trim() || null, () => null)
  for (const line of String(input).trim().split('\n').filter(Boolean)) {
    const [oldRevision, newRevision, ref] = line.trim().split(/\s+/)
    const seed = parseHistorySeedRef(ref, daemonId)
    if (seed) {
      if (seed.revision !== newRevision || (oldRevision !== ZERO && oldRevision !== newRevision)) {
        throw new Error(`history seed ref must be a new immutable ref in the authenticated daemon namespace: ${ref}`)
      }
      // old === new is an idempotent re-push of already-durable bytes: nothing
      // further to judge. Moves still refuse above.
      continue
    }
    const parsed = parseProposalRef(ref, daemonId)
    if (!parsed || parsed.revision !== newRevision || (oldRevision !== ZERO && oldRevision !== newRevision)) {
      throw new Error(`proposal ref must be a new immutable ref in the authenticated daemon namespace: ${ref}`)
    }
    // Same bytes already durable: an idempotent re-push changes nothing, so
    // there is nothing further to judge. New refs take the full ancestry and
    // pin validation below; moves still refuse above.
    if (oldRevision === newRevision) continue
    if (head) {
      try {
        await runGit(gitDir, ['merge-base', '--is-ancestor', head, newRevision])
      } catch {
        const error = new Error(`WrongHead ${head}`)
        error.wrongHead = head
        throw error
      }
    }
    // Guarded pin, read from the immutable proposal itself: the accepted head
    // must still be what the caller reviewed. A mismatch refuses with
    // WrongHead so the proposer learns the head it was judged against; a
    // malformed pin refuses as itself, and an unreadable commit fails the push
    // loudly instead of passing as unguarded. Unguarded proposals (no trailer)
    // keep the ancestry rule above and nothing else.
    const message = (await runGit(gitDir, ['log', '-1', '--format=%B', newRevision])).stdout
    const guarded = parseGuardedSourcePinTrailer(message)
    if (guarded.error) {
      throw new Error(`proposal ${newRevision.slice(0, 12)} carries ${guarded.error}`)
    }
    if (guarded.present) {
      // Republishing the revision that already IS the accepted head carries no
      // new content, so the pin has nothing left to protect. Every other
      // revision keeps the full obligation below.
      const republishOfAcceptedHead = head !== null && newRevision === head
      if (guarded.pin === null) {
        if (head && !republishOfAcceptedHead) {
          const error = new Error(`WrongHead ${head}`)
          error.wrongHead = head
          throw error
        }
      } else if (head !== guarded.pin) {
        if (head && !republishOfAcceptedHead) {
          const error = new Error(`WrongHead ${head}`)
          error.wrongHead = head
          throw error
        }
        if (!head) throw new Error(`stale-base: proposal pins accepted head ${guarded.pin}, but ${project} has no accepted head`)
      }
    }
  }
  return true
}

export async function listProposalRefs(gitDir) {
  const result = await runGit(gitDir, [
    'for-each-ref', '--format=%(refname) %(objectname)', 'refs/tlda/proposals/',
  ])
  return result.stdout.trim().split('\n').filter(Boolean).map(line => {
    const space = line.lastIndexOf(' ')
    const ref = line.slice(0, space)
    const revision = line.slice(space + 1)
    const parsed = parseProposalRef(ref)
    return parsed && parsed.revision === revision ? { ...parsed, ref } : null
  }).filter(Boolean)
}

/**
 * Whether startup recovery should leave this proposal alone: it was never
 * queued (`queued` false), and the project's accepted head already descends
 * from it. Such a ref was refused when it was pushed, the refusal was said
 * then, and the daemon has since had a later proposal accepted on top of it;
 * re-admitting it at each server start only refuses it again and repeats a
 * notice that stopped being true. The ref itself is left in place.
 */
export async function proposalSupersededByAcceptedHead({ gitDir, project, revision, queued }) {
  if (queued) return false
  const head = await runGit(gitDir, ['rev-parse', '--verify', '--quiet', `refs/tlda/source/${encodeRefComponent(project)}`])
    .then(result => result.stdout.trim() || null, () => null)
  if (!head || head === revision) return false
  return runGit(gitDir, ['merge-base', '--is-ancestor', revision, head]).then(() => true, () => false)
}

export function installProposalHooks(gitDir, hookScript) {
  const hooks = join(gitDir, 'hooks')
  mkdirSync(hooks, { recursive: true })
  const pre = join(hooks, 'pre-receive')
  const post = join(hooks, 'post-receive')
  writeFileSync(pre, '#!/bin/sh\nexec "$TLDA_NODE" "$TLDA_GIT_PROPOSAL_HOOK" pre-receive\n')
  writeFileSync(post, '#!/bin/sh\nexec "$TLDA_NODE" "$TLDA_GIT_PROPOSAL_HOOK" post-receive\n')
  chmodSync(pre, 0o755)
  chmodSync(post, 0o755)
  return { hookScript }
}

export { runGit }
