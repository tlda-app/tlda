import { readFileSync, promises as fs } from 'node:fs'
import { join } from 'node:path'

export const READER_COMPANION_FILE = 'reader-companion.json'

// This is retained beside the primary artifact, not project configuration.
// A failed newer build therefore cannot relabel an older reader as current.
export function readReaderCompanion(outputDir) {
  let text
  try { text = readFileSync(join(outputDir, READER_COMPANION_FILE), 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  return parseReaderCompanion(text)
}

function parseReaderCompanion(text) {
  const value = JSON.parse(text)
  if (value?.kind !== 'reader' || !value.root || !value.sourceRevision || !value.buildId
      || typeof value.file !== 'string' || !value.file.startsWith(`_assets/${value.buildId}/reader/`)
      || value.file.split('/').includes('..') || value.file.includes('\\')) {
    throw new Error('Invalid reader companion provenance')
  }
  return value
}

export async function companionViewFormat(outputDir, file, primaryFormat) {
  if (primaryFormat !== 'slides' || !file.startsWith('_assets/')) return primaryFormat
  let text
  try { text = await fs.readFile(join(outputDir, READER_COMPANION_FILE), 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return primaryFormat
    throw error
  }
  return parseReaderCompanion(text).file === file ? 'html' : primaryFormat
}
