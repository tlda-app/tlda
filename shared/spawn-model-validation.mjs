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

export function formatSpawnModelSummary(catalog, { verifiedOnly = false, kind = null, showOptions = false } = {}) {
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
      const own = shared === null && optionText[i] ? ` [${optionText[i]}]` : ''
      return m.alias === m.id ? `${m.alias}${suffix}${own}` : `${m.alias} -> ${m.id}${suffix}${own}`
    })
    lines.push(`${groupKind}${shared ? ` [${shared}]` : ''}: ${aliases.join(', ')}`)
  }
  return lines.join('\n')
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
