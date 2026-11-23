/** @param {{ visible: boolean, phase: string | null, detail: string | null, activityLabel: string, building?: string | null }} input */
export function buildProgressLabel({ visible, phase, detail, activityLabel, building = null }) {
  if (visible && phase) {
    if (phase === 'compiling' && building) return building
    return `${phase}${detail ? ` ${detail}` : ''}`
  }
  // A build of this project is running whether or not its compiler has said
  // anything to this document: a LaTeX build reports none here.
  if (building) return building
  return activityLabel || ''
}

/**
 * What a running build is building, named by its save's time, and the newer
 * save waiting behind it as a second line. Null when the server does not say
 * which save is running or when it was accepted, so the pill keeps the
 * compiler's own line.
 * @param {{ running?: { sourceRevision?: string | null, acceptedAt?: string | null } | null,
 *   savedRevision?: string | null, savedAt?: string | null, queued?: boolean,
 *   formatTime: (ts: number) => string }} input
 */
export function buildingSaveLabel({ running, savedRevision = null, savedAt = null, queued = false, formatTime }) {
  const runningAt = running?.acceptedAt ? Date.parse(running.acceptedAt) : NaN
  if (!Number.isFinite(runningAt)) return null
  const lines = [`building the ${formatTime(runningAt)} save`]
  const latestAt = savedAt ? Date.parse(savedAt) : NaN
  if (queued && savedRevision && running?.sourceRevision !== savedRevision && Number.isFinite(latestAt)) {
    lines.push(`${formatTime(latestAt)} save queued`)
  }
  return lines.join('\n')
}
