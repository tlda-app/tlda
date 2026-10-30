import { createHash } from 'node:crypto'

// Object-key order is transport detail, not a task-state change.
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]))
  }
  return value
}

export function taskStateDigest(task) {
  return createHash('sha256').update(JSON.stringify(ordered(task))).digest('hex')
}
