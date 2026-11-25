import { createHash } from 'node:crypto'

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0
export const actionTitles = {
  guidance: 'Agent wants to apply guidance',
  course: 'Agent wants to publish a course item',
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])])
    )
  }
  return value
}

// A producer sends only a review. The store supplies the digest and every
// lifecycle field. Scope keys come from the destination that writer guards.
export function reviewDigest(manifest) {
  if (
    manifest?.version !== 1 ||
    !Object.hasOwn(actionTitles, manifest.kind) ||
    !manifest.source ||
    !manifest.destination ||
    !manifest.prior ||
    !Array.isArray(manifest.changes)
  ) {
    throw new Error('Incomplete reviewed operation')
  }
  const { source, destination, prior } = manifest
  if (manifest.kind === 'guidance') {
    if (
      !nonempty(destination.machine) ||
      !Array.isArray(destination.targets) ||
      !destination.targets.length ||
      !nonempty(source.digest) ||
      !nonempty(prior.digest)
    )
      throw new Error('Incomplete guidance review')
  } else if (
    ![
      source.project,
      source.environment,
      destination.checkout,
      destination.remote,
      destination.url,
      destination.ref,
      prior.head,
      prior.remoteHead,
      prior.branch,
      manifest.tree,
    ].every(nonempty) ||
    (source.revision !== null && !nonempty(source.revision)) ||
    !Array.isArray(manifest.pendingCommits)
  )
    throw new Error('Incomplete course review')
  return createHash('sha256')
    .update(JSON.stringify(canonical(manifest)))
    .digest('hex')
}

export function destinationKey({ kind, destination }) {
  return JSON.stringify(kind === 'guidance' ? [kind, destination.machine] : [kind, destination.url, destination.ref])
}

export function checkResult(manifest, result) {
  const kind = manifest.kind
  const states = kind === 'guidance' ? ['applied', 'unknown', 'partial'] : ['pushed', 'unknown', 'partial']
  if (!states.includes(result?.state) || !nonempty(result.stage) || !Array.isArray(result.effects)) {
    throw new Error('Invalid writer result')
  }
  if (result.state === 'applied') {
    if (
      !result.effects.length ||
      !Array.isArray(manifest.finalInventory) ||
      result.checked !== manifest.finalInventory.length ||
      result.inventoryDigest !== manifest.finalInventoryDigest
    ) {
      throw new Error('Guidance readback differs from the reviewed inventory')
    }
  }
  if (result.state === 'pushed') {
    if (
      !/^[a-f0-9]{40}$/.test(result.observedHead) ||
      result.observedTree !== manifest.tree ||
      result.observedRef !== manifest.destination.ref ||
      (manifest.commit.existing
        ? result.observedHead !== manifest.commit.existing
        : result.parent !== manifest.commit.parent)
    ) {
      throw new Error('Remote readback differs from the reviewed publication')
    }
  }
  return {
    state: result.state,
    stage: result.stage,
    effects: result.effects,
    ...(result.state === 'applied' ? { inventoryDigest: result.inventoryDigest, checked: result.checked } : {}),
    ...(result.state === 'pushed'
      ? { observedHead: result.observedHead, observedTree: result.observedTree, observedRef: result.observedRef }
      : {}),
  }
}

// Readback can establish what is present now. It cannot reconstruct the
// history of a network request whose acknowledgement was lost.
export function checkReconciliation(review, observation) {
  const { manifest } = review
  if (manifest.kind === 'course') {
    const { localHead, localTree, remoteHead, remoteTree, clean, matchesCommit } = observation || {}
    if (
      ![localHead, localTree, remoteHead, remoteTree].every((s) => /^[a-f0-9]{40}$/.test(s)) ||
      typeof clean !== 'boolean' ||
      typeof matchesCommit !== 'boolean'
    )
      throw new Error('Incomplete course readback')
    const pushed =
      remoteHead === review.pushHead?.head &&
      matchesCommit &&
      remoteTree === manifest.tree &&
      remoteHead === localHead &&
      localTree === manifest.tree &&
      clean
    return {
      state: pushed ? 'pushed' : 'reconciled',
      observation: { localHead, localTree, remoteHead, remoteTree, clean, matchesCommit },
    }
  }
  const { inventoryDigest, checked, differences } = observation || {}
  if (
    !manifest.finalInventory ||
    !/^[a-f0-9]{64}$/.test(inventoryDigest) ||
    checked !== manifest.finalInventory.length ||
    !Array.isArray(differences)
  ) {
    throw new Error('Incomplete guidance readback')
  }
  return {
    state: inventoryDigest === manifest.finalInventoryDigest ? 'applied' : 'reconciled',
    observation: { inventoryDigest, checked, differences },
  }
}
