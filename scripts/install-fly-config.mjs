import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import YAML from 'yaml'
import { validateDaemonConfigTopLevel, validateServerConfigTopLevel, validateStrictEnvironments } from '../shared/daemon-config-schema.mjs'

const files = ['server.yaml', 'daemon.yaml']

function completePair(directory) {
  const pair = {}
  for (const file of files) {
    const path = join(directory, file)
    if (!lstatSync(path).isFile()) throw new Error(`Private configuration requires a regular ${file}`)
    const bytes = readFileSync(path)
    let value
    try { value = YAML.parse(bytes.toString()) }
    catch { throw new Error(`Private ${file} is not valid YAML (values withheld)`) }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
      throw new Error(`Private ${file} must be a complete configuration object`)
    }
    rejectTemplateValues(value, file)
    try {
      if (file === 'server.yaml') validateServerConfigTopLevel(value)
      else {
        validateDaemonConfigTopLevel(value)
        const environments = validateStrictEnvironments(value.environments)
        if (!environments[value.environments.default]) throw new Error('Missing default environment')
        for (const environment of Object.values(environments)) for (const field of ['database', 'store']) {
          const url = new URL(environment[field])
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid environment destination')
        }
      }
    } catch { throw new Error(`Private ${file} fails the current configuration schema (values withheld)`) }
    pair[file] = { bytes, value }
  }
  return pair
}

function rejectTemplateValues(value, file) {
  if (typeof value === 'string') {
    if (/__[A-Z][A-Z0-9_]*__|\bYOUR[_-]|\byour-[a-z]/i.test(value)) throw new Error(`Private ${file} contains an unresolved placeholder`)
    for (const match of value.matchAll(/(?:https?|wss?):\/\/[^\s"'<>]+/g)) {
      let host
      try { host = new URL(match[0]).hostname } catch { throw new Error(`Private ${file} contains an invalid URL`) }
      if (/(^|\.)(example\.(com|net|org)|example|invalid|test)$/.test(host) || host.includes('example-tailnet')) {
        throw new Error(`Private ${file} contains an example destination`)
      }
    }
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) rejectTemplateValues(child, file)
  }
}

/** Value-preserving adoption only. Never overwrite an unreviewed installed edit. */
export function installFlyConfig(privateRoot, instances, { dryRun = false } = {}) {
  const destinations = new Set()
  const plan = instances.map(({ deployment, installed }) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(deployment)) throw new Error('Invalid private deployment name')
    const destination = resolve(installed)
    if (destinations.has(destination)) throw new Error('Main and preview configuration directories must be separate')
    destinations.add(destination)
    const source = completePair(join(privateRoot, deployment))
    const present = files.filter(file => existsSync(join(destination, file)))
    if (present.length && present.length !== files.length) throw new Error(`Incomplete installed configuration for ${deployment}`)
    if (present.length) {
      const current = completePair(destination)
      for (const file of files) {
        if (!isDeepStrictEqual(source[file].value, current[file].value)) {
          throw new Error(`Private source/installed drift for ${deployment}/${file}; refusing to replace installed values`)
        }
      }
    }
    return { deployment, destination, source }
  })
  // Preflight both instances before changing either. The image owns only these
  // two files: databases, projects, uploads and public assets stay untouched.
  if (!dryRun) for (const { destination, source } of plan) {
    mkdirSync(destination, { recursive: true })
    for (const file of files) writeFileSync(join(destination, file), source[file].bytes, { mode: 0o600 })
  }
  return { instances: plan.map(item => item.deployment), dryRun }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    const dryRun = args.at(-1) === '--dry-run'
    if (dryRun) args.pop()
    const [root, deployment, installed, preview, previewInstalled] = args
    if (![3, 5].includes(args.length)) throw new Error('Usage: install-fly-config.mjs <private-root> <deployment> <installed-dir> [<preview-deployment> <preview-installed-dir>] [--dry-run]')
    const instances = [{ deployment, installed }]
    if (preview) instances.push({ deployment: preview, installed: previewInstalled })
    console.log(JSON.stringify(installFlyConfig(root, instances, { dryRun })))
  } catch (error) {
    console.error(`[entrypoint] FATAL: ${error.message}`)
    process.exitCode = 1
  }
}
