import { readFile } from 'node:fs/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { parse } from 'parse5'

function containsExercise(node) {
  const pending = [node]
  while (pending.length) {
    const current = pending.pop()
    const classes = current.attrs?.find(attribute => attribute.name === 'class')?.value.split(/\s+/) || []
    if (classes.includes('callout-exercise')) return true
    for (const child of current.childNodes || []) pending.push(child)
    if (current.content) pending.push(current.content)
  }
  return false
}

try {
  let hasExercise = false
  for (const file of workerData) {
    if (containsExercise(parse(await readFile(file, 'utf8')))) { hasExercise = true; break }
  }
  parentPort.postMessage({ hasExercise })
} catch (error) {
  parentPort.postMessage({ error })
} finally {
  parentPort.close()
}
