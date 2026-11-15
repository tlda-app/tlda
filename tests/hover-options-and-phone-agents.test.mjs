import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { launchMetadataFromRecipe, spawnOptionMetadata } from '../agent-launch/index.mjs'
import { createAgentLiveness, PROCESS } from '../daemon/agent-liveness.mjs'
import {
  extractLaunchMetadataPatch,
  launchMetadataDiffPatch,
  preserveRecordedLaunchMetadata,
} from '../server/lib/agent-launch-metadata.mjs'
import {
  formatFleetAgentHoverOptions,
  hasRecordedFleetAgentSpawnOptions,
} from '../src/shapes/FleetAgentDirectoryModel.ts'
import { autoDereferenceChatHtml } from '../src/fleet/reference-preview.mjs'

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('spawnOptionMetadata and launchMetadataFromRecipe record effective options and mark default launches as recorded', () => {
  const defaultMeta = spawnOptionMetadata({}, {})
  assert.deepEqual(defaultMeta, {
    optionsRecorded: true,
    modelOptions: {},
  })
  assert.equal(formatFleetAgentHoverOptions(defaultMeta), 'none')

  const richMeta = spawnOptionMetadata(
    { effort: 'xhigh', modelOptions: { fast: 'true', empty: '' } },
    {
      normalizedOptions: { thinking: 'deep' },
      normalizedModelRequest: { warnings: [{ option: 'fast', value: 'true', model: 'opus48', message: 'beta' }] },
    },
  )
  assert.deepEqual(richMeta, {
    optionsRecorded: true,
    modelOptions: { thinking: 'deep', fast: 'true', effort: 'xhigh' },
    effort: 'xhigh',
    launchWarnings: [{ option: 'fast', value: 'true', model: 'opus48', message: 'beta' }],
  })
  assert.equal(
    formatFleetAgentHoverOptions({ ...richMeta, permissionGrant: 'app-dev' }),
    'xhigh effort · fast: true · thinking: deep · permission: app-dev',
  )

  const recipeProjection = launchMetadataFromRecipe(
    {
      model: 'opus48',
      effort: 'high',
      modelOptions: { fast: 'true' },
      launchWarnings: [],
    },
    { permissionGrant: { type: 'permission-intersection', profiles: ['wd', 'ops'] } },
  )
  assert.deepEqual(recipeProjection, {
    model: 'opus48',
    optionsRecorded: true,
    modelOptions: { fast: 'true', effort: 'high' },
    effort: 'high',
    permissionGrant: { type: 'permission-intersection', profiles: ['wd', 'ops'] },
  })
  assert.equal(
    formatFleetAgentHoverOptions(recipeProjection),
    'high effort · fast: true · permission: wd intersection ops',
  )
})

test('launch metadata server helpers diff cleanly, preserve recorded options across register/login, and leave unrecorded legacy rows unrecorded', () => {
  // Negative control: unrecorded legacy metadata stays unrecorded rather than fabricating "none"
  const legacyMeta = { cwd: '/Users/skip/work/tlda', model: 'astra', kind: 'codex' }
  assert.equal(hasRecordedFleetAgentSpawnOptions(legacyMeta), false)
  assert.equal(formatFleetAgentHoverOptions(legacyMeta), 'not recorded')
  assert.equal(launchMetadataDiffPatch(legacyMeta, { model: 'astra' }), null)

  // Positive control: route / process-liveness launch_metadata backfills options onto live rows
  const routePatch = launchMetadataDiffPatch(legacyMeta, {
    launch_metadata: {
      model: 'astra',
      optionsRecorded: true,
      effort: 'high',
      modelOptions: { effort: 'high' },
      permissionGrant: 'wd',
    },
  })
  assert.deepEqual(routePatch, {
    effort: 'high',
    optionsRecorded: true,
    modelOptions: { effort: 'high' },
    permissionGrant: 'wd',
  })

  // Subsequent register / login metadata updates without options must never clobber recorded options
  const recorded = { ...legacyMeta, ...routePatch }
  const afterLogin = preserveRecordedLaunchMetadata(recorded, {
    cwd: '/Users/skip/work/tlda',
    kind: 'codex',
  })
  assert.equal(afterLogin.effort, 'high')
  assert.deepEqual(afterLogin.modelOptions, { effort: 'high' })
  assert.equal(afterLogin.permissionGrant, 'wd')
  assert.equal(afterLogin.optionsRecorded, true)
  assert.equal(formatFleetAgentHoverOptions(afterLogin), 'high effort · permission: wd')

  // Explicit replacement options on re-spawn/wake win over prior values
  const explicitOverride = preserveRecordedLaunchMetadata(recorded, {
    cwd: '/Users/skip/work/tlda',
    effort: 'low',
    modelOptions: { effort: 'low' },
    permissionGrant: 'ops',
    optionsRecorded: true,
  })
  assert.equal(explicitOverride.effort, 'low')
  assert.equal(explicitOverride.permissionGrant, 'ops')

  assert.deepEqual(extractLaunchMetadataPatch({ permission_grant: 'app-dev' }), {
    permissionGrant: 'app-dev',
  })
})

test('daemon process-liveness attaches launch_metadata on alive transitions and omits it on dead transitions', async () => {
  const sent = []
  let currentProcess = PROCESS.ALIVE
  const liveness = createAgentLiveness({
    getBindings: () => [{ id: 'fleet:live1', harness: 'codex' }],
    checkProcesses: async () => new Map([['fleet:live1', currentProcess]]),
    sendMsg: (msg) => sent.push(msg),
    getAdmit: () => (ev) => liveness.consumeProcess(ev.agentId, ev.process, ev),
    getLaunchMetadata: (agentId) => ({
      model: 'astra',
      optionsRecorded: true,
      modelOptions: { effort: 'high' },
      effort: 'high',
      permissionGrant: agentId === 'fleet:live1' ? 'app-dev' : 'wd',
    }),
  })

  await liveness.checkAll()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'process-liveness')
  assert.equal(sent[0].alive, true)
  assert.equal(sent[0].launch_metadata?.effort, 'high')
  assert.equal(sent[0].launch_metadata?.permissionGrant, 'app-dev')

  currentProcess = PROCESS.DEAD
  await liveness.checkAll()
  await liveness.checkAll()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].alive, false)
  assert.equal(sent[1].launch_metadata, undefined)
})

test('FleetAgentHoverCard merges liveAgent and caller metadata instead of shadowing, and inline chat agent names use colorized draggable agent-nick spans', () => {
  const hoverSource = read('src/shapes/FleetAgentHoverCard.tsx')
  const start = hoverSource.indexOf('export function FleetAgentHoverCard(')
  assert.ok(start >= 0, 'FleetAgentHoverCard exported from src/shapes/FleetAgentHoverCard.tsx')
  const hoverPane = hoverSource.slice(start)
  assert.match(hoverPane, /effectiveAgentMetadata\(liveAgent\)/)
  assert.match(hoverPane, /\.\.\.\(liveAgent\?\.metadata \|\| \{\}\)/)
  assert.match(hoverPane, /\.\.\.\(agentMetadata \|\| \{\}\)/)
  assert.match(hoverPane, /formatFleetAgentHoverOptions\(mergedMeta\)/)

  const css = read('src/shapes/fleet-chat.css')
  const nickRule = css.slice(css.indexOf('.fleet-chat-shape .agent-nick {'), css.indexOf('.fleet-chat-shape .agent-nick {') + 180)
  assert.match(nickRule, /font-weight:\s*500/)
  assert.match(nickRule, /cursor:\s*grab/)
  assert.doesNotMatch(nickRule, /border:|background:/)

  const rendered = autoDereferenceChatHtml('<p>Check with <code>chief-sage</code> and fleet:daac9052, plus <code>chat#10501665</code>.</p>', {
    agents: [
      { id: 'fleet:1111aaaa', friendly_name: 'chief-sage' },
      { id: 'fleet:daac9052', friendly_name: 'app-lead-carbon' },
    ],
    getNickClass: (id) => (id === 'fleet:1111aaaa' ? 'nick-agent-1' : 'nick-agent-4'),
  })
  assert.match(rendered, /<span class="agent-nick nick-agent-1" data-md-src="`chief-sage`" data-agent-id="fleet:1111aaaa" data-agent-name="chief-sage">chief-sage<\/span>/)
  assert.match(rendered, /<span class="agent-nick nick-agent-4" data-agent-id="fleet:daac9052" data-agent-name="app-lead-carbon">fleet:daac9052<\/span>/)
  // Non-agent reference linkification remains ref-chip
  assert.match(rendered, /<span class="ref-chip" data-md-src="`chat#10501665`" data-canonical-event-ref="chat#10501665"/)
})

test('phone agents panel and chat filter choices support tap-to-switch, pan-y scroll, awake fleet loading, and readable column widths', () => {
  const agentsSource = read('src/shapes/FleetAgentsShape.tsx')
  const pillSource = read('src/shapes/FleetPillShape.tsx')
  const chatSource = read('src/shapes/FleetChatShape.tsx')
  const css = read('src/shapes/fleet-chat.css')

  // FleetAgentsShape: tap opens/retargets chat; non-directory pills retain the touch hold.
  assert.match(agentsSource, /openAgentChat\(editor,\s*r\.exactName/)
  assert.match(agentsSource, /if \(e\.pointerType === 'touch'\)/)
  assert.match(agentsSource, /TOUCH_DRAG_HOLD_MS/)

  // openAgentChat: retargets shape:index-chat and phone's owned chat in place (with lock preservation), while preserving desktop new-chat placement
  const openFn = pillSource.slice(pillSource.indexOf('function retargetOwnedFleetChat'), pillSource.indexOf('function annotationCardTarget'))
  assert.match(openFn, /shape:index-chat/)
  assert.match(openFn, /phone-mode/)
  assert.match(openFn, /isPhoneViewport\(\)/)
  assert.match(openFn, /retargetOwnedFleetChat\(editor,\s*primaryChat,\s*filter\)/)
  assert.match(openFn, /placeFleetShapeAtScreenPoint\(editor,\s*'fleet-chat'/)

  // FleetChatFilterMode & FleetUnreadAgentRail: load awake agents, paginate on scroll, filter by search/awake, and switch filter on tap
  const filterMode = chatSource.slice(chatSource.indexOf('export function FleetChatFilterMode('))
  assert.match(filterMode, /loadAwakeFleetAgents\(\)/)
  assert.match(filterMode, /loadNextAgentsPage\(\)/)
  assert.match(filterMode, /fleet-filter-choices-search/)
  assert.match(filterMode, /updateChatProps\(\{\s*filter:\s*fleetFilterForPillDrop\('agent',\s*agentRow\.exactName\)\s*\}\)/)

  // Phone scrolling has an explicit lane; names remain flexible and draggable.
  const phoneCss = css.slice(css.indexOf('body.phone-mode .fleet-agents-body,'), css.indexOf('/* --- Section headers (dead) --- */'))
  assert.match(phoneCss, /body\.phone-mode \.fleet-agents-col-name[\s\S]*?touch-action:\s*pan-y/)
  assert.match(phoneCss, /fleet-agents-row-main > \*,[\s\S]*?touch-action:\s*none/)
  assert.match(phoneCss, /fleet-agents-row-main > \.fleet-directory-scroll-blank,[\s\S]*?flex:\s*0 0 44px[\s\S]*?touch-action:\s*pan-y/)
  // Chat choices also carry fleet-agents-shape: they reuse Seen, never the blank lane.
  assert.match(css, /\.fleet-directory-scroll-blank\s*\{\s*display:\s*none/)
  const blankRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector, declarations]) => selector.includes('fleet-directory-scroll-blank') && /display:\s*block/.test(declarations))
  assert.equal(blankRules.length, 2, 'only Agents rows and header reveal the blank lane')
  for (const [, selector] of blankRules) {
    assert.match(selector, /\.fleet-agents-shape:not\(\.fleet-filter-choices\)/)
  }
  assert.match(agentsSource, /if \(directoryTouch\) \{[\s\S]*?watchDirectoryTouchGesture\(cancelClaim\)/)
  assert.match(agentsSource, /e\.isPrimary === false\) return/)
  assert.doesNotMatch(phoneCss, /width:\s*104px/)
  assert.match(phoneCss, /body\.phone-mode \.fleet-agents-shape \.fleet-agents-col-name\s*\{[\s\S]*?flex:\s*1 1 auto/)
})
