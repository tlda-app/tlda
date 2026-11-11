import { randomUUID } from 'crypto'
import dns from 'dns'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { getActiveEnvName } from '../shared/config.mjs'

export function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

export function resolveSpawnCwd(cwd) {
  const resolved = path.resolve(cwd || process.cwd())
  return resolved === path.parse(resolved).root ? repoRoot() : resolved
}

export function sanitizeSessionName(name) {
  const safe = String(name || '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return safe || 'agent'
}

// A minted agent's tmux session. The mint id makes it unique by construction:
// a session named only for the friendly name was shared by every identity that
// ever held that name, so one process read as all of them alive, a kill of one
// ended another, and a wake collided with whoever held the name now. Wake
// derives the same name from the same mint, so it resumes where it launched.
export function mintSessionName(name, mintId) {
  const base = `fleet-${sanitizeSessionName(name)}`
  const suffix = String(mintId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8)
  return suffix ? `${base}-${suffix}` : base
}

export function newFleetId() {
  return `fleet:${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

export function newLocalAgentId() {
  return `local:${randomUUID()}`
}

export function gitAuthorEnv(fleetId, friendlyName) {
  if (!fleetId) return []
  const env = [`GIT_AUTHOR_EMAIL=${fleetId}@fleet.local`]
  if (friendlyName) env.unshift(`GIT_AUTHOR_NAME=${friendlyName}`)
  return env
}

export function activeEnvName(_config = null, env = process.env) {
  if (env.TLDA_ENV) return env.TLDA_ENV
  return getActiveEnvName()
}

export async function resolveDnsAlias(api) {
  let host = null
  try {
    host = new URL(api).hostname
  } catch {
    return null
  }
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return null
  try {
    const addresses = await dns.promises.lookup(host, { all: true })
    const found = addresses.find((a) => a.family === 4) || addresses[0]
    return found?.address ? { host, address: found.address } : null
  } catch {
    return null
  }
}
