import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

for (const remote of [
  text => text.replace('Opening.', 'Opening.\n\nAccepted remote paragraph.'),
  text => text.replace('Opening.', 'Accepted opening.').replace('Closing.', 'Accepted closing.'),
]) test('a whole-file advance preserves offline deletion and insertion positions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-room-offline-'))
  const path = 'chapter.qmd'
  const baseline = '---\ntitle: Chapter\n---\n\nOpening.\n\nRemove this line.\n\nKeep μ and 🐈 here.\n\nClosing.\n'
  const accepted = remote(baseline)
  const expected = accepted.replace('Remove this line.\n', '') + '\nOffline local paragraph.\n'
  const manager = {
    bindSource() {}, sync: async () => {},
    standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async (_project, operation) => {
      writeFileSync(join(root, 'paper', '.source-room', 'working', path), operation.files[0].content)
      await operation.onMaterialized({ path, present: true, revision: 'a'.repeat(40), acceptedRevision: 'a'.repeat(40) })
      return { ok: true, revision: 'a'.repeat(40) }
    },
  }
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: path }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({ head: async () => null }) }),
    readClientSourceManifest: async () => [path],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 60000,
  })
  const client = new Y.Doc()
  try {
    const room = await daemon.getRoom('paper', path)
    room.ytext.insert(0, baseline)
    Y.applyUpdate(client, Y.encodeStateAsUpdate(room.ydoc))
    const local = client.getText('source')
    local.delete(baseline.indexOf('Remove this line.'), 'Remove this line.\n'.length)
    local.insert(local.length, '\nOffline local paragraph.\n')

    const result = await daemon.submitFiles('paper', { files: [{ path, content: accepted }], expectedRevision: null })
    assert.equal(result.status, 202)
    assert.equal(room.ytext.toString(), accepted)
    const serverVector = Y.encodeStateVector(room.ydoc)
    Y.applyUpdate(client, Y.encodeStateAsUpdate(room.ydoc))
    assert.equal(local.toString(), expected, 'reconnection must preserve exact text order and the offline deletion')
    Y.applyUpdate(room.ydoc, Y.encodeStateAsUpdate(client, serverVector))
    assert.equal(room.ytext.toString(), expected, 'the room must receive both offline changes without losing accepted remote text')
  } finally {
    daemon.closeAll()
    client.destroy()
    rmSync(root, { recursive: true, force: true })
  }
})
