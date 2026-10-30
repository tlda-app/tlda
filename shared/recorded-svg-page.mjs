/** Page/version pairs actually present together in the saved recording store. */
export function recordedSvgPages(recording, shapeId) {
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
    inspect()
  }
  base(recording?.baseSnapshot)
  for (const event of recording?.events || []) {
    if (event.kind === 'base') base(event.snapshot)
    else if (event.kind === 'stroke') {
      for (const record of event.put || []) records.set(record.id, record)
      for (const id of event.remove || []) records.delete(id)
      inspect()
    }
  }
  return [...result.values()]
}
