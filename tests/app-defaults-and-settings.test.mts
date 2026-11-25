import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/fleet/fleet-data.mjs')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const fleetEphemeral = async () => ({})
          export const fleetDurable = async () => ({})
          export const getDeviceId = () => 'dev-current'
        `,
      }
    }
    if (url.endsWith('/src/texsync.ts') || url.endsWith('/src/texsync')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const openInEditor = (...args) => { globalThis.__localOpenCalls.push(args) }
        `,
      }
    }
    return next(url, context)
  },
})

Object.assign(globalThis, { __localOpenCalls: [] as unknown[][] })

const { DEFAULTS, getPref, setPref } = await import('../src/preferences.ts')
const {
  GLOBAL_READABILITY_PROFILE_KEY,
  applyDeviceReadabilityOverride,
  applyGlobalReadabilitySetting,
  removeDeviceReadabilityOverrides,
  resolveReadabilityProfile,
} = await import('../src/readabilityProfile.ts')
const { defaultAgentPanelFilter, isProjectOnlyFilter } = await import('../src/shapes/agent-panel-filter.ts')
const { fleetChatTargetForMode } = await import('../src/shapes/fleet-agent-filter-choices.ts')
const { defaultFleetLayoutChatFilters } = await import('../src/shapes/fleet-layout-seeding.ts')
const { openSource, registerBrowserSourceEditor, registerSourceEditorLauncher } = await import('../src/sourceEditorJump.ts')

test('dead and inert pref keys are removed and collaborator defaults are set', () => {
  for (const deadKey of [
    'fold-thread-lines',
    'fleet-font-size',
    'layout-height-frac',
    'layout-rail-width',
    'layout-chat-width',
    'layout-margin-gap',
    'fleet-chrome-opacity',
    'fleet-content-opacity',
    'hl-zone-enabled',
  ]) {
    assert.equal(deadKey in DEFAULTS, false, `${deadKey} should be removed from DEFAULTS`)
  }
  assert.equal(DEFAULTS['radio-subtitles-enabled'], false)
  assert.equal(DEFAULTS['web-notifications-enabled'], false)
  assert.equal(DEFAULTS['provenance-display-mode'], 'off')
  assert.equal(DEFAULTS['source-click-target'], 'browser')
  assert.equal(DEFAULTS['fleet-agents-default-scope'], 'project')
  assert.equal(DEFAULTS['fleet-chat-default-mode'], 'dm')
  assert.deepEqual(DEFAULTS['prefs-open-sections'], ['appearance'])
})

test('global readability profile applies across devices and per-device overrides layer on top', () => {
  let profiles: Record<string, Record<string, unknown>> = {}
  // Global font size applies to every device without an override.
  profiles = applyGlobalReadabilitySetting(profiles, 'fontSize', 16, 'mac-1')
  assert.equal(resolveReadabilityProfile(profiles, 'mac-1').fontSize, 16)
  assert.equal(resolveReadabilityProfile(profiles, 'mac-2').fontSize, 16)
  assert.equal(resolveReadabilityProfile(profiles, GLOBAL_READABILITY_PROFILE_KEY).fontSize, 16)

  // Per-device override shadows global only on that device.
  profiles = applyDeviceReadabilityOverride(profiles, 'phone-1', 'fontSize', 18)
  profiles = applyDeviceReadabilityOverride(profiles, 'phone-1', 'faint', true)
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').fontSize, 18)
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').faint, true)
  assert.equal(resolveReadabilityProfile(profiles, 'mac-1').fontSize, 16)
  assert.equal(resolveReadabilityProfile(profiles, 'mac-1').faint, false)

  // Updating global from a device that previously overrode fontSize clears that
  // shadowing key on the active device so the edit takes effect immediately.
  profiles = applyGlobalReadabilitySetting(profiles, 'fontSize', 15, 'phone-1')
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').fontSize, 15)
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').faint, true)
  assert.equal(resolveReadabilityProfile(profiles, 'mac-2').fontSize, 15)

  // Resetting device overrides restores full inheritance from global.
  profiles = removeDeviceReadabilityOverrides(profiles, 'phone-1')
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').faint, false)
  assert.equal('phone-1' in profiles, false)
})

test('agents panel defaults to current project when scope is project and all when scope is all', () => {
  const projectFilter = defaultAgentPanelFilter('my-paper', 'project')
  assert.equal(projectFilter.project, 'my-paper')
  assert.equal(isProjectOnlyFilter(projectFilter, 'my-paper'), true)

  const allFilter = defaultAgentPanelFilter('my-paper', 'all')
  assert.equal(allFilter.project, '')
  assert.equal(isProjectOnlyFilter(allFilter, 'my-paper'), false)

  const noProjectFilter = defaultAgentPanelFilter('', 'project')
  assert.equal(noProjectFilter.project, '')
})

test('fleetChatTargetForMode maps all four chat modes accurately', () => {
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'dm'), {
    filter: [[['dm', 'writer']]],
    trafficMode: 'normal',
  })
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'dm-quiet'), {
    filter: [[['dm', 'writer']]],
    trafficMode: 'quiet',
  })
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'dm-chat'), {
    filter: [[['dm', 'writer']]],
    trafficMode: 'chat',
  })
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'agent'), {
    filter: [[['from', 'writer']], [['to', 'writer']]],
    trafficMode: 'normal',
  })
})

test('layout chat seeding prioritizes current-project agents and honors chatMode', () => {
  const agents = [
    { id: 'fleet:dan', friendly_name: 'dan', human: true },
    { id: 'fleet:other', friendly_name: 'other-bot', last_seen: '2026-11-25T10:00:00Z', metadata: { project: 'other-course' } },
    { id: 'fleet:paper-a', friendly_name: 'paper-writer', last_seen: '2026-11-25T09:00:00Z', metadata: { project: 'snmm-paper' } },
    { id: 'fleet:paper-b', friendly_name: 'paper-proof', last_seen: '2026-11-25T08:00:00Z', labels: ['snmm-paper'] },
  ]
  const filters = defaultFleetLayoutChatFilters({
    agents,
    events: [
      { id: 1, type: 'chat', timestamp: '2026-11-25T10:05:00Z', from: 'fleet:dan', recipients: ['fleet:other'] },
    ],
    humanId: 'fleet:dan',
    humanName: 'dan',
    panelCount: 2,
    currentProject: 'snmm-paper',
    chatMode: 'dm',
  })
  assert.deepEqual(filters, [
    [[['dm', 'paper-writer']]],
    [[['dm', 'paper-proof']]],
  ])
})

test('Cmd-click with source-click-target browser launches HUD source editor placement when none is open', async () => {
  const localCalls = (globalThis as { __localOpenCalls: unknown[][] }).__localOpenCalls
  localCalls.length = 0
  setPref('source-click-target', 'browser')

  const launched: unknown[] = []
  const unregisterLauncher = registerSourceEditorLauncher('my-paper', target => launched.push(target))
  try {
    await openSource('my-paper', 'chapters/intro.qmd', 42, 3, false)
    assert.deepEqual(launched, [{ file: 'chapters/intro.qmd', line: 42, column: 3 }])
    assert.equal(localCalls.length, 0)

    // Cmd-Shift-click still reaches local editor.
    await openSource('my-paper', 'chapters/intro.qmd', 42, 3, true)
    assert.equal(localCalls.length, 1)

    // When a browser editor is already mounted, jump directly without launching another.
    const jumped: unknown[] = []
    const unregisterEditor = registerBrowserSourceEditor({
      projectName: () => 'my-paper',
      onScreen: () => true,
      jump: target => jumped.push(target),
    })
    try {
      await openSource('my-paper', 'chapters/intro.qmd', 99, undefined, false)
      assert.deepEqual(jumped, [{ file: 'chapters/intro.qmd', line: 99, column: undefined }])
      assert.equal(launched.length, 1)
    } finally {
      unregisterEditor()
    }
  } finally {
    unregisterLauncher()
  }
  assert.equal(getPref('source-click-target'), 'browser')
})
