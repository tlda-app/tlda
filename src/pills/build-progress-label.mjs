import { sharesMinute } from '../../shared/time-short.mjs'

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
 * What this project's running builds are building, named by their saves'
 * times, and the newer save waiting behind them as a second line. Two saves of
 * one project can build at once, one per execution slot: both are named. Null
 * when the server does not say which save is running or when it was accepted,
 * so the pill keeps the compiler's own line. Saves named here that share a
 * minute are named with their seconds.
 * @param {{ running?: { sourceRevision?: string | null, acceptedAt?: string | null } | null,
 *   runningBuilds?: Array<{ sourceRevision?: string | null, acceptedAt?: string | null }> | null,
 *   savedRevision?: string | null, savedAt?: string | null, queued?: boolean,
 *   formatTime: (ts: number, options?: { seconds?: boolean }) => string }} input
 */
export function buildingSaveLabel({ running, runningBuilds = null, savedRevision = null, savedAt = null, queued = false, formatTime }) {
  const builds = (Array.isArray(runningBuilds) && runningBuilds.length ? runningBuilds : running ? [running] : [])
    .map(build => ({ revision: build?.sourceRevision ?? null, at: build?.acceptedAt ? Date.parse(build.acceptedAt) : NaN }))
  if (!builds.length || builds.some(build => !Number.isFinite(build.at))) return null
  const latestAt = savedAt ? Date.parse(savedAt) : NaN
  const queuedAt = queued && savedRevision && !builds.some(build => build.revision === savedRevision) && Number.isFinite(latestAt)
    ? latestAt : null
  const named = builds.map(build => build.at).concat(queuedAt == null ? [] : [queuedAt])
  const times = sharesMinute(named).map((seconds, i) => formatTime(named[i], { seconds }))
  const lines = [builds.length === 1
    ? `building the ${times[0]} save`
    : `building the ${joinTimes(times.slice(0, builds.length))} saves`]
  if (queuedAt != null) lines.push(`${times[builds.length]} save queued`)
  return lines.join('\n')
}

// "2:12 and 2:13 AM": times that end in the same AM/PM word say it once.
function joinTimes(times) {
  const tail = /\s[^\d\s:]+$/.exec(times[0])?.[0]
  const parts = tail && times.every(time => time.endsWith(tail))
    ? times.map((time, i) => (i === times.length - 1 ? time : time.slice(0, -tail.length)))
    : times
  return parts.length === 2 ? `${parts[0]} and ${parts[1]}` : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}
