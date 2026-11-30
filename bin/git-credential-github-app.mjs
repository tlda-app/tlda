#!/usr/bin/env node
// Git credential protocol only: answers `get` for https://github.com with a
// short-lived installation token of the agent App assigned to the repository
// owner (shared/github-app.mjs). Requires credential.useHttpPath so Git sends
// the repository path. No token is accepted in argv, persisted, or printed
// anywhere except Git's private credential pipe on stdout.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { appForOwner, githubOwner, installationToken } from '../shared/github-app.mjs'

export function parseCredentialRequest(input) {
  return Object.fromEntries(String(input).split('\n').filter(line => line.includes('=')).map(line => {
    const split = line.indexOf('=')
    return [line.slice(0, split), line.slice(split + 1)]
  }))
}

export async function credential(operation, input, { mint = installationToken, report = () => {} } = {}) {
  if (operation !== 'get') return '' // Never store, erase, or rotate credentials.
  const fields = parseCredentialRequest(input)
  if (fields.protocol !== 'https' || String(fields.host).toLowerCase() !== 'github.com') return ''
  if (fields.username && fields.username !== 'x-access-token') return ''
  if (!fields.path) {
    report('GitHub App credential helper received no repository path, so it cannot choose an App; credential.useHttpPath=true is required for https://github.com.')
    return ''
  }
  const owner = githubOwner(fields.path)
  if (!owner || !appForOwner(owner)) return ''
  try {
    const { token } = await mint(owner)
    if (!token || /[\r\n\0]/.test(token)) return ''
    return `username=x-access-token\npassword=${token}\n\n`
  } catch (error) {
    report(`GitHub App credential for owner ${owner} unavailable: ${error.message}`)
    return ''
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // stdout is Git's private credential pipe. Never invoke this helper bare.
  const operation = process.argv[process.argv.length - 1]
  process.stdout.write(await credential(operation, readFileSync(0, 'utf8'), { report: message => console.error(message) }))
}
