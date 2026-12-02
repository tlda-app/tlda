export type MintInput = {
  project: string
  name: string | undefined
  model: string | undefined
  options: Record<string, string>
  effort: string | undefined
}

/** Python-call-like mint grammar: three positional tokens, then key:value tokens. */
export function parseMintInput(raw: string): MintInput {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  const positional = tokens.filter(token => !token.includes(':'))
  const keywords = new Map(tokens
    .filter(token => token.includes(':'))
    .map(token => {
      const colon = token.indexOf(':')
      return [token.slice(0, colon), token.slice(colon + 1)]
    }))
  const project = positional[0] || ''
  const name = positional[1] || undefined
  const model = positional[2] || undefined
  const options = Object.fromEntries(keywords)
  return { project, name, model, options, effort: keywords.get('effort') || undefined }
}

export function activeMintToken(input: string): { pos: number; prefix: string } {
  const trailingSpace = /\s$/.test(input)
  const tokens = input.trim().split(/\s+/).filter(Boolean)
  const current = trailingSpace ? '' : tokens[tokens.length - 1] || ''
  if (current.includes(':')) return { pos: 4, prefix: current }
  const positionalBefore = (trailingSpace ? tokens : tokens.slice(0, -1))
    .filter(token => !token.includes(':')).length
  // Past the three positionals every word is an option: a bare one is an
  // option name being typed (`eff` completes to `effort:`).
  if (positionalBefore >= 3) return { pos: 4, prefix: current }
  return { pos: positionalBefore + 1, prefix: current }
}

export function applyMintCandidate(input: string, candidate: string): string {
  const { pos, prefix } = activeMintToken(input)
  const tokens = input.trim().split(/\s+/).filter(Boolean)
  if (pos === 4) {
    const key = prefix.includes(':') ? prefix.slice(0, prefix.indexOf(':')) : (candidate.includes(':') ? candidate.slice(0, candidate.indexOf(':')) : '')
    const next = candidate.includes(':') ? candidate : `${key}:${candidate}`
    // The word being typed is what the candidate replaces.
    if (prefix && !/\s$/.test(input)) tokens.pop()
    const existingIndex = key ? tokens.findIndex(token => token.startsWith(`${key}:`)) : -1
    if (existingIndex >= 0) tokens[existingIndex] = next
    else tokens.push(next)
    return tokens.join(' ')
  }
  const positionalIndices = tokens
    .map((token, index) => ({ token, index }))
    .filter(({ token }) => !token.includes(':'))
  const target = positionalIndices[pos - 1]
  if (target) tokens[target.index] = candidate
  else tokens.push(candidate)
  return tokens.join(' ')
}

// ---- Mint options: machine, the model's own options (effort, ...), seat ----
//
// Skip (chat#11015440): machine, effort and seat are each a labelled
// `key: value` choice in one row, effort no longer a bare value. All three are
// `key:value` tokens in the mint text; machine and seat route the launch and
// never reach the daemon as model options.

export type MintOptionSpec = { default: string; values: Record<string, { options?: Record<string, MintOptionSpec> }> }
export type MintOptionSpecs = Record<string, MintOptionSpec>

/** The keys that route a mint rather than configure the model. */
export const MINT_ROUTING_OPTIONS = ['machine', 'seat'] as const

/** Every option a mint offers, in row order: machine, the model's options, seat. */
export function mintOptionSpecs({ modelOptions = {}, machines = [], defaultMachine = '', accounts = [], defaultAccount = '' }: {
  modelOptions?: MintOptionSpecs
  machines?: string[]
  defaultMachine?: string | null
  accounts?: string[]
  defaultAccount?: string | null
}): MintOptionSpecs {
  const out: MintOptionSpecs = {}
  if (machines.length > 1) out.machine = { default: defaultMachine || '', values: Object.fromEntries(machines.map(m => [m, {}])) }
  for (const [key, spec] of Object.entries(modelOptions)) if (!(MINT_ROUTING_OPTIONS as readonly string[]).includes(key)) out[key] = spec
  if (accounts.length) out.seat = { default: defaultAccount || '', values: Object.fromEntries(accounts.map(a => [a, {}])) }
  return out
}

/** A mint's typed options split into its routing (machine, seat) and the model's own. */
export function splitMintOptions(options: Record<string, string>): { machine: string | undefined; seat: string | undefined; modelOptions: Record<string, string> } {
  const { machine, seat, ...modelOptions } = options
  return { machine: machine || undefined, seat: seat || undefined, modelOptions }
}

/** The labelled row: each option with the value it will use, typed or default. */
export function mintOptionLabels(specs: MintOptionSpecs, options: Record<string, string>): Array<{ key: string; value: string; typed: boolean }> {
  return Object.entries(specs).map(([key, spec]) => {
    const typed = options[key]
    return { key, value: typed || spec.default || '', typed: Boolean(typed) }
  })
}

/**
 * Completion for an option token. Before the colon it offers option names; once
 * what is typed names exactly one option, that option's values unfold beneath
 * it (Skip, chat#11015457: typing `eff` unfolds the effort levels). After the
 * colon it offers that option's values.
 */
export function mintOptionCandidates(prefix: string, specs: MintOptionSpecs): string[] {
  const colon = prefix.indexOf(':')
  if (colon < 0) {
    const lower = prefix.toLowerCase()
    const keys = Object.keys(specs).filter(name => !prefix || name.toLowerCase().startsWith(lower))
    if (prefix && keys.length === 1) return [`${keys[0]}:`, ...Object.keys(specs[keys[0]].values || {}).map(value => `${keys[0]}:${value}`)]
    return keys.map(name => `${name}:`)
  }
  const key = prefix.slice(0, colon)
  const typed = prefix.slice(colon + 1).toLowerCase()
  return Object.keys(specs[key]?.values || {}).filter(value => !typed || value.toLowerCase().startsWith(typed))
}

/** Put the cursor on one option: its token moves to the end, emptied, so its values are offered. */
export function focusMintOption(input: string, key: string, defaults: [string, string, string]): string {
  const parsed = parseMintInput(input)
  const positional = [parsed.project || defaults[0], parsed.name || defaults[1], parsed.model || defaults[2]]
  const kept = Object.entries(parsed.options).filter(([k]) => k !== key).map(([k, v]) => `${k}:${v}`)
  return [...positional, ...kept, `${key}:`].join(' ')
}
