// tmux's own ids ($session, @window, %pane) already name exactly one thing.
const TMUX_ID = /^[$@%]\d+$/

export function exactTmuxTarget(session) {
  const value = String(session || '')
  return value.startsWith('=') || TMUX_ID.test(value) ? value : `=${value}`
}

export function exactTmuxWindowTarget(session) {
  const value = String(session || '')
  if (TMUX_ID.test(value)) return value
  if (value.startsWith('=')) return value.includes(':') ? value : `${value}:`
  return `=${value}:`
}

export function exactTmuxTargets(args) {
  const sessionCommands = new Set(['attach', 'attach-session', 'has-session', 'kill-session'])
  const target = sessionCommands.has(args[0]) ? exactTmuxTarget : exactTmuxWindowTarget
  return args.map((arg, index) => args[index - 1] === '-t' ? target(arg) : arg)
}
