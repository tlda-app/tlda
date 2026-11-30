// Short-lived GitHub App installation tokens for the agent Apps on this
// machine. The App is chosen from the repository owner; the installation is
// discovered through the API rather than read from a sidecar, because a
// sidecar can name an installation that no longer exists.
//
// A token is returned to the caller only. Never print it, put it in argv or a
// URL, or cache it: mint another one instead.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createSign } from 'node:crypto'

// qtm285 (classroom-agents) is deliberately absent: publishing to the live
// course site needs Skip's word, so no agent shell may hold a token that can
// push there.
export const OWNER_APPS = Object.freeze({
  'tlda-labs': 'tlda-labs-agents',
  'davidahirshberg': 'davidahirshberg-agents',
  'tlda-sandbox': 'tlda-sandbox',
})

export function credentialDirectory(env = process.env) {
  return env.TLDA_GITHUB_CREDENTIAL_DIR || path.join(homedir(), '.config/tlda/credentials/agents/github')
}

export function appForOwner(owner) {
  const key = String(owner || '').toLowerCase()
  return Object.hasOwn(OWNER_APPS, key) ? OWNER_APPS[key] : null
}

// The owner of a GitHub repository named by an https URL, an scp-style
// `git@github.com:owner/repo` destination, a credential-protocol path
// (`owner/repo.git`), or `owner/repo`.
export function githubOwner(value) {
  const text = String(value || '').trim()
  if (!text) return null
  let rest = text
  const scp = text.match(/^(?:[^/@:]+@)?github\.com:(.+)$/i)
  if (scp) rest = scp[1]
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url
    try { url = new URL(text) } catch { return null }
    if (url.hostname.toLowerCase() !== 'github.com') return null
    rest = url.pathname
  }
  const owner = rest.replace(/^\/+/, '').split('/')[0]
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) ? owner : null
}

export async function installationToken(owner, { env = process.env, fetchImpl = fetch } = {}) {
  const app = appForOwner(owner)
  if (!app) throw new Error(`No agent GitHub App is assigned to owner ${owner}; assigned owners: ${Object.keys(OWNER_APPS).join(', ')}`)
  const directory = credentialDirectory(env)
  const read = async (suffix) => {
    const file = path.join(directory, `${app}.${suffix}`)
    try {
      return await fs.readFile(file)
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`GitHub App ${app} (owner ${owner}) has no ${suffix} at ${file} on this machine`)
      throw error
    }
  }
  const appId = String(await read('app-id')).trim()
  const key = await read('pem')
  const now = Math.floor(Date.now() / 1000)
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`
  const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url')}`
  const api = async (route, method = 'GET') => {
    const response = await fetchImpl(`https://api.github.com${route}`, {
      method, signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json' },
    })
    const data = await response.json()
    if (!response.ok) throw new Error(`GitHub App ${app}: ${method} ${route}: HTTP ${response.status}: ${data.message}`)
    return data
  }
  const installations = await api('/app/installations')
  const installation = installations.find(item => item.account?.login?.toLowerCase() === String(owner).toLowerCase())
  if (!installation) {
    const accounts = installations.map(item => item.account?.login).filter(Boolean)
    throw new Error(`GitHub App ${app} has no installation on ${owner}; it is installed on: ${accounts.join(', ') || 'nothing'}`)
  }
  const result = await api(`/app/installations/${installation.id}/access_tokens`, 'POST')
  if (!result.token) throw new Error(`GitHub App ${app}: installation ${installation.id} returned no token`)
  return { token: result.token, permissions: result.permissions || {}, app, installationId: installation.id }
}
