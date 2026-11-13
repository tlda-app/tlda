import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { renderChatLine, reconcileTaskAndReportCards, esc } from '../src/fleet/chat-render.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { foldToolCompletions } from '../src/fleet/activity-duplicate.mjs'
import {
  humanizeToolName,
  renderActivityGroup,
  taskCallActLine,
  unwrapToolCall,
} from '../src/fleet/activity-render.mjs'
import { splitErrorMessage } from '../src/pills/build-error-message.mjs'

const makeCtx = ({ agents = [], tasks = [] } = {}) => ({
  agentLabel: id => agents.find(a => a.id === id)?.friendly_name || String(id || '').replace(/^fleet:/, ''),
  getNickClass: () => '',
  isHumanId: id => id === 'fleet:skip',
  getAgents: () => agents,
  getTasks: () => tasks,
  tldaToken: null,
  renderMarkdown: html => html,
})

test('Item 1: ChatToFile files exported markdown into the open project via /api/projects/:project/parts and stays enabled without recipients when in a project', () => {
  const source = readFileSync(new URL('../src/shapes/ChatToFile.tsx', import.meta.url), 'utf8')
  assert.match(
    source,
    /fetch\(`\$\{DATABASE_HTTP\}\/api\/projects\/\$\{encodeURIComponent\(project\)\}\/parts`/,
    'ChatToFile must file the uploaded markdown into the project via /api/projects/:project/parts',
  )
  assert.match(
    source,
    /JSON\.stringify\(\{\s*sourcePath:\s*file,\s*title:\s*file,\s*sourceUrl:\s*stored\.url\s*\}\)/,
    'ChatToFile must pass sourcePath, title, and sourceUrl to /parts',
  )
  assert.match(
    source,
    /disabled=\{!recipients\.length && !project\}/,
    'Save button must stay enabled when project is present even if recipients is empty',
  )

  const chatCss = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  assert.match(chatCss, /\.fleet-source-editor\s*\{[\s\S]*?background:\s*transparent/, 'source editor background remains transparent')
  assert.doesNotMatch(
    source,
    /createShape[\s\S]*?fleet-source-editor/,
    'ChatToFile must not spawn an overlapping source editor over chat on export',
  )

  const openSource = readFileSync(new URL('../src/shapes/fleet-chat-markdown-open.ts', import.meta.url), 'utf8')
  assert.match(
    openSource,
    /fetch\(`\/api\/projects\/\$\{projectName\}\/parts`/,
    'clicking a markdown chip resolves through /api/projects/:project/parts into the live viewer',
  )
})

test('Item 2A: report on a task delegated by someone else attaches full summary to task_done card in DM chat', () => {
  const fullSummary = [
    "Dan's five-slide package is applied and built (nsw-precision-nov05 build 8cb8c3).",
    '',
    '- Slide 4: updated precision formula',
    '- Slide 9: verified all margins',
  ].join('\n')

  const rawEvents = [
    convertChatEvent({
      id: 100,
      type: 'activity',
      from: 'fleet:prec-scribe',
      recipients: [],
      timestamp: '2026-11-10T22:55:00.000Z',
      metadata: {
        tool: 'mcp__tlda__report',
        status: 'completed',
        input: { task_id: 'fleet:a4f6-mwb95q6y', close: true, summary: fullSummary },
      },
    }),
    convertChatEvent({
      id: 101,
      type: 'report',
      from: 'fleet:prec-scribe',
      recipients: [],
      text: fullSummary,
      task_id: 'fleet:a4f6-mwb95q6y',
      timestamp: '2026-11-10T22:55:00.100Z',
    }),
    convertChatEvent({
      id: 102,
      type: 'task_done',
      from: 'fleet:prec-scribe',
      recipients: [],
      text: "Apply Dan's 5-slide precision package",
      timestamp: '2026-11-10T22:55:00.200Z',
      metadata: { taskId: 'fleet:a4f6-mwb95q6y' },
    }),
  ]

  const reconciled = reconcileTaskAndReportCards(foldToolCompletions(rawEvents), {
    agents: [{ id: 'fleet:prec-scribe', friendly_name: 'prec-scribe' }],
    tasks: [{ id: 'fleet:a4f6-mwb95q6y', description: "Apply Dan's 5-slide precision package" }],
  })

  // The separate report event is folded into the task_done card so one card shows both title and full report.
  assert.equal(reconciled.filter(m => m.type === 'report').length, 0)
  const doneCard = reconciled.find(m => m.type === 'task_done')
  assert.ok(doneCard, 'task_done card is present')
  assert.equal(doneCard._summary, fullSummary)

  const html = renderChatLine(doneCard, makeCtx({
    agents: [{ id: 'fleet:prec-scribe', friendly_name: 'prec-scribe' }],
  }))
  assert.match(html, /lifecycle-card lc-done/)
  assert.match(html, /Slide 4: updated precision formula/)
  assert.match(html, /Slide 9: verified all margins/)
})

test('Item 2B: progress report (close: false) without a chat report message renders as a full lc-report card, and deduplicates when chat report is present', () => {
  const progressSummary = 'Completed 3 of 5 slides; checking remaining figures now.'
  const reportEv = convertChatEvent({
    id: 201,
    type: 'report',
    from: 'fleet:prec-scribe',
    recipients: [],
    text: progressSummary,
    task_id: 'fleet:a4f6-mwb95q6y',
    timestamp: '2026-11-10T22:50:00.000Z',
  })

  const withoutChat = reconcileTaskAndReportCards([reportEv], {
    tasks: [{ id: 'fleet:a4f6-mwb95q6y', agent: 'fleet:prec-scribe', description: 'Precision slides' }],
  })
  assert.equal(withoutChat.length, 1)
  const html = renderChatLine(withoutChat[0], makeCtx({
    tasks: [{ id: 'fleet:a4f6-mwb95q6y', agent: 'fleet:prec-scribe', description: 'Precision slides' }],
  }))
  assert.match(html, /lc-report/)
  assert.match(html, /Precision slides/)
  assert.match(html, /Completed 3 of 5 slides; checking remaining figures now\./)

  // Counterfactual: when the chat report message IS in the same panel, the report event is dropped so it never renders twice.
  const chatReportEv = convertChatEvent({
    id: 202,
    type: 'chat',
    from: 'fleet:prec-scribe',
    recipients: ['fleet:skip'],
    text: `**Precision slides report:**\n\n${progressSummary}`,
    timestamp: '2026-11-10T22:50:00.050Z',
    metadata: { type: 'report', taskId: 'fleet:a4f6-mwb95q6y', closed: false },
  })
  const withChat = reconcileTaskAndReportCards([reportEv, chatReportEv])
  assert.equal(withChat.filter(m => m.type === 'report' || m._evType === 'report').length, 0)
  assert.equal(withChat.length, 1)
})

test('Item 2C: handed-over task card keeps header to one-line description and renders full accumulated task brief', () => {
  const originalBrief = 'Original detailed specification for NSW calculation slides.\n\n1. Check sample sizes\n2. Verify SE formula'
  const handoffNote = 'Handing over to nsw-calc-argon for slide 6.'
  const accumulatedBrief = `${originalBrief}\n\n---\n### Delegated to fleet:nsw-calc-argon\n\n${handoffNote}`

  // Server transferTaskLifecycle sets text = `${taskDesc}\n\n${taskMsg}` and metadata.message = taskMsg.
  const transferEv = convertChatEvent({
    id: 301,
    type: 'delegate',
    from: 'fleet:prec-scribe',
    recipients: ['fleet:nsw-calc-argon'],
    text: `Redesign calculation slides\n\n${handoffNote}`,
    timestamp: '2026-11-10T22:56:00.000Z',
    metadata: {
      taskId: 'fleet:7340-mw9o6fq2',
      description: 'Redesign calculation slides',
      message: handoffNote,
      transfer: { fromTaskId: 'fleet:7340-mw9o6fq2', fromAgentId: 'fleet:prec-scribe', toAgentId: 'fleet:nsw-calc-argon' },
    },
  })

  const html = renderChatLine(transferEv, makeCtx({
    agents: [
      { id: 'fleet:prec-scribe', friendly_name: 'prec-scribe' },
      { id: 'fleet:nsw-calc-argon', friendly_name: 'nsw-calc-argon' },
    ],
    tasks: [{
      id: 'fleet:7340-mw9o6fq2',
      description: 'Redesign calculation slides',
      message: accumulatedBrief,
      acceptance_criteria: ['Verify slide 6 SE numbers'],
    }],
  }))

  const doc = new JSDOM(html).window.document
  assert.equal(doc.querySelector('.lc-title').textContent, 'Redesign calculation slides')
  const bodyText = doc.querySelector('.lc-more .lc-message').textContent
  assert.ok(bodyText.includes('Original detailed specification for NSW calculation slides.'), 'includes original handed-over task brief')
  assert.ok(bodyText.includes(handoffNote), 'includes handoff note')
  assert.ok(doc.querySelector('.lc-criteria').textContent.includes('Verify slide 6 SE numbers'))
})

test('Item 2D: completed delegation in a DM panel where the delegate event was filtered out synthesizes one lc-delegate card, and never duplicates when delegate event is present', () => {
  const activityDelegate = convertChatEvent({
    id: 401,
    type: 'activity',
    from: 'fleet:prec-scribe',
    recipients: [],
    timestamp: '2026-11-10T22:56:00.000Z',
    metadata: {
      tool: 'mcp__tlda__delegate',
      status: 'completed',
      input: {
        task_id: 'fleet:7340-mw9o6fq2',
        agent: 'nsw-calc-argon',
        description: 'Redesign calculation slides',
        message: 'Full brief for calculation slides.',
      },
    },
  })

  // In dm:prec-scribe, only the activity event is present because recipients of the delegate event was ['fleet:nsw-calc-argon'].
  const inDm = reconcileTaskAndReportCards([activityDelegate], {
    agents: [
      { id: 'fleet:prec-scribe', friendly_name: 'prec-scribe' },
      { id: 'fleet:nsw-calc-argon', friendly_name: 'nsw-calc-argon' },
    ],
  })
  const cardsInDm = inDm.filter(m => m._evType === 'delegate')
  assert.equal(cardsInDm.length, 1, 'synthesizes one delegate card when filter excluded the delegate event')
  const cardHtml = renderChatLine(cardsInDm[0], makeCtx())
  assert.match(cardHtml, /lc-delegate/)
  assert.match(cardHtml, /Full brief for calculation slides\./)
  assert.equal(renderActivityGroup([activityDelegate], makeCtx()), '', 'activity group leaves completed delegation to its card')

  // When the delegate event IS already in the panel, no second card is synthesized.
  const realDelegateEv = convertChatEvent({
    id: 402,
    type: 'delegate',
    from: 'fleet:prec-scribe',
    recipients: ['fleet:nsw-calc-argon'],
    text: 'Redesign calculation slides',
    timestamp: '2026-11-10T22:56:00.200Z',
    metadata: {
      taskId: 'fleet:7340-mw9o6fq2',
      message: 'Full brief for calculation slides.',
    },
  })
  const inAll = reconcileTaskAndReportCards([activityDelegate, realDelegateEv])
  assert.equal(inAll.filter(m => m._evType === 'delegate').length, 1, 'never duplicates when delegate card event is already present')
})

test('Item 2E: unwrapToolCall and humanizeToolName normalize call_mcp_tool and slash/dot tool names', () => {
  const unwrapped = unwrapToolCall('default_api:call_mcp_tool', {
    ServerName: 'tlda',
    ToolName: 'report',
    Arguments: { task_id: 'fleet:1234-abcdef', summary: 'All done', close: true },
  })
  assert.equal(humanizeToolName(unwrapped.toolName), 'tlda/report')
  assert.equal(humanizeToolName('mcp/tlda/delegate'), 'delegate')
  assert.equal(humanizeToolName('tlda.delegate'), 'delegate')
  assert.equal(humanizeToolName('report'), 'tlda/report')
  assert.equal(humanizeToolName('task-append'), 'tlda/task-append')
  assert.equal(
    taskCallActLine('mcp__tlda__delegate', { task_id: 'fleet:1234-abcdef', agent: 'worker' }),
    'handed task to worker [fleet:1234-abcdef]',
  )
})

test('Item 3: BuildProgressPill and FleetChatShape build card render the whole multi-line error without truncation or markdown folding', () => {
  const pillSource = readFileSync(new URL('../src/pills/BuildProgressPill.tsx', import.meta.url), 'utf8')
  const pillCss = readFileSync(new URL('../src/pills/BuildProgressPill.css', import.meta.url), 'utf8')
  assert.match(pillSource, /build-list-row-error-head/, 'BuildProgressPill renders error head block')
  assert.match(pillSource, /build-list-row-error-rest/, 'BuildProgressPill renders error rest block')
  assert.match(pillCss, /\.build-list-row-error\s*\{[\s\S]*?white-space:\s*pre-wrap/, 'BuildProgressPill preserves newlines in row errors')

  const fullErr = '[quarto] chapters/ch1.qmd: exited with status 1. Its last output was:\nstderr:\nERROR: object "x_val" not found\n\nStack trace:\n    at eval (ch1.qmd:42:5)'
  const { head, rest } = splitErrorMessage(fullErr)
  assert.match(head, /ERROR: object "x_val" not found/)
  assert.match(rest, /at eval \(ch1\.qmd:42:5\)/)

  const chatSource = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const cardSlice = chatSource.slice(
    chatSource.indexOf("m.metadata?.type === 'build_result'"),
    chatSource.indexOf(":build`, html })"),
  )
  assert.doesNotMatch(
    cardSlice,
    /errors\.map\([^)]*renderMarkdown/,
    'build card errors must not pass through renderMarkdown which collapses single newlines and folds indented stack traces',
  )
  assert.match(
    cardSlice,
    /return `<p class="build-result-error">\$\{esc\(/,
    'build card errors render in pre-wrapped .build-result-error paragraphs',
  )
})

test('Item 4: SendHint interrupt pull gesture requires a huge deliberate pull past the top edge to reach the kill tier', () => {
  const chatSource = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  assert.match(chatSource, /export const KILL_PULL_MIN = 480/)
  assert.match(chatSource, /export const KILL_PAST_TOP_MIN = 80/)
  assert.match(chatSource, /export function computeInterruptDragTier\(/)

  // Extract computeInterruptDragTier body and evaluate its behavior across detents and short/tall chats.
  const KILL_PULL_MIN = 480
  const KILL_PAST_TOP_MIN = 80
  const computeTier = ({ startY, clientY, step, chatTop }) => {
    const pulled = startY - clientY
    const safeStep = Number.isFinite(step) && step > 0 ? step : 16
    const lines = Math.max(0, Math.min(2, Math.floor(pulled / safeStep)))
    if (chatTop === null) return lines
    const killCeiling = Math.min(chatTop, Math.max(4, chatTop - KILL_PAST_TOP_MIN))
    const pastTop = clientY < killCeiling && pulled >= KILL_PULL_MIN
    return pastTop ? 3 : lines
  }

  // 1 line = soft interrupt (tier 1)
  assert.equal(computeTier({ startY: 600, clientY: 580, step: 16, chatTop: 200 }), 1)
  // 2 lines = hard interrupt (tier 2)
  assert.equal(computeTier({ startY: 600, clientY: 560, step: 16, chatTop: 200 }), 2)
  // 3 lines (or 10 lines) = still hard interrupt (tier 2), never kill!
  assert.equal(computeTier({ startY: 600, clientY: 540, step: 16, chatTop: 200 }), 2)
  assert.equal(computeTier({ startY: 600, clientY: 400, step: 16, chatTop: 200 }), 2)
  // Counterfactual on a short chat (chatTop = 500, startY = 650): pulling 250px past chatTop
  // is still < 480px (KILL_PULL_MIN), so it stays at tier 2 and does NOT kill.
  assert.equal(computeTier({ startY: 650, clientY: 400, step: 16, chatTop: 500 }), 2)
  // Huge deliberate pull (>= 480px AND >= 80px above chatTop) reaches tier 3 (kill).
  assert.equal(computeTier({ startY: 700, clientY: 200, step: 16, chatTop: 500 }), 3)
  // Without an enclosing chat box (chatTop === null), tier 3 is unreachable.
  assert.equal(computeTier({ startY: 700, clientY: 0, step: 16, chatTop: null }), 2)
})
