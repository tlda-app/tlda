// What Claude Code's usage-limit refusal says, read from its own words:
// "You've hit your 5-hour limit · resets 5:10am (America/New_York)".
// The reset clock is in the zone it names, on the first such time after the
// refusal was observed. A reset given in any other form is kept as written;
// none is invented.

export type UsageLimitReset =
  | { kind: 'time'; atMs: number }
  | { kind: 'stated'; text: string }
  | null

const LIMIT_RE = /hit your (session|usage|weekly|\d+-hour) limit/i
const RESET_RE = /·\s*resets\s+(.+?)\s*$/i
const CLOCK_RE = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^()\s]+)\)$/i

/** "5-hour", "weekly" or "session"; null for the generic "usage" limit. */
export function usageLimitPeriod(text: string | null | undefined): string | null {
  const period = LIMIT_RE.exec(String(text || ''))?.[1]?.toLowerCase()
  return period && period !== 'usage' ? period : null
}

export function usageLimitReset(text: string | null | undefined, observedAt: string): UsageLimitReset {
  const stated = RESET_RE.exec(String(text || '').trim())?.[1]
  if (!stated) return null
  const clock = CLOCK_RE.exec(stated)
  const observedMs = Date.parse(observedAt)
  if (!clock || !Number.isFinite(observedMs)) return { kind: 'stated', text: stated }
  const hour = Number(clock[1]) % 12 + (clock[3].toLowerCase() === 'pm' ? 12 : 0)
  const minute = Number(clock[2] || 0)
  if (hour > 23 || minute > 59) return { kind: 'stated', text: stated }
  let day: { year: number; month: number; day: number }
  try { day = zonedDate(observedMs, clock[4]) } catch { return { kind: 'stated', text: stated } }
  for (let ahead = 0; ahead < 2; ahead++) {
    const atMs = zonedTimeToUtc(day.year, day.month, day.day + ahead, hour, minute, clock[4])
    if (atMs > observedMs) return { kind: 'time', atMs }
  }
  return { kind: 'stated', text: stated }
}

function zonedParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(ms)
  const part = (type: string) => Number(parts.find(p => p.type === type)?.value)
  return { year: part('year'), month: part('month'), day: part('day'), hour: part('hour'), minute: part('minute') }
}

function zonedDate(ms: number, timeZone: string) {
  const { year, month, day } = zonedParts(ms, timeZone)
  return { year, month, day }
}

// The zone's offset at an instant, in ms (local minus UTC).
function offsetAt(ms: number, timeZone: string) {
  const p = zonedParts(ms, timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60_000) * 60_000
}

// The instant a wall-clock time in a zone names. Two passes settle a guess
// that crossed a daylight-saving change.
function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  const first = wall - offsetAt(wall, timeZone)
  return wall - offsetAt(first, timeZone)
}
