#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { createClassroomBackend } from './classroom-app.mjs'

// Deployment-owned absolute storage paths are required. No fleet-derived
// defaults, project discovery, writer startup or legacy source/build workers.
const port = Number(process.env.PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Classroom requires an explicit PORT between 1 and 65535')
const backend = createClassroomBackend({
  database: process.env.TLDA_CLASSROOM_DB,
  filesRoot: process.env.TLDA_CLASSROOM_FILES_DIR,
  roomsRoot: process.env.TLDA_CLASSROOM_ROOMS_DIR,
  clientLogFile: process.env.TLDA_CLASSROOM_CLIENT_LOG,
  publicationManifestPath: process.env.TLDA_CLASSROOM_PUBLICATION_MANIFEST || null,
  readerUrls: JSON.parse(process.env.TLDA_CLASSROOM_READER_URLS || '[]'),
  buildInfoPath: fileURLToPath(new URL('./build-info.json', import.meta.url)),
})
backend.server.listen(port, process.env.HOST || '127.0.0.1', () => {
  console.log(`[classroom] Listening on ${backend.server.address().address}:${port}`)
})
let closing = false
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (closing) return
  closing = true
  await backend.close()
})
