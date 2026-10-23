import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const state = root => join(root, '.tlda-codex')
export function fingerprint(root) {
  const hash = createHash('sha256').update(`setup-v1:${process.version}:${process.platform}:${process.arch}`)
  for (const file of ['package.json', 'package-lock.json', ...readdirSync(join(root, 'patches')).sort().map(f => `patches/${f}`)]) {
    hash.update(file).update(readFileSync(join(root, file)))
  }
  return hash.digest('hex')
}
export function installed(root) {
  try {
    return readFileSync(join(root, 'node_modules/.codex-install-receipt'), 'utf8') === fingerprint(root)
      && ['vite', 'tsc'].every(bin => existsSync(join(root, 'node_modules/.bin', bin)))
  } catch { return false }
}
export function prepare(root) {
  if (['.env', '.env.local', '.env.production', '.env.production.local'].some(file => existsSync(join(root, file)))) {
    throw new Error('Codex setup refuses checkout .env files; use a clean isolated checkout')
  }
  const config = join(state(root), 'build-config')
  mkdirSync(config, { recursive: true })
  for (const [file, data] of Object.entries({
    'daemon.yaml': JSON.stringify({ environments: { default: 'codex-build', values: { 'codex-build': {
      database: 'http://127.0.0.1:5190', store: 'http://127.0.0.1:5190', licenseKey: '',
    } } } }),
    'server.yaml': '{}',
  })) {
    const path = join(config, file)
    if (existsSync(path)) {
      if (readFileSync(path, 'utf8') !== data) throw new Error(`Refusing to overwrite changed setup config: ${path}`)
    } else writeFileSync(path, data, { flag: 'wx' })
  }
  return config
}
export function sessionEnv(root, source = process.env) {
  // Installation retains the operator's existing registry/proxy configuration.
  // Runtime receives a separate strict allowlist in the preview launcher.
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => !/^(TLDA_|FLEET_|CLAUDE_|VITE_)/.test(key)))
  return { ...env, TLDA_CONFIG_DIR: prepare(root), TLDA_ENV: 'codex-build', NODE_ENV: 'development',
    npm_config_cache: join(state(root), 'npm-cache'),
    npm_package_config_node_gyp_devdir: join(state(root), 'node-gyp') }
}
export function startArgs(root, verb = 'start') {
  if (!['start', 'stop', 'status', 'url'].includes(verb)) throw new Error('Expected start, stop, status or url')
  return [join(root, 'cli/tlda-dev.mjs'), 'serve', verb, '--loopback', '--state-dir', join(state(root), 'previews')]
}
export function start(root, verb = 'start', run = spawnSync) {
  if (verb === 'start' && !installed(root)) throw new Error('Dependencies absent or changed: run node scripts/codex-cloud/install.mjs')
  const args = startArgs(root, verb)
  const result = run(process.execPath, args, { cwd: root, env: sessionEnv(root), stdio: 'inherit' })
  if (result.error) throw result.error
  return result.status ?? 1
}
