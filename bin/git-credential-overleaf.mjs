#!/usr/bin/env node
// Git credential protocol only: no token is accepted in argv or persisted.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { pushApprovalFromEnv } from './overleaf-pre-push.mjs'

// Whether this credential request serves a push. Git sends the same request
// for fetch and push, so the answer comes from the Git process that started
// the transport: the helper's ancestors up to the first non-Git process above
// a Git one. A whitespace token `push` or `send-pack` in any of those Git
// command lines counts as a push. Returns null when the ancestry cannot be read.
export function gitPushAncestor(pid = process.ppid, run = spawnSync) {
  let seenGit = false
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    const result = run('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8' })
    const line = result.status === 0 ? String(result.stdout).trim() : ''
    const match = line.match(/^(\d+)\s+(.*)$/)
    if (!match) return null
    const args = match[2].split(/\s+/)
    const isGit = /^git(?:-|$)/.test(path.basename(args[0] || ''))
    if (isGit) {
      seenGit = true
      if (args.includes('push') || args.includes('send-pack')) return { push: true, pid }
    } else if (seenGit) {
      return { push: false }
    }
    pid = Number(match[1])
  }
  return seenGit ? { push: false } : null
}

export function credential(operation, input, env = process.env, run = spawnSync, report = () => {}, { tokenFile = null, pushAncestor = () => gitPushAncestor(process.ppid, run) } = {}) {
  if (operation !== 'get') return '' // Never store, erase, or rotate credentials.
  const fields = Object.fromEntries(input.trim().split('\n').map(line => {
    const split = line.indexOf('=')
    return [line.slice(0, split), line.slice(split + 1)]
  }))
  if (fields.protocol !== 'https' || fields.host !== 'git.overleaf.com'
      || (fields.username && fields.username !== 'git')) return ''
  // Overleaf is fetch-only for agents. A push gets a credential only with the
  // same approval reference the pre-push hook requires.
  if (!pushApprovalFromEnv(env)) {
    const ancestry = pushAncestor()
    if (!ancestry || ancestry.push) {
      report(ancestry
        ? `Overleaf credential withheld: this request serves a push (Git process ${ancestry.pid}) and neither TLDA_PUSH_APPROVAL_ID nor OVERLEAF_PUSH_APPROVED holds a chat reference. Pushing to Overleaf needs Skip's explicit approval; pass its chat id for this push as TLDA_PUSH_APPROVAL_ID='chat#<id>'.`
        : 'Overleaf credential withheld: the Git process ancestry could not be read with ps, so this request cannot be shown to be a fetch rather than a push, and neither TLDA_PUSH_APPROVAL_ID nor OVERLEAF_PUSH_APPROVED holds a chat reference.')
      return ''
    }
  }
  let password = env.OVERLEAF_TOKEN
  if (!password && tokenFile) {
    try {
      password = readFileSync(tokenFile, 'utf8').trim()
    } catch (error) {
      report(`Overleaf token file ${tokenFile} could not be read (${error.code || error.message}).`)
      return ''
    }
  }
  if (!password) {
    // The existing macOS helper consumes the Keychain item internally. Its
    // stdout/stderr stay private; failure is not proof of global absence.
    const result = run('git', ['credential-osxkeychain', 'get'], {
      input: 'protocol=https\nhost=git.overleaf.com\nusername=git\n\n',
      encoding: 'utf8', env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    })
    if (result.status !== 0) {
      report('OVERLEAF_TOKEN absent from this process; macOS Keychain helper did not complete successfully (unavailable, denied, interrupted, or failed). This does not establish absent or rejected credentials.')
      return ''
    }
    password = result.stdout?.split('\n').find(line => line.startsWith('password='))?.slice(9)
    if (!password) report('OVERLEAF_TOKEN absent from this process; macOS Keychain helper returned no matching credential. Credential presence elsewhere is unknown.')
  }
  if (!password || /[\r\n\0]/.test(password)) return ''
  return `username=git\npassword=${password}\n\n`
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // stdout is Git's private credential pipe. Never invoke this helper bare.
  // Usage: git-credential-overleaf.mjs [--token-file PATH] OPERATION
  const args = process.argv.slice(2)
  const tokenFile = args[0] === '--token-file' ? args[1] : null
  process.stdout.write(credential(args[args.length - 1], readFileSync(0, 'utf8'), process.env, spawnSync, message => console.error(message), { tokenFile }))
}
