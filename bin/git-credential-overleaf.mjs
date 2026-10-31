#!/usr/bin/env node
// Git credential protocol only: no token is accepted in argv or persisted.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function credential(operation, input, env = process.env, run = spawnSync, report = () => {}) {
  if (operation !== 'get') return '' // Never store, erase, or rotate credentials.
  const fields = Object.fromEntries(input.trim().split('\n').map(line => {
    const split = line.indexOf('=')
    return [line.slice(0, split), line.slice(split + 1)]
  }))
  if (fields.protocol !== 'https' || fields.host !== 'git.overleaf.com'
      || (fields.username && fields.username !== 'git')) return ''
  let password = env.OVERLEAF_TOKEN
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
  process.stdout.write(credential(process.argv[2], readFileSync(0, 'utf8'), process.env, spawnSync, message => console.error(message)))
}
