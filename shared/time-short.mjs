// Show the least that still identifies the moment unambiguously: a timestamp
// from today needs no date, one from this year needs no year, and anything
// older needs both. Stamping every line with a date it doesn't need is noise;
// omitting the date on an old moment makes it read as recent — a clock time
// nine days old presents as this morning. The one timestamp formatter; every
// surface that shows a moment uses this rather than its own locale call.
// `seconds` adds the seconds, for a list where two moments share a minute.
export function timeShort(ts, now = new Date(), { seconds = false } = {}) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const time = { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate()
  if (sameDay) return d.toLocaleTimeString([], time)
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleString([], { month: 'short', day: 'numeric', ...time })
  }
  return d.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', ...time })
}

// For each timestamp in a list, whether another in the same list falls in its
// minute: those are the ones that need their seconds to be told apart.
export function sharesMinute(timestamps) {
  const minute = ts => Math.floor(ts / 60000)
  const counts = new Map()
  for (const ts of timestamps) counts.set(minute(ts), (counts.get(minute(ts)) ?? 0) + 1)
  return timestamps.map(ts => counts.get(minute(ts)) > 1)
}
