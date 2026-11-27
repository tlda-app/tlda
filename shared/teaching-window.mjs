// Teaching windows: the times when source, build and configuration operations
// are refused unless overridden. They are the `teachingWindows` setting in
// server.yaml:
//
//   teachingWindows:
//     timeZone: America/New_York
//     windows:
//       - { days: [Tue, Thu], start: "10:00", end: "11:15" }
//
// No setting, or no windows, means nothing is ever refused. An operation is
// refused only while the current time is inside a window, from `start` up to
// but not including `end`, in `timeZone`. A window crossing midnight is
// written as two windows.

export const TEACHING_WINDOW_DAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

function minutes(value) {
  const match = TIME.exec(value)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value) }

/** Throws a message naming the bad field; returns the setting unchanged. */
export function validateTeachingWindows(value, label = 'server config') {
  if (!isRecord(value)) throw new Error(`${label}: "teachingWindows" must be an object with timeZone and windows`)
  const extra = Object.keys(value).filter(key => !['timeZone', 'windows'].includes(key))
  if (extra.length) throw new Error(`${label}: teachingWindows supports only timeZone and windows; unknown key(s): ${extra.join(', ')}`)
  if (!Array.isArray(value.windows)) throw new Error(`${label}: teachingWindows.windows must be a list (empty for none)`)
  if (value.windows.length || value.timeZone !== undefined) {
    if (typeof value.timeZone !== 'string' || !value.timeZone.trim()) {
      throw new Error(`${label}: teachingWindows.timeZone must be an IANA zone name, e.g. America/New_York`)
    }
    try { new Intl.DateTimeFormat('en-US', { timeZone: value.timeZone }) } catch {
      throw new Error(`${label}: teachingWindows.timeZone is not a zone this system knows: ${value.timeZone}`)
    }
  }
  value.windows.forEach((window, index) => {
    const at = `${label}: teachingWindows.windows[${index}]`
    if (!isRecord(window)) throw new Error(`${at} must be { days, start, end }`)
    const unknown = Object.keys(window).filter(key => !['days', 'start', 'end'].includes(key))
    if (unknown.length) throw new Error(`${at} supports only days, start and end; unknown key(s): ${unknown.join(', ')}`)
    if (!Array.isArray(window.days) || !window.days.length || window.days.some(day => !TEACHING_WINDOW_DAYS.includes(day))) {
      throw new Error(`${at}.days must list days from ${TEACHING_WINDOW_DAYS.join(', ')}`)
    }
    const start = minutes(window.start), end = minutes(window.end)
    if (start === null || end === null) throw new Error(`${at}: start and end must be 24-hour "HH:MM" times`)
    if (end <= start) throw new Error(`${at}: end ${window.end} must be after start ${window.start}; write a window that crosses midnight as two windows`)
  })
  return value
}

/** The window `now` falls inside, as `{ days, start, end, timeZone }`, or null. */
export function activeTeachingWindow(setting, now = new Date()) {
  if (!setting?.windows?.length) return null
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: setting.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]))
  const at = Number(parts.hour) * 60 + Number(parts.minute)
  const window = setting.windows.find(window => window.days.includes(parts.weekday)
    && minutes(window.start) <= at && at < minutes(window.end))
  return window ? { ...window, timeZone: setting.timeZone } : null
}
