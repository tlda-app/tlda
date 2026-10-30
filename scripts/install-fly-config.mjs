import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import YAML from 'yaml'
import { validateDaemonConfigTopLevel, validateServerConfigTopLevel, validateStrictEnvironments } from '../shared/daemon-config-schema.mjs'
import { applyReaderTransition, configHash, validateReaderTransition } from './fly-reader-config.mjs'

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
export function installFlyConfig(privateRoot, instances, { dryRun = false, readerTransition = null } = {}) {
  if (readerTransition) validateReaderTransition(readerTransition)
  let transitionMatched = false
  const destinations = new Set()
  const plan = instances.map(({ deployment, installed }) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(deployment)) throw new Error('Invalid private deployment name')
    const destination = existsSync(installed) ? realpathSync(installed) : resolve(installed)
    if (destinations.has(destination)) throw new Error('Main and preview configuration directories must be separate')
    destinations.add(destination)
    const source = completePair(join(privateRoot, deployment))
    const present = files.filter(file => existsSync(join(destination, file)))
    if (present.length && present.length !== files.length) throw new Error(`Incomplete installed configuration for ${deployment}`)
    if (present.length) {
      const current = completePair(destination)
      for (const file of files) {
        if (readerTransition?.deployment === deployment) {
          if (file === 'server.yaml' && !source[file].bytes.equals(Buffer.from(readerTransition.server, 'base64'))) throw new Error('Reader transition does not match the declared server bytes')
          if (file === 'daemon.yaml' && configHash(source[file].bytes) !== readerTransition.expectedDaemon) throw new Error('Reader transition cannot change the declared daemon bytes')
          applyReaderTransition(destination, readerTransition, { dryRun: true })
          transitionMatched = true
        } else if (!isDeepStrictEqual(source[file].value, current[file].value)) {
          throw new Error(`Private source/installed drift for ${deployment}/${file}; refusing to replace installed values`)
        }
      }
    } else if (existsSync(destination) && readdirSync(destination).length) {
      throw new Error(`Missing installed configuration in nonempty ${deployment} state directory; refusing initialization`)
    }
    return { deployment, destination, source, initialize: !present.length, existed: existsSync(destination) }
  })
  if (readerTransition && (!transitionMatched || plan.some(item => item.initialize))) throw new Error('Reader transition requires existing complete pairs and its exact selected deployment')
  // Equivalent accepted pairs need no write, including when comments differ.
  // Prepare every fresh pair beside its destination before publishing any of
  // them. Renaming a complete directory prevents a failed file write leaving
  // half a pair. Existing nonempty state is never replaced by initialization.
  const prepared = [], published = []
  if (!dryRun) try {
    if (readerTransition) {
      const item = plan.find(item => item.deployment === readerTransition.deployment)
      applyReaderTransition(item.destination, readerTransition)
    }
    for (const item of plan.filter(item => item.initialize)) {
      mkdirSync(dirname(item.destination), { recursive: true })
      const staged = mkdtempSync(join(dirname(item.destination), '.tlda-config-'))
      prepared.push({ ...item, staged })
      for (const file of files) writeFileSync(join(staged, file), item.source[file].bytes, { flag: 'wx', mode: 0o600, flush: true })
    }
    for (const item of prepared) {
      renameSync(item.staged, item.destination)
      published.push(item)
    }
  } catch (error) {
    for (const item of published.reverse()) {
      renameSync(item.destination, item.staged)
      if (item.existed) mkdirSync(item.destination)
    }
    throw error
  } finally {
    for (const item of prepared) rmSync(item.staged, { recursive: true, force: true })
  }
  return { instances: plan.map(item => item.deployment), dryRun }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    const dryRun = args.at(-1) === '--dry-run'
    if (dryRun) args.pop()
    let readerTransition = null
    const transitionAt = args.indexOf('--reader-transition')
    if (transitionAt >= 0) {
      if (transitionAt !== args.length - 2) throw new Error('Reader transition must be the final named argument')
      readerTransition = JSON.parse(readFileSync(args[transitionAt + 1], 'utf8'))
      args.splice(transitionAt, 2)
    }
    const [root, deployment, installed, preview, previewInstalled] = args
    if (![3, 5].includes(args.length)) throw new Error('Usage: install-fly-config.mjs <private-root> <deployment> <installed-dir> [<preview-deployment> <preview-installed-dir>] [--dry-run]')
    const instances = [{ deployment, installed }]
    if (preview) instances.push({ deployment: preview, installed: previewInstalled })
    console.log(JSON.stringify(installFlyConfig(root, instances, { dryRun, readerTransition })))
  } catch (error) {
    console.error(`[entrypoint] FATAL: ${error.message}`)
    process.exitCode = 1
  }
}
