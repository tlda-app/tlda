/** Page/version pairs actually present together in the saved recording store. */
export function recordedSvgPages(recording, shapeId, interval = null) {
  const result = new Map()
  let records = new Map()
  const inspect = () => {
    const sentinel = records.get('shape:doc-version--sentinel')
    for (const shape of shapeId ? [records.get(shapeId)] : records.values()) {
      if (shape?.type !== 'svg-page' || !Number.isInteger(shape.props?.pageIndex) || shape.props.pageIndex < 0) continue
      const comparison = shape.props.compareHash7 || shape.props.compareRef
      const version = comparison || sentinel?.props?.commitHash
      if (!/^[a-f0-9]{7,40}$/i.test(version || '')) continue
      const page = { shapeId: shape.id, pageIndex: shape.props.pageIndex, version,
        sourceRevision: comparison ? null : sentinel?.props?.sourceRevision || null }
      result.set(JSON.stringify(page), page)
    }
  }
  const base = snapshot => {
    records = new Map(Object.values(snapshot?.document?.store || {}).map(record => [record.id, record]))
  }
  const apply = event => {
    if (event.kind === 'base') base(event.snapshot)
    else if (event.kind === 'stroke') {
      for (const record of event.put || []) records.set(record.id, record)
      for (const id of event.remove || []) records.delete(id)
    }
  }
  base(recording?.baseSnapshot)
  const events = recording?.events || []
  if (!interval) {
    inspect()
    for (const event of events) {
      apply(event)
      if (event.kind === 'base' || event.kind === 'stroke') inspect()
    }
    return [...result.values()]
  }
  const { startMs, endMs } = interval
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0
    || endMs <= startMs || endMs > recording.duration_ms) throw new RangeError('Invalid published recording interval')
  // Establish the complete state at the start before admitting any identity.
  // A base or earlier change is input to that state, never separately readable.
  let index = 0
  while (index < events.length && events[index].t <= startMs) apply(events[index++])
  inspect()
  while (index < events.length && events[index].t <= endMs) {
    const time = events[index].t
    // Playback applies all events at a timestamp together. Intermediate puts,
    // removals and base snapshots at that timestamp are not visible states.
    do { apply(events[index++]) } while (index < events.length && events[index].t === time)
    inspect()
  }
  return [...result.values()]
}
