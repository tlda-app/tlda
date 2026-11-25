import { createHash } from 'node:crypto'

const nonempty = value => typeof value === 'string' && value.trim().length > 0
export const actionTitles = {
  guidance: 'Agent wants to apply guidance',
  course: 'Agent wants to publish a course item',
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

// A producer sends only a review. The store supplies the digest and every
// lifecycle field. Scope keys come from the destination that writer guards.
export function reviewDigest(manifest) {
  if (manifest?.version !== 1 || !Object.hasOwn(actionTitles, manifest.kind)
      || !manifest.source || !manifest.destination || !manifest.prior || !Array.isArray(manifest.changes)) {
    throw new Error('Incomplete reviewed operation')
  }
  const { source, destination, prior } = manifest
  if (manifest.kind === 'guidance') {
    if (!nonempty(destination.machine) || !Array.isArray(destination.targets) || !destination.targets.length
        || !nonempty(source.digest) || !nonempty(prior.digest)) throw new Error('Incomplete guidance review')
  } else if (![source.project, source.environment, source.revision, destination.checkout, destination.remote,
    destination.url, destination.ref, prior.head, prior.remoteHead, prior.branch, manifest.tree].every(nonempty)
    || !Array.isArray(manifest.pendingCommits)) throw new Error('Incomplete course review')
  return createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex')
}

export function destinationKey({ kind, destination }) {
  return JSON.stringify(kind === 'guidance' ? [kind, destination.machine] : [kind, destination.url, destination.ref])
}

export function checkResult(kind, result) {
  const states = kind === 'guidance' ? ['applied', 'unknown', 'partial'] : ['pushed', 'unknown', 'partial']
  if (!states.includes(result?.state) || !nonempty(result.stage) || !Array.isArray(result.effects)) {
    throw new Error('Invalid writer result')
  }
  if (result.state === 'applied' && !result.effects.length) throw new Error('Missing verified guidance targets')
  if (result.state === 'pushed' && !/^[a-f0-9]{40,64}$/.test(result.observedHead || '')) throw new Error('Missing observed remote head')
  return { state: result.state, stage: result.stage, effects: result.effects,
    ...(result.state === 'pushed' ? { observedHead: result.observedHead } : {}) }
}
