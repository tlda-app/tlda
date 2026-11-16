import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UTILITY_BUILD_OS_PRIORITY } from './build-priority.mjs'

const worker = fileURLToPath(new URL('./classroom-delivery-worker.mjs', import.meta.url))
const running = new Map()
let pending = Promise.resolve()

export const isHomeworkMaster = root => /^homework\/[^/]+\.qmd$/i.test(root) && !/\.(?:handout|solutions)\.qmd$/i.test(root)
export const classroomDeliveryCache = publicationDir => `${publicationDir}.delivery-cache/handouts`

export function classroomDeliveryPath({ cacheRoot, project, root, sourceRevision }) {
  if (!cacheRoot || !/^[a-z0-9][a-z0-9._:-]*$/i.test(project || '') || !isHomeworkMaster(root || '') || !/^[a-f0-9]{40}$/.test(sourceRevision || '')) throw new Error('Classroom delivery requires a cache, homework root and exact recorded source revision')
  return join(cacheRoot, encodeURIComponent(project), encodeURIComponent(root), sourceRevision)
}

export async function readClassroomDelivery(request) {
  const directory = classroomDeliveryPath(request)
  let receipt
  try { receipt = JSON.parse(await readFile(join(directory, 'checked.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (receipt.project !== request.project || receipt.sourceRevision !== request.sourceRevision || receipt.root !== request.root) {
    throw new Error(`Classroom delivery receipt differs from ${request.project} at ${request.sourceRevision}`)
  }
  return { ...receipt, output: join(directory, 'output') }
}

/** Preview starts this and carries its previous checked page; an explicit post awaits it. */
export function startClassroomDelivery(request, log = console.log) {
  const key = classroomDeliveryPath(request)
  if (running.has(key)) return running.get(key)
  // A cold course must not start a Node process for every homework just to
  // wait at the host lock. Start one child here; the lock also serializes peers.
  const result = pending.then(() => new Promise((resolve, reject) => {
    // The utility clamp is the same scheduling class used by ordinary utility
    // builds. Apply it before Node or any Quarto/R descendant starts work.
    const command = process.platform === 'darwin' ? '/usr/sbin/taskpolicy' : 'nice'
    const args = process.platform === 'darwin' ? ['-c', 'utility'] : ['-n', String(UTILITY_BUILD_OS_PRIORITY)]
    const child = spawn(command, [...args, process.execPath, worker], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let tail = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { tail = (tail + bytes.toString()).slice(-16384) })
    child.on('error', reject)
    child.on('close', async (code, signal) => {
      if (code !== 0) { reject(new Error(`Classroom ${request.project} at ${request.sourceRevision}: child exited ${code ?? signal}; ${tail}`)); return }
      try {
        const checked = await readClassroomDelivery(request)
        if (!checked) throw new Error(`Classroom ${request.project}: child exited without checked output; ${tail}`)
        log(`[classroom-delivery] ${request.project}: ${JSON.stringify(checked.timings)}`)
        resolve(checked)
      } catch (error) { reject(error) }
    })
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify(request))
  })).finally(() => running.delete(key))
  // The caller receives each failure; it must not poison later items' work.
  pending = result.catch(() => {})
  running.set(key, result)
  return result
}
