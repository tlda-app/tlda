import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import YAML from 'yaml'
import { validateServerConfigTopLevel } from '../shared/daemon-config-schema.mjs'
import { classroomReaderUrls } from '../server/lib/classroom-reader-session.mjs'

export const configHash = bytes => createHash('sha256').update(bytes).digest('hex')

// Top-level keys a reviewed transition may delete outright, each a one-line
// entry. The Fly deployments stop naming the retired tlda-voice box this way.
export const REMOVABLE_SERVER_KEYS = ['deepgramBridgeUrl', 'deepgramDirectUrl']

/** One explicitly reviewed value transition, never permission for other drift. */
export function prepareReaderTransition({ deployment, oldServer, daemon, server, expectedServer, expectedDaemon }) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(deployment) || !/^[a-f0-9]{64}$/.test(expectedServer || '')
    || !/^[a-f0-9]{64}$/.test(expectedDaemon || '')) throw new Error('A reader transition requires a deployment and both pinned installed hashes')
  if (configHash(oldServer) !== expectedServer || configHash(daemon) !== expectedDaemon) throw new Error('Installed configuration differs from the pinned server/daemon pair')
  const before = YAML.parseDocument(oldServer.toString()), after = YAML.parseDocument(server.toString())
  if (before.errors.length || after.errors.length) throw new Error('Reader configuration is not valid YAML')
  const oldValue = before.toJS(), newValue = after.toJS()
  validateServerConfigTopLevel(oldValue); validateServerConfigTopLevel(newValue)
  const oldReaders = classroomReaderUrls(oldValue.classroomReaderUrls), readers = classroomReaderUrls(newValue.classroomReaderUrls)
  const removedKeys = REMOVABLE_SERVER_KEYS.filter(key => before.has(key) && !after.has(key))
  if (isDeepStrictEqual(oldReaders, readers) && !removedKeys.length) throw new Error('Reader configuration has no value change')
  const oldNode = before.get('classroomReaderUrls', true), newNode = after.get('classroomReaderUrls', true)
  if (!oldNode?.range || !newNode?.range) throw new Error('Both configurations must explicitly declare classroomReaderUrls')
  const oldText = oldServer.toString(), newText = server.toString()
  // The only authorized delta, as edits in the old text: the reader value
  // swapped, and each removed key's own line deleted. Anything else differs.
  const edits = [[oldNode.range[0], oldNode.range[1], newText.slice(newNode.range[0], newNode.range[1])]]
  for (const key of removedKeys) {
    const pair = before.contents.items.find(item => item.key?.value === key)
    const start = oldText.lastIndexOf('\n', pair.key.range[0] - 1) + 1
    const lineEnd = oldText.indexOf('\n', pair.value.range[1])
    const end = lineEnd < 0 ? oldText.length : lineEnd + 1
    if (oldText.slice(start, end).replace(/\n$/, '').includes('\n')) throw new Error(`${key} can be removed only as a one-line entry`)
    edits.push([start, end, ''])
  }
  let authorized = oldText
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0])) authorized = authorized.slice(0, start) + text + authorized.slice(end)
  if (authorized !== newText) {
    throw new Error(`Only the reviewed classroomReaderUrls value and the removal of ${REMOVABLE_SERVER_KEYS.join(' or ')} may change; all other server bytes must remain identical`)
  }
  return { version: 1, deployment, expectedServer, expectedDaemon, serverHash: configHash(server), removedKeys,
    oldServer: Buffer.from(oldServer).toString('base64'), server: Buffer.from(server).toString('base64') }
}

export function validateReaderTransition(value) {
  if (value?.version !== 1 || typeof value.oldServer !== 'string' || typeof value.server !== 'string') throw new Error('Invalid reader configuration transition')
  const oldServer = Buffer.from(value.oldServer, 'base64'), server = Buffer.from(value.server, 'base64')
  if (configHash(oldServer) !== value.expectedServer || configHash(server) !== value.serverHash) throw new Error('Reader transition bytes do not match their fixed hashes')
  return { oldServer, server }
}

/** Atomically replace the one changed file after checking the complete pair. */
export function applyReaderTransition(directory, transition, { reverse = false, dryRun = false } = {}) {
  const { oldServer, server } = validateReaderTransition(transition)
  for (const file of ['server.yaml', 'daemon.yaml']) if (!lstatSync(join(directory, file)).isFile()) throw new Error('Installed reader configuration must remain ordinary files')
  const currentServer = readFileSync(join(directory, 'server.yaml')), daemon = readFileSync(join(directory, 'daemon.yaml'))
  // Reconstruct the exact authorized delta, including its original fixed pins.
  prepareReaderTransition({ deployment: transition.deployment, oldServer, daemon, server,
    expectedServer: transition.expectedServer, expectedDaemon: transition.expectedDaemon })
  const target = reverse ? oldServer : server, expected = reverse ? server : oldServer
  if (currentServer.equals(target)) return { changed: false, serverHash: configHash(target), dryRun }
  if (!currentServer.equals(expected)) throw new Error('Installed server changed outside the pinned reader transition; no configuration written')
  if (!dryRun) {
    const path = join(directory, 'server.yaml'), staged = join(directory, `.reader-config-${randomUUID()}`)
    try {
      writeFileSync(staged, target, { flag: 'wx', mode: 0o600, flush: true })
      if (!readFileSync(path).equals(expected) || configHash(readFileSync(join(directory, 'daemon.yaml'))) !== transition.expectedDaemon) {
        throw new Error('Installed pair changed before atomic reader configuration replacement')
      }
      renameSync(staged, path)
    } finally { rmSync(staged, { force: true }) }
  }
  return { changed: true, serverHash: configHash(target), dryRun }
}
