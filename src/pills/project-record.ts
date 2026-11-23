import { useEffect, useState } from 'react'
import { fetchDocConfig, type DocConfig } from '../pageSource'
import { onBuildProgressSignal, onBuildQueueSignal } from '../useYjsSync'

/**
 * The project record the version wheel and the build pill both read, re-read
 * every five seconds and whenever a build reports progress or a result. One
 * reader per project however many components read it, so the pill knows a
 * build is running without waiting for a compiler line: a LaTeX build sends
 * none to the document's room.
 */
const POLL_MS = 5000

type Reader = { value: DocConfig | null; listeners: Set<(value: DocConfig) => void>; stop: () => void }
const readers = new Map<string, Reader>()

function subscribe(projectName: string, listener: (value: DocConfig) => void) {
  let reader = readers.get(projectName)
  if (!reader) {
    let stopped = false
    const created: Reader = { value: null, listeners: new Set(), stop: () => {} }
    const read = () => {
      fetchDocConfig(projectName)
        .then(config => {
          if (stopped || !config) return
          created.value = config
          for (const each of created.listeners) each(config)
        })
        // A failed read leaves the last reading rather than blanking it: no
        // reading is not "current".
        .catch(() => {})
    }
    const offProgress = onBuildProgressSignal(read)
    const offQueue = onBuildQueueSignal(read)
    const timer = setInterval(read, POLL_MS)
    created.stop = () => { stopped = true; offProgress(); offQueue(); clearInterval(timer) }
    readers.set(projectName, created)
    reader = created
    read()
  } else if (reader.value) {
    listener(reader.value)
  }
  reader.listeners.add(listener)
  const held = reader
  return () => {
    held.listeners.delete(listener)
    if (held.listeners.size === 0) {
      held.stop()
      if (readers.get(projectName) === held) readers.delete(projectName)
    }
  }
}

export function useProjectRecord(projectName: string): DocConfig | null {
  const [record, setRecord] = useState<DocConfig | null>(() => readers.get(projectName)?.value ?? null)
  useEffect(() => {
    setRecord(readers.get(projectName)?.value ?? null)
    return subscribe(projectName, setRecord)
  }, [projectName])
  return record
}
