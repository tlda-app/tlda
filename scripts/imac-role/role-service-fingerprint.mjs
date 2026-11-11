#!/usr/bin/env node
// role-service-fingerprint.mjs — what a long-lived role service runs, as one
// digest, so an ordinary app deploy can leave it running when nothing it runs
// has changed.
//
//   node role-service-fingerprint.mjs <checkout> <voice|broker> [--role <root>]
//
// Every ordinary testing deploy stopped and restarted voice and the broker,
// which cut Skip's dictation off mid-speech (2026-11-11: 31 of 34 voice
// close/open pairs fell on deploy intervals). A service is kept across a
// deploy only when the candidate checkout's fingerprint equals the one
// recorded when the running process was launched.
//
// voice: the bridge's import closure inside the checkout, the installed
//   version of every package it imports, its launch line in role-start.sh,
//   the node version, and the Deepgram key file's digest (never its bytes).
// broker: the broker config template, its launch line in role-start.sh and
//   the nats-server version.
//
// Versioned at scripts/imac-role/; run from the checkout it fingerprints.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;])import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g
const BUILTINS = new Set(builtinModules.flatMap(name => [name, `node:${name}`]))

function packageName(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

// The files a module loads from the checkout, and the packages it imports.
export function importClosure(tree, entry) {
  const files = new Set()
  const packages = new Set()
  const pending = [resolve(tree, entry)]
  while (pending.length) {
    const file = pending.pop()
    if (files.has(file)) continue
    if (!existsSync(file)) throw new Error(`${relative(tree, file)} is imported but missing`)
    files.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(IMPORT_RE)) {
      const specifier = match[1] || match[2] || match[3]
      if (BUILTINS.has(specifier)) continue
      if (specifier.startsWith('.')) pending.push(resolve(dirname(file), specifier))
      else packages.add(packageName(specifier))
    }
  }
  return { files: [...files].sort(), packages: [...packages].sort() }
}

function installedVersion(tree, name) {
  const manifest = join(tree, 'node_modules', name, 'package.json')
  return existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).version : 'absent'
}

function launchLine(tree, marker) {
  const lines = readFileSync(join(tree, 'scripts/imac-role/role-start.sh'), 'utf8').split('\n')
  const found = lines.filter(line => line.includes(marker))
  if (!found.length) throw new Error(`role-start.sh has no launch line containing ${marker}`)
  return found.join('\n')
}

function digestFile(path) {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent'
}

export function serviceInputs(tree, service, { role = null, natsVersion = null } = {}) {
  if (service === 'voice') {
    const { files, packages } = importClosure(tree, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs')
    return [
      ...files.map(file => `file ${relative(tree, file)} ${digestFile(file)}`),
      ...packages.map(name => `package ${name} ${installedVersion(tree, name)}`),
      `launch ${launchLine(tree, '--port 8180 --host 127.0.0.1')}`,
      `node ${process.version}`,
      `key ${role ? digestFile(join(role, 'config/deepgram.key')) : 'unknown'}`,
    ]
  }
  if (service === 'broker') {
    return [
      `template ${digestFile(join(tree, 'config/examples/nats-server.conf'))}`,
      `launch ${launchLine(tree, "-c '$BROKER_CONF'")}`,
      `nats ${natsVersion ?? execFileSync('nats-server', ['--version'], { encoding: 'utf8' }).trim()}`,
    ]
  }
  throw new Error(`no fingerprint is defined for service ${service}`)
}

export function serviceFingerprint(tree, service, options) {
  return createHash('sha256').update(serviceInputs(tree, service, options).join('\n')).digest('hex')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [tree, service] = process.argv.slice(2)
  const roleIndex = process.argv.indexOf('--role')
  const role = roleIndex > 0 ? process.argv[roleIndex + 1] : null
  if (!tree || !service) {
    console.error('usage: role-service-fingerprint.mjs <checkout> <voice|broker> [--role <root>]')
    process.exit(2)
  }
  try { console.log(serviceFingerprint(resolve(tree), service, { role })) }
  catch (error) { console.error(`role-service-fingerprint: ${error.message}`); process.exit(1) }
}
