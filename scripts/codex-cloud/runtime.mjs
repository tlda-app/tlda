import { createHash } from 'node:crypto'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'

const ENV_KEYS = ['R_HOME', 'RHOME', 'R_LIBS_USER', 'R_LIBS_SITE', 'CHROMIUM_PATH', 'XDG_CACHE_HOME']
export const runtimePrefix = root => join(root, '.tlda-codex/tools')
const manifestPath = root => join(root, 'scripts/codex-cloud/runtime.lock.json')
const helperPath = root => join(root, 'scripts/codex-cloud/runtime.py')

export function runtimeFingerprint(root) {
  return createHash('sha256').update(readFileSync(manifestPath(root))).update(readFileSync(helperPath(root))).digest('hex')
}
export function targetNodeVersion(root) {
  const version = JSON.parse(readFileSync(manifestPath(root), 'utf8')).node?.version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Runtime manifest must pin node.version')
  return version
}
function executable(file) {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile() } catch { return false }
}
function contained(prefix, file) {
  if (typeof file !== 'string' || !isAbsolute(file)) return false
  const rel = relative(resolve(prefix), resolve(file))
  return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel)
}
export function readRuntime(root, { fresh = true } = {}) {
  try {
    const prefix = runtimePrefix(root)
    const receipt = JSON.parse(readFileSync(join(prefix, 'receipt.json'), 'utf8'))
    if (fresh && receipt.fingerprint !== runtimeFingerprint(root)) return null
    if (!contained(prefix, receipt.node) || !executable(receipt.node)) return null
    if (!Array.isArray(receipt.paths) || !receipt.paths.length || receipt.paths.some(path => !contained(prefix, path))) return null
    if (!receipt.env || ENV_KEYS.some(key => typeof receipt.env[key] !== 'string')) return null
    if (!contained(prefix, receipt.env.CHROMIUM_PATH)) return null
    if (fresh) {
      if (!executable(receipt.env.CHROMIUM_PATH)) return null
      for (const name of ['R', 'Rscript', 'quarto']) {
        if (!receipt.paths.some(path => executable(join(path, name)))) return null
      }
      if (!statSync(join(prefix, 'node/lib/node_modules/npm/bin/npm-cli.js')).isFile()) return null
    }
    // Stopping/status needs the old Node even when another tool needs repair.
    // Do not copy arbitrary keys from an installation receipt into a process.
    return { fingerprint: receipt.fingerprint, node: receipt.node, paths: receipt.paths,
      env: Object.fromEntries(ENV_KEYS.map(key => [key, receipt.env[key]])) }
  } catch { return null }
}
export const runtimeReady = root => Boolean(readRuntime(root))
export function runtimeEnvironment(receipt, source) {
  return receipt ? { ...source, ...receipt.env, PATH: [...receipt.paths, source.PATH || ''].filter(Boolean).join(delimiter) } : source
}
export function runtimeNpmCli(root) { return join(runtimePrefix(root), 'node/lib/node_modules/npm/bin/npm-cli.js') }

export async function ensureRuntime(root, { runBounded }) {
  const existing = readRuntime(root)
  if (existing) return existing
  const expected = runtimeFingerprint(root)
  const code = await runBounded('python3', [helperPath(root), '--prefix', runtimePrefix(root), '--manifest', manifestPath(root)])
  if (code !== 0) throw new Error(`Pinned runtime preparation failed (exit ${code})`)
  if (runtimeFingerprint(root) !== expected) throw new Error('Runtime inputs changed during preparation')
  const receipt = readRuntime(root)
  if (!receipt) throw new Error('Runtime preparation did not produce a current verified tool receipt')
  return receipt
}
