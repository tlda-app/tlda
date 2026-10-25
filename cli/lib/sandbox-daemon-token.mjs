// A gated sandbox's daemon, and the agents it starts, resolve their token from
// the sandbox daemon's own config dir. This writes the preview's RW token there
// and nowhere else: the config dir must be a real directory inside the
// sandbox's state root, reached through no symlink, and an existing
// tokens.json must be a regular file. The token goes to a fresh temp file
// (0600) that is renamed over the target, so a symlink is never followed and
// a file left 0644 by anything earlier ends 0600.
import { chmodSync, lstatSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join, relative, resolve } from 'node:path'

// Credentials a sandbox daemon must never inherit from the shell that started
// it: an inherited TLDA_TOKEN outranks the sandbox's tokens.json, so a daemon
// launched from a shell holding the live operator token would carry the live
// credential into the sandbox, and an auth test there would measure that.
export const INHERITED_CREDENTIAL_ENV = ['TLDA_TOKEN', 'TLDA_TOKEN_RW', 'TLDA_TOKEN_READ', 'TLDA_TOKEN_AGENT', 'TLDA_BROKER_PASSWORD']

export function sandboxDaemonEnv(inherited, sandbox) {
  const env = { ...inherited }
  for (const name of INHERITED_CREDENTIAL_ENV) delete env[name]
  return { ...env, ...sandbox }
}

export function writeSandboxDaemonToken({ root, configDir, token }) {
  const rootReal = realpathSync(root)
  const dirStat = lstatSync(configDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`sandbox daemon config dir ${configDir} is ${dirStat.isSymbolicLink() ? 'a symlink' : 'not a directory'}; the sandbox token is not written there`)
  }
  const dirReal = realpathSync(configDir)
  const inside = relative(rootReal, dirReal)
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error(`sandbox daemon config dir ${configDir} resolves to ${dirReal}, outside the sandbox root ${rootReal}; the sandbox token is not written there`)
  }
  // The same path below the root with nothing resolved: a symlinked component
  // between the root and the config dir changes it.
  if (relative(resolve(root), resolve(configDir)) !== inside) {
    throw new Error(`sandbox daemon config dir ${configDir} is reached through a symlink (it resolves to ${dirReal}); the sandbox token is not written there`)
  }
  const target = join(dirReal, 'tokens.json')
  let existing = null
  try { existing = lstatSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`${target} exists and is ${existing.isSymbolicLink() ? 'a symlink' : 'not a regular file'}; the sandbox token is not written over it`)
  }
  const temp = join(dirReal, `.tokens.json.${process.pid}.${randomBytes(6).toString('hex')}`)
  writeFileSync(temp, JSON.stringify({ tokenRw: token }), { mode: 0o600, flag: 'wx' })
  try {
    chmodSync(temp, 0o600)
    renameSync(temp, target)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
  return target
}
