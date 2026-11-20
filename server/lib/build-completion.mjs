/** One committed publication, independent of its addressed build cards. */
export function completedBuildEvent({ name, hash, sourceRevision, acceptSeq, revisionActor, pages }) {
  if (!name || !/^[a-f0-9]{40}$/i.test(hash || '') || !/^[a-f0-9]{40}$/i.test(sourceRevision || '')) {
    throw new Error('Completion requires the project and full build/source revisions')
  }
  const decks = (Array.isArray(pages) ? pages : []).filter(page =>
    Array.isArray(page.slides) && page.slides.length && /\.qmd$/i.test(page.source?.file || ''))
    .map(page => ({
      root: page.source.file,
      file: page.file,
      artifact: page.build || null,
    }))
  return {
    name, hash, sourceRevision, acceptSeq: acceptSeq ?? null, decks,
    actor: revisionActor?.actor || null,
    actorDaemon: revisionActor?.actorDaemon || null,
    actorUnknown: revisionActor?.actor ? null : revisionActor?.actorUnknown || 'revision-attribution-unavailable',
  }
}

export async function publishBuildCompletion(event, { store, push, noteUnattributed, tellAppLane }) {
  const { type, timestamp, ...metadata } = event
  const actor = metadata.actor ? await store.findAgent?.(metadata.actor) : null
  if (actor?.id) metadata.actor = actor.id
  metadata.actorIsAgent = Boolean(actor && !actor.human && actor.id !== 'fleet:tlda')
  const record = await store.insertEventRecord({
    type: 'build_completed', from: 'fleet:tlda', to: [],
    text: `Build ${metadata.hash} completed — ${metadata.name}`,
    metadata,
  }, { notify: false })
  await push(record)
  if (metadata.decks.length && !metadata.actor && noteUnattributed(metadata.name)) {
    await tellAppLane(
      `Build ${metadata.hash} of ${metadata.name} published source ${metadata.sourceRevision} with no revision writer (${metadata.actorUnknown}). The completion event is recorded as ${record.id}; Grammar has no verified recipient. Observed at ${record.timestamp}. Further unattributed saves of this project are suppressed for six hours.`,
      { type: 'build_unattributed', ...metadata, completionEventId: record.id },
    )
  }
  return record
}
