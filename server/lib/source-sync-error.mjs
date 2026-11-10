// The source-sync failure the daemon reported for this project, as the
// doc-version sentinel carries it, or null. The room loading is not the whole of
// sync health: a project whose saves are refused has a room that loads fine.
export function sourceSyncError(snapshot) {
  const sentinel = snapshot?.documents?.find(d => d.state?.id === 'shape:doc-version--sentinel')
  const json = sentinel?.state?.props?.syncErrorJson
  if (!json) return null
  try {
    const errors = JSON.parse(json)
    return (Array.isArray(errors) ? errors : [errors]).map(e => e?.message || String(e)).filter(Boolean).join('; ') || null
  } catch {
    return json
  }
}
