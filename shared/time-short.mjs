// Show the least that still identifies the moment unambiguously: a timestamp
// from today needs no date, one from this year needs no year, and anything
// older needs both. Stamping every line with a date it doesn't need is noise;
// omitting the date on an old moment makes it read as recent — a clock time
// nine days old presents as this morning. The one timestamp formatter; every
// surface that shows a moment uses this rather than its own locale call.
export function timeShort(ts, now = new Date()) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const time = { hour: 'numeric', minute: '2-digit' }
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate()
  if (sameDay) return d.toLocaleTimeString([], time)
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleString([], { month: 'short', day: 'numeric', ...time })
  }
  return d.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', ...time })
}
