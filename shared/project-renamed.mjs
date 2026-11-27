// A project renamed on the server refuses its old name's writes with one
// token, `RenamedTo <new name>`, the way a lineage refusal carries
// `WrongHead <sha>`. On the Git transport it travels as an ERR packet, which
// git prints as "fatal: remote error: <message>"; on the JSON API it is the
// `renamedTo` field beside the same message.
const TOKEN = /\bRenamedTo\s+([a-z0-9][a-z0-9-]*)/

export function renamedToMessage(from, to) {
  return `RenamedTo ${to}: project ${from} was renamed to ${to}`
}

// The new name a refusal's text carries, or null.
export function renamedToIn(text) {
  return TOKEN.exec(String(text || ''))?.[1] || null
}
