// Show the least that still identifies the moment unambiguously: a timestamp
// from today needs no date, one from this year needs no year, and anything
// older needs both. Stamping every line with a date it doesn't need is noise;
// omitting the date on an old moment makes it read as recent — a clock time
// nine days old presents as this morning. The one timestamp formatter; every
// surface that shows a moment uses this rather than its own locale call.
// `seconds` adds the seconds, for a list where two moments share a minute.
// One Intl.DateTimeFormat per shape of output, built on first use. Each
// `toLocaleString(locales, options)` call builds a fresh formatter, which costs
// far more than formatting: in Skip's own browser profiles (Nov 29 - Dec 2)
// this function was the largest main-thread hot spot, 38% of long-task time on
// the Dec 2 builds, called per dot by SpaceTimeDots and per row by the TOC.
// The strings are identical: these are the options those calls resolved to.
const formatters = new Map()
function formatter(kind, seconds) {
  const key = `${kind}${seconds ? ':s' : ''}`
  let f = formatters.get(key)
  if (!f) {
    const time = { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }
    const options = kind === 'day' ? time
      : kind === 'year' ? { month: 'short', day: 'numeric', ...time }
      : { year: 'numeric', month: 'short', day: 'numeric', ...time }
    f = new Intl.DateTimeFormat(undefined, options)
    formatters.set(key, f)
  }
  return f
}

export function timeShort(ts, now = new Date(), { seconds = false } = {}) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate()
  if (sameDay) return formatter('day', seconds).format(d)
  if (d.getFullYear() === now.getFullYear()) return formatter('year', seconds).format(d)
  return formatter('older', seconds).format(d)
}

// For each timestamp in a list, whether another in the same list falls in its
// minute: those are the ones that need their seconds to be told apart.
export function sharesMinute(timestamps) {
  const minute = ts => Math.floor(ts / 60000)
  const counts = new Map()
  for (const ts of timestamps) counts.set(minute(ts), (counts.get(minute(ts)) ?? 0) + 1)
  return timestamps.map(ts => counts.get(minute(ts)) > 1)
}
