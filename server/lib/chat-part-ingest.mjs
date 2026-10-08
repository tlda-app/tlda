// Chat-shared markdown, ingested as a project part.
//
// POST /api/projects/:name/parts used to resolve every click through the
// project branch: adopt the path, submit, wait up to 120s for publication.
// Three ways that never opens:
//
// - the file is in the checkout but no document root reaches it (scratch
//   notes): the settle drops it from every pushed revision, so the wait
//   always times out;
// - the project is red, or its build outlasts the wait: the source tree
//   only advances at publication, so the file never becomes live;
// - the project has no bound checkout, or no daemon answers: the daemon RPC
//   throws before the uploaded bytes are ever tried.
//
// The bytes are already on this server — chat uploads them at send time —
// and /docs renders parts lazily with no build. So when bytes are in hand,
// the click writes a part and opens it: instant, on any project state. The
// branch chain stays as the fallback for clicks that carry no bytes.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'

import { markdownColumnFileForSource } from './document-columns.mjs'
import { upsertProjectPartsManifest } from './project-parts-scanner.mjs'
import { projectPartsRoot } from './project-store.mjs'
import { createProjectPartRecord } from '../../shared/project-parts.mjs'

// Same validation the branch chain applies to an upload, minus the branch:
// served only from inside the upload dir, markdown only, never dotfiles.
export async function resolveClickedPartBytes(body, { uploadDir } = {}) {
  if (typeof body?.markdown === 'string' && body.markdown.length > 0) {
    return { bytes: body.markdown, nameHint: body.title || body.sourcePath || null }
  }
  const parsed = parseApiFileUrl(body?.sourceUrl)
  if (!parsed || !uploadDir) return null
  const upload = resolve(parsed)
  if (!upload.startsWith(`${resolve(uploadDir)}${sep}`)) return null
  const name = basename(upload)
  if (name.startsWith('.') || !/\.(md|markdown)$/i.test(name)) return null
  try {
    return { bytes: await readFile(upload), nameHint: name }
  } catch {
    return null
  }
}

function parseApiFileUrl(raw) {
  if (!raw) return null
  let parsed
  try {
    parsed = new URL(String(raw), 'https://tlda.invalid')
  } catch {
    return null
  }
  if (parsed.pathname !== '/api/file') return null
  return parsed.searchParams.get('path')
}

// One part per shared file: re-clicking refreshes the bytes instead of
// growing the manifest. The key prefers the sender path (stable across
// re-sends of an edited file) and falls back to the upload name or title.
function chatPartIdentity({ sourcePath, nameHint, title }) {
  const key = String(sourcePath || nameHint || title || 'shared')
  const hash = createHash('sha1').update(key).digest('hex')
  const stem = sanitizeStem(basename(key).replace(/\.(md|markdown)$/i, '')) || 'shared'
  return {
    id: `chat-${hash.slice(0, 12)}`,
    filename: `chat/${stem}-${hash.slice(0, 8)}.md`,
  }
}

function sanitizeStem(raw) {
  return String(raw || '')
    .replace(/^\d+-/, '')
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
}

export async function writeChatPart(name, { bytes, title, sourcePath, nameHint, provenance } = {}) {
  const { id, filename } = chatPartIdentity({ sourcePath, nameHint, title })
  const root = projectPartsRoot(name)
  await mkdir(join(root, 'chat'), { recursive: true })
  await writeFile(join(root, filename), bytes)
  const metadata = { sharedAt: new Date().toISOString() }
  if (typeof sourcePath === 'string' && sourcePath) metadata.sourcePath = sourcePath
  if (provenance !== undefined) metadata.provenance = provenance
  upsertProjectPartsManifest(
    root,
    createProjectPartRecord({ id, kind: 'chat', path: filename, title, metadata }),
  )
  return { outputFile: markdownColumnFileForSource(filename), partId: id, partPath: filename }
}
