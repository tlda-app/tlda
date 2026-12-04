// Codex CLI `personality` variants accepted by `codex -c personality="..."`.
// Note: in `~/.codex/models_cache.json`, GPT-5 models interpolate `personality`
// in `instructions_template`, whereas GPT-6 models (`gpt-6*`, e.g. `gpt-6.1-sol`,
// `gpt-6-astra`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`) hardcode their
// `# Personality` prose in `model_messages.instructions_template` with no
// `{{ personality }}` placeholder (`instructions_variables` is absent). On GPT-6
// models, `developer_instructions` (or `model_instructions_file`) is what steers
// behavior and tone at developer-message priority.
export const CODEX_PERSONALITIES = Object.freeze(['friendly', 'pragmatic', 'none'])
export const CODEX_PERSONALITY_SET = new Set(CODEX_PERSONALITIES)

export function normalizeCodexPersonality(value, label = 'Codex personality') {
  if (value == null || value === '') return null
  const clean = String(value).trim().toLowerCase()
  if (!CODEX_PERSONALITY_SET.has(clean)) {
    throw new Error(`invalid ${label} "${value}"; allowed: ${CODEX_PERSONALITIES.join(', ')}`)
  }
  return clean
}

export function normalizeCodexDeveloperInstructions(value, label = 'developer_instructions') {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes`)
  return value
}

export function normalizeCodexModelInstructionsFile(value, label = 'model_instructions_file') {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw new Error(`${label} must be a path string`)
  const clean = value.trim()
  if (!clean || /[\0\r\n]/.test(clean)) {
    throw new Error(`${label} must be a single-line file path`)
  }
  return clean
}

function pickDistinctField(source, snakeKey, camelKey, context) {
  const hasSnake = source && Object.prototype.hasOwnProperty.call(source, snakeKey) && source[snakeKey] != null && source[snakeKey] !== ''
  const hasCamel = source && Object.prototype.hasOwnProperty.call(source, camelKey) && source[camelKey] != null && source[camelKey] !== ''
  if (hasSnake && hasCamel && source[snakeKey] !== source[camelKey]) {
    throw new Error(`${context}: conflicting "${snakeKey}" and "${camelKey}" values`)
  }
  if (hasSnake) return source[snakeKey]
  if (hasCamel) return source[camelKey]
  return undefined
}

export function normalizeCodexControls(source = {}, context = 'codex') {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {}
  const personality = normalizeCodexPersonality(source.personality, `${context} personality`)
  const developerInstructions = normalizeCodexDeveloperInstructions(
    pickDistinctField(source, 'developer_instructions', 'developerInstructions', context),
    `${context}.developer_instructions`,
  )
  const modelInstructionsFile = normalizeCodexModelInstructionsFile(
    pickDistinctField(source, 'model_instructions_file', 'modelInstructionsFile', context),
    `${context}.model_instructions_file`,
  )
  return {
    ...(personality ? { personality } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
    ...(modelInstructionsFile ? { modelInstructionsFile } : {}),
  }
}

export function validateCodexOptionDefinitions(options = {}, alias = 'codex') {
  if (!options?.personality?.values) return
  for (const key of Object.keys(options.personality.values)) {
    normalizeCodexPersonality(key, `model option personality for "${alias}"`)
  }
}

function normalizeSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null
  const alias = String(spec.alias || '').trim()
  const id = String(spec.id || spec.model || '').trim()
  const harness = String(spec.harness || '').trim().toLowerCase()
  if (!alias || !id || !harness) return null
  const options = normalizeModelOptions(spec.options)
  let harnessOptions = spec.harnessOptions && typeof spec.harnessOptions === 'object' && !Array.isArray(spec.harnessOptions)
    ? { ...spec.harnessOptions }
    : undefined
  if (harness === 'codex') {
    validateCodexOptionDefinitions(options, alias)
    const specControls = normalizeCodexControls(spec, `models.values.${alias}`)
    const harnessControls = normalizeCodexControls(harnessOptions || {}, `models.values.${alias}.harness`)
    const mergedControls = { ...specControls, ...harnessControls }
    if (Object.keys(mergedControls).length > 0 || harnessOptions) {
      harnessOptions = { ...(harnessOptions || {}), ...mergedControls }
    }
  }
  return {
    ...spec,
    alias,
    id,
    model: id,
    harness,
    kind: harness,
    provider: spec.provider ? String(spec.provider).trim().toLowerCase() : harness,
    group: spec.group ? String(spec.group).trim() : (spec.provider ? String(spec.provider).trim().toLowerCase() : harness),
    level: Number.isFinite(Number(spec.level)) ? Number(spec.level) : null,
    description: typeof spec.description === 'string' ? spec.description : '',
    options,
    ...(harnessOptions ? { harnessOptions } : {}),
    tags: Array.isArray(spec.tags) ? spec.tags.map(tag => String(tag).trim()).filter(Boolean) : [],
    ...(typeof spec.aliasOf === 'string' && spec.aliasOf.trim() ? { aliasOf: spec.aliasOf.trim() } : {}),
    ...(typeof spec.aliasedBy === 'string' && spec.aliasedBy.trim() ? { aliasedBy: spec.aliasedBy.trim() } : {}),
    ...(spec.pinned === true ? { pinned: true } : {}),
    available: spec.available !== false,
    verified: spec.verified !== false,
  }
}

function normalizeModelOptions(options = {}) {
  const source = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const out = {}
  for (const [name, spec] of Object.entries(source)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
    const values = spec.values && typeof spec.values === 'object' && !Array.isArray(spec.values)
      ? spec.values
      : {}
    out[name] = {
      default: spec.default == null ? '' : String(spec.default),
      values: Object.fromEntries(Object.entries(values).map(([value, valueSpec]) => [
        String(value),
        valueSpec && typeof valueSpec === 'object' && !Array.isArray(valueSpec)
          ? {
              ...(valueSpec.description ? { description: String(valueSpec.description) } : {}),
              // A value that still works but should say something when chosen.
              // The text lives beside the value so anything can be warned about
              // by editing config, without a code change.
              ...(valueSpec.warn ? { warn: String(valueSpec.warn) } : {}),
              ...(valueSpec.options ? { options: normalizeModelOptions(valueSpec.options) } : {}),
            }
          : {},
      ])),
    }
  }
  return out
}

function modelSpecs(config = {}) {
  const source = config?.modelSpecs && typeof config.modelSpecs === 'object' && !Array.isArray(config.modelSpecs)
    ? config.modelSpecs
    : {}
  return Object.values(source).map(normalizeSpec).filter(Boolean)
}

function defaultModelAlias(config = {}) {
  return typeof config?.modelCatalog?.default === 'string' && config.modelCatalog.default.trim()
    ? config.modelCatalog.default.trim()
    : ''
}

export function resolveModelSpec(model, { config = {}, harness = null } = {}) {
  const requested = String(model || '').trim() || defaultModelAlias(config)
  if (!requested) {
    throw new Error('spawn model is required: configure and request a daemon model alias; no code default is allowed')
  }
  const specs = modelSpecs(config)
  const aliasMatches = specs.filter(spec => spec.alias === requested)
  if (aliasMatches.length === 1) return aliasMatches[0]
  const targetHarness = harness ? String(harness).trim().toLowerCase() : null
  const idMatches = specs.filter(spec => spec.id === requested && (!targetHarness || spec.harness === targetHarness))
  if (idMatches.length === 1) return idMatches[0]
  const matches = aliasMatches.length ? aliasMatches : specs.filter(spec => spec.id === requested)
  if (matches.length > 1) {
    throw new Error(`ambiguous daemon model "${requested}": ${matches.map(spec => `${spec.alias}:${spec.harness}`).join(', ')}`)
  }
  if (requested.toLowerCase() === 'gemini') {
    throw new Error('model "gemini" names the Gemini model set (carbon, argon, hydrogen); specify carbon, argon, or hydrogen')
  }
  const known = specs.map(spec => spec.alias).sort().join(', ')
  throw new Error(`unknown daemon model "${requested}"${known ? `; configured aliases: ${known}` : '; no daemon models are configured'}`)
}

// A daemon model alias carries option defaults (e.g. opus → effort medium),
// but `resolveModelSpec` returns the raw spec, so the defaults never reach a
// caller that stops there. `rpcMint` was that caller: the recipe stored
// `effort: undefined`, the seat request sent no effort, and launchMintProcess
// emitted a command with no --effort. Resolve through here wherever the
// resolved alias feeds a launch, so the configured default survives.
export function resolveLaunchModelSpec(model, {
  config = {},
  allowDefaultModel = true,
  modelOptions = {},
  effort,
  personality,
  developerInstructions,
  developer_instructions,
  modelInstructionsFile,
  model_instructions_file,
} = {}) {
  const normalized = normalizeSpawnModelKwargs({
    ...(modelOptions && typeof modelOptions === 'object' && !Array.isArray(modelOptions) ? modelOptions : {}),
    ...(effort != null && effort !== '' ? { effort } : {}),
    ...(personality != null && personality !== '' ? { personality } : {}),
    ...(developerInstructions != null && developerInstructions !== '' ? { developerInstructions } : {}),
    ...(developer_instructions != null && developer_instructions !== '' ? { developer_instructions } : {}),
    ...(modelInstructionsFile != null && modelInstructionsFile !== '' ? { modelInstructionsFile } : {}),
    ...(model_instructions_file != null && model_instructions_file !== '' ? { model_instructions_file } : {}),
    model,
  }, { config, allowDefaultModel })
  return {
    ...normalized.spec,
    normalizedOptions: normalized.options,
    normalizedModelRequest: normalized,
  }
}

export function normalizeSpawnModelKwargs(kwargs = {}, { config = {}, allowDefaultModel = true } = {}) {
  const source = kwargs && typeof kwargs === 'object' && !Array.isArray(kwargs) ? kwargs : {}
  const model = String(source.model || '').trim() || (allowDefaultModel ? defaultModelAlias(config) : '')
  const baseSpec = resolveModelSpec(model, { config })
  const options = {}
  const activeOptionSpecs = {}
  const warnings = []
  const knownKeys = new Set(['model'])

  function visit(optionSpecs = {}) {
    for (const [name, optionSpec] of Object.entries(optionSpecs || {})) {
      knownKeys.add(name)
      activeOptionSpecs[name] = optionSpec
      const hasValue = Object.prototype.hasOwnProperty.call(source, name) && source[name] != null
      const value = hasValue ? String(source[name]) : String(optionSpec.default || '')
      if (!value) throw new Error(`missing required model option "${name}" for "${baseSpec.alias}"`)
      if (!Object.prototype.hasOwnProperty.call(optionSpec.values || {}, value)) {
        const values = Object.keys(optionSpec.values || {}).join(', ')
        throw new Error(`invalid model option ${name}="${value}" for "${baseSpec.alias}"${values ? `; allowed: ${values}` : ''}`)
      }
      options[name] = value
      const selected = optionSpec.values?.[value]
      // Warn on a choice, not on a default. A configured default is the
      // considered setting; the warning exists for someone overriding it.
      if (hasValue && selected?.warn) {
        warnings.push({ option: name, value, model: baseSpec.alias, message: String(selected.warn) })
      }
      if (selected?.options) visit(selected.options)
    }
  }
  visit(baseSpec.options || {})

  // Astra seats run at xhigh or above. Unlike a configured `warn`, this fires
  // on the default too: an Astra-family alias may default below xhigh, so a
  // mint that names no effort is exactly the case to say something about.
  // "Below" is the order the resolved spec declares its effort values in.
  const astraWarning = astraEffortWarning(baseSpec, options.effort, activeOptionSpecs.effort)
  if (astraWarning) warnings.push(astraWarning)

  let codexControls = {}
  let spec = baseSpec
  if (baseSpec.harness === 'codex') {
    for (const key of [
      'personality',
      'developer_instructions',
      'developerInstructions',
      'model_instructions_file',
      'modelInstructionsFile',
    ]) {
      knownKeys.add(key)
    }
    const callerControls = normalizeCodexControls(
      {
        ...(Object.prototype.hasOwnProperty.call(options, 'personality') ? {} : { personality: source.personality }),
        developer_instructions: source.developer_instructions,
        developerInstructions: source.developerInstructions,
        model_instructions_file: source.model_instructions_file,
        modelInstructionsFile: source.modelInstructionsFile,
      },
      `model "${baseSpec.alias}"`,
    )
    if (callerControls.personality && !options.personality) {
      options.personality = callerControls.personality
    }
    codexControls = {
      ...(baseSpec.harnessOptions ? normalizeCodexControls(baseSpec.harnessOptions, `models.values.${baseSpec.alias}.harness`) : {}),
      ...(options.personality ? { personality: normalizeCodexPersonality(options.personality, `model option personality for "${baseSpec.alias}"`) } : {}),
      ...callerControls,
    }
    if (Object.keys(codexControls).length > 0 || options.effort) {
      spec = {
        ...baseSpec,
        harnessOptions: {
          ...(baseSpec.harnessOptions || {}),
          ...(options.effort ? { effort: options.effort } : {}),
          ...codexControls,
        },
      }
    }
  }

  const unknown = Object.keys(source).filter(key => !knownKeys.has(key) && source[key] != null && source[key] !== '')
  if (unknown.length) throw new Error(`unknown model option(s) for "${baseSpec.alias}": ${unknown.join(', ')}`)
  return {
    model: spec.alias,
    alias: spec.alias,
    id: spec.id,
    harness: spec.harness,
    provider: spec.provider,
    group: spec.group,
    level: spec.level,
    description: spec.description,
    options,
    ...(baseSpec.harness === 'codex' ? { codexControls } : {}),
    activeOptionSpecs,
    warnings,
    spec,
  }
}

// The Astra family is every model whose id ends in `-astra` (`gpt-6-astra`,
// `gpt-6.2-astra`, ...). Membership is read off the resolved spec, so an alias
// added for a new Astra model is covered without naming it here.
function isAstraFamilyModel(spec) {
  return /-astra$/.test(String(spec?.id || ''))
}

function astraEffortWarning(spec, effort, effortSpec) {
  if (!effort || !effortSpec) return null
  if (!isAstraFamilyModel(spec)) return null
  const order = Object.keys(effortSpec.values || {})
  const floor = order.indexOf('xhigh')
  const at = order.indexOf(effort)
  if (floor < 0 || at < 0 || at >= floor) return null
  return { option: 'effort', value: effort, model: spec.alias, message: 'Astra seats run at xhigh or above' }
}

// One line per warned choice, for a caller that has somewhere to print it.
// With `agent`, each line names the agent being launched.
export function formatModelOptionWarnings(warnings = [], { agent = '' } = {}) {
  const who = agent ? `${agent}: ` : ''
  return warnings.map(({ option, value, model, message }) => `warning: ${who}${model} ${option}=${value} — ${message}`)
}

function resolveHarnessModel(harness, model, options = {}) {
  const spec = resolveModelSpec(model, { ...options, harness })
  if (spec.harness !== harness) {
    throw new Error(`daemon model "${model}" is configured for harness "${spec.harness}", not "${harness}"`)
  }
  return {
    model: spec.id,
    provider: spec.provider,
    alias: spec.alias,
    tags: spec.tags,
    table: 'daemon',
    spec,
  }
}

export function resolveClaudeModelSelection(model, options = {}) {
  return resolveHarnessModel('claude', model, options)
}

export function resolveGooseModelSelection(model, options = {}) {
  return resolveHarnessModel('goose', model, options)
}

export function resolveCodexModelSelection(model, options = {}) {
  return resolveHarnessModel('codex', model, options)
}

export function resolveAgyModelSelection(model, options = {}) {
  return resolveHarnessModel('agy', model, options)
}

export function resolveClaudeModel(model, options = {}) {
  return resolveClaudeModelSelection(model, options).model
}

export function resolveGooseModel(model, options = {}) {
  return resolveGooseModelSelection(model, options).model
}

export function gooseModelVerified(model, options = {}) {
  return resolveGooseModelSelection(model, options).spec.verified !== false
}

export function resolveCodexModel(model, options = {}) {
  return resolveCodexModelSelection(model, options).model
}

export function resolveAgyModel(model, options = {}) {
  return resolveAgyModelSelection(model, options).model
}

export function listModels(config = {}) {
  const models = modelSpecs(config)
    .map(spec => ({
      alias: spec.alias,
      id: spec.id,
      verified: spec.verified,
      available: spec.available,
      kind: spec.harness,
      harness: spec.harness,
      provider: spec.provider,
      group: spec.group,
      level: spec.level,
      description: spec.description,
      tags: spec.tags,
      ...(spec.aliasOf ? { aliasOf: spec.aliasOf } : {}),
      ...(spec.aliasedBy ? { aliasedBy: spec.aliasedBy } : {}),
      ...(spec.pinned ? { pinned: true } : {}),
      options: spec.options || {},
      harnessOptions: spec.harnessOptions || {},
    }))
    .sort((a, b) => String(a.group || '').localeCompare(String(b.group || '')) || (a.level ?? 0) - (b.level ?? 0) || a.alias.localeCompare(b.alias))
  return {
    defaultAlias: defaultModelAlias(config),
    models,
  }
}
