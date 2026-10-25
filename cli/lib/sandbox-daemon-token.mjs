// A gated sandbox's daemon, and the agents it starts, resolve their token from
// the sandbox daemon's own config dir. This writes the preview's RW token there
// and nowhere else: the config dir must be a real directory inside the
// sandbox's state root, reached through no symlink, and an existing
// tokens.json must be a regular file. The token goes to a fresh temp file
// (0600) that is renamed over the target, so a symlink is never followed and
// a file left 0644 by anything earlier ends 0600.
import { chmodSync, lstatSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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

// Writes `content` to `target` without following a symlink there: an existing
// target must be a regular file. The content goes to a fresh temp file in the
// same dir (created exclusively, then chmod'ed to `mode`) that is renamed over
// the target, so a file left with a wider mode ends at `mode`.
export function writeFileReplacing(target, content, mode = 0o600) {
  let existing = null
  try { existing = lstatSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`${target} exists and is ${existing.isSymbolicLink() ? 'a symlink' : 'not a regular file'}; it is not written over`)
  }
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}`)
  writeFileSync(temp, content, { mode, flag: 'wx' })
  try {
    chmodSync(temp, mode)
    renameSync(temp, target)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
  return target
}

// Before a gated sandbox writes anything: every existing component from the
// filesystem root down to the sandbox state root is a real directory, not a
// symlink, owned by this user (or by root, above the state root), and each of
// the config dirs below it that exists is too, owned by this user. A symlinked
// root would otherwise send every config, log and token the sandbox writes to
// wherever it points.
export function preflightSandboxRoot({ root, configDirs = [], files = [], uid = process.getuid?.() }) {
  const target = resolve(root)
  const components = []
  for (let path = target; ; path = dirname(path)) {
    components.unshift(path)
    if (dirname(path) === path) break
  }
  for (const path of components) {
    let stat = null
    try { stat = lstatSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!stat) break
    const at = path === target ? 'the sandbox state root' : 'an ancestor of the sandbox state root'
    if (stat.isSymbolicLink()) throw new Error(`${path}, ${at} ${target}, is a symlink; the gated sandbox writes nothing`)
    if (!stat.isDirectory()) throw new Error(`${path}, ${at} ${target}, is not a directory; the gated sandbox writes nothing`)
    const owners = path === target ? [uid] : [uid, 0]
    if (uid != null && !owners.includes(stat.uid)) throw new Error(`${path}, ${at} ${target}, is owned by uid ${stat.uid}, not this user (uid ${uid})${path === target ? '' : ' or root'}; the gated sandbox writes nothing`)
  }
  for (const dir of configDirs) {
    const inside = relative(target, resolve(dir))
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`sandbox config dir ${dir} is not inside the sandbox state root ${target}; the gated sandbox writes nothing`)
    let path = target
    for (const part of inside.split(sep)) {
      path = join(path, part)
      let stat = null
      try { stat = lstatSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (!stat) break
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${path}, under the sandbox state root, is ${stat.isSymbolicLink() ? 'a symlink' : 'not a directory'}; the gated sandbox writes nothing`)
      if (uid != null && stat.uid !== uid) throw new Error(`${path}, under the sandbox state root, is owned by uid ${stat.uid}, not this user (uid ${uid}); the gated sandbox writes nothing`)
    }
  }
  // The exact files the sandbox will write: none may be a symlink or anything
  // but a regular file, wherever it sits.
  for (const file of files) {
    let stat = null
    try { stat = lstatSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error(`${file} is ${stat.isSymbolicLink() ? 'a symlink' : 'not a regular file'}; the gated sandbox writes nothing`)
  }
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
  writeFileReplacing(target, JSON.stringify({ tokenRw: token }), 0o600)
  return target
}
