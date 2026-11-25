export function normalizeSpawnModelCatalog(catalog) {
  const models = Array.isArray(catalog?.models) ? catalog.models : []
  return models
    .map((m) => ({
      alias: String(m?.alias || '').trim(),
      id: String(m?.id || '').trim(),
      kind: String(m?.kind || '').trim().toLowerCase(),
      group: String(m?.group || m?.kind || '').trim(),
      level: typeof m?.level === 'number' ? m.level : null,
      description: typeof m?.description === 'string' ? m.description : '',
      options: m?.options && typeof m.options === 'object' ? m.options : {},
      available: m?.available !== false,
      verified: m?.verified !== false,
    }))
    .filter((m) => m.alias && m.id && m.kind)
}

export function groupSpawnModels(catalog, { verifiedOnly = false, kind = null } = {}) {
  const wantedKind = kind ? String(kind).trim().toLowerCase() : null
  const grouped = new Map()
  for (const model of normalizeSpawnModelCatalog(catalog)) {
    if (!model.available) continue
    if (verifiedOnly && !model.verified) continue
    if (wantedKind && model.kind !== wantedKind) continue
    const group = model.group || model.kind
    if (!grouped.has(group)) grouped.set(group, [])
    grouped.get(group).push(model)
  }
  for (const entries of grouped.values()) {
    entries.sort((a, b) => (a.level ?? 0) - (b.level ?? 0) || a.alias.localeCompare(b.alias))
  }
  return grouped
}

// A model's configured options as the caller passes them: `effort
// low|medium|high, default medium`. The choices and the default are the
// daemon's `options.<name>.values` and `options.<name>.default`, so a caller
// choosing an effort does not have to read daemon.yaml to learn them.
function formatModelOptions(options) {
  return Object.entries(options || {})
    .filter(([, spec]) => spec && typeof spec === 'object' && spec.values && typeof spec.values === 'object')
    .map(([name, spec]) => {
      const choices = Object.keys(spec.values).join('|')
      return spec.default ? `${name} ${choices}, default ${spec.default}` : `${name} ${choices}`
    })
    .join('; ')
}

function markdownLabel(text) {
  // Escaping both brackets would make the chat Markdown pre-pass read a
  // model ID such as deepseek-flash[1m] as display math.
  return text.replace(/[\\`*_{}\]<>~&]/g, '\\$&')
}

function markdownOptions(text) {
  return text ? ` · ${markdownLabel(text).replaceAll(', default ', ' · default ')}` : ''
}

function markdownModelRow(alias, id, suffix = '', options = '') {
  const model = id && id !== alias ? ` → ${markdownLabel(id)}` : ''
  return `**${markdownLabel(alias)}**${model}${suffix}${markdownOptions(options)}`
}

function markdownModelGroup(group, options, rows) {
  return [`**${markdownLabel(group)}**${markdownOptions(options)}`, ...rows].join('\n')
}

export function formatSpawnModelSummary(catalog, { verifiedOnly = false, kind = null, showOptions = false, markdown = false } = {}) {
  const grouped = groupSpawnModels(catalog, { verifiedOnly, kind })
  if (grouped.size === 0) return 'No spawn models found.'
  const lines = []
  for (const [groupKind, entries] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // Options shared by every model in the group are said once, on the group;
    // otherwise each model says its own.
    const optionText = entries.map((m) => (showOptions ? formatModelOptions(m.options) : ''))
    const shared = optionText.every(text => text === optionText[0]) ? optionText[0] : null
    const aliases = entries.map((m, i) => {
      const suffix = m.verified ? '' : ' (unverified)'
      const options = shared === null ? optionText[i] : ''
      if (markdown) return markdownModelRow(m.alias, m.id, suffix, options)
      const own = options ? ` [${options}]` : ''
      return m.alias === m.id ? `${m.alias}${suffix}${own}` : `${m.alias} -> ${m.id}${suffix}${own}`
    })
    lines.push(markdown
      ? markdownModelGroup(groupKind, shared, aliases)
      : `${groupKind}${shared ? ` [${shared}]` : ''}: ${aliases.join(', ')}`)
  }
  return lines.join(markdown ? '\n\n' : '\n')
}

// Saved activity retains the original help text, without the catalog it was
// made from. Recognize that complete result and preserve every stored choice.
export function delegateHelpMarkdown(text) {
  const result = text.trim()
  const match = /^([\s\S]+?)\n+((?:Default: [^\n]+\n)?Permission profiles: [^\n]+\nMachines: [^\n]+\nMint targets [^\n]+)$/.exec(result)
  if (!match) return null
  const [, models, footer] = match
  if (models.startsWith('**') || models === 'No spawn models found.') return result

  const groups = []
  for (const line of models.split('\n')) {
    const group = /^([^:[\]\n]+?)(?: \[([^\]\n]+)\])?: (.+)$/.exec(line)
    if (!group) return null
    const [, name, options, aliases] = group
    const rows = []
    // An option's default is comma-separated too. Only split between entries.
    for (const entry of aliases.split(/, (?![^[\]]*\])/)) {
      const model = /^(\S+?)(?: -> (\S+))?( \(unverified\))?(?: \[(.+)\])?$/.exec(entry)
      if (!model) return null
      const [, alias, id, suffix, ownOptions] = model
      rows.push(markdownModelRow(alias, id, suffix, ownOptions))
    }
    groups.push(markdownModelGroup(name, options, rows))
  }
  return [...groups, footer].join('\n\n')
}

export function findSpawnModel(catalog, model) {
  const raw = String(model || '').trim()
  if (!raw) return null
  return normalizeSpawnModelCatalog(catalog).filter((m) => m.alias === raw || m.id === raw)
}

export function validateSpawnModelSelection({ model, kind } = {}, catalog) {
  const rawModel = String(model || '').trim()
  const rawKind = String(kind || '').trim().toLowerCase()
  const normalized = normalizeSpawnModelCatalog(catalog)

  if (rawKind) {
    return {
      ok: false,
      error: 'Spawn kind is not a caller option. Choose a configured daemon model alias; the daemon model spec decides the harness.',
    }
  }

  if (!rawModel) return { ok: true }

  const matches = normalized.filter((m) => (m.alias === rawModel || m.id === rawModel) && m.available)
  if (matches.length === 0) {
    return {
      ok: false,
      error: [
        `Unknown spawn model "${model}".`,
        'Use spawn_models() to list valid aliases.',
        formatSpawnModelSummary({ models: normalized }, { verifiedOnly: true }),
      ].filter(Boolean).join('\n'),
    }
  }

  return { ok: true, model: matches[0] }
}
