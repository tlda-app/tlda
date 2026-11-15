/**
 * Calls that do not appear in the activity feed.
 *
 * Skip, 2026-08-25: "the point is i want visibility into what agents are doing.
 * no big if a little excess becomes visible we will trim."
 *
 * So this is not a list of tools someone found uninteresting. There are exactly
 * two reasons to be on it, and a tool that fits neither belongs in the feed:
 *
 * 1. **It reads state.** Checking your inbox, your tasks, or who is awake is
 *    not something an agent DID -- it is how it decided what to do next.
 * 2. **Its effect is already in chat.** A sent message shows up as the message;
 *    a timer shows up as its own card. Rendering the call as well says the same
 *    thing twice in the same panel.
 *
 * Everything else an agent does to the fleet -- delegating, spawning, reporting,
 * naming, labelling, interrupting -- is an action with a consequence, and it was
 * invisible. That is what this list had grown into: it was written when tlda
 * calls were chatter, and by now they are much of what an agent does.
 */
export const ACTIVITY_NOISE = new Set([
  // Reads: state an agent consulted, not work it performed.
  'wait_for_task', 'my_task', 'inbox', 'tasks', 'login', 'task_check', 'observe',
  'mcp__tlda__wait_for_task', 'mcp__tlda__my_task', 'mcp__tlda__inbox',
  'mcp__tlda__tasks', 'mcp__tlda__login', 'mcp__tlda__task_check',
  'mcp__tlda__observe',
  // Already visible: the message IS the message, the timer draws its own card.
  'chat', 'timer',
  'mcp__tlda__chat', 'mcp__tlda__timer',
  // Harness plumbing: loading a tool's schema is not an act.
  'ToolSearch',
  'tool_search',
  // Hosted tlda's read-only tools carry either dotted or flattened names.
  ...['hosted_binding', 'inbox', 'tasks', 'roster', 'thread', 'search', 'ref',
    'documents', 'document_search', 'annotations'].flatMap(tool => [
    `mcp__codex_apps__tlda.${tool}`, `mcp__codex_apps__tlda_${tool}`,
  ]),
])

// Called only after the exec parser found no inner tool calls. A lookup of
// the provided schema catalogue is the same plumbing as ToolSearch.
export function isToolSchemaLookup(source) {
  const code = String(source || '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')
  return /\bALL_TOOLS\b/.test(code)
}

/**
 * Tools whose result is carried to the browser so a card can be built from it.
 *
 * `thread` and `search` are deliberately absent. They are semantic operations:
 * `semanticOperationKind()` in `src/fleet/activity-render.mjs` routes them to
 * `renderSemanticOperationResult`, which is passed an empty string and re-reads
 * the messages from the database instead. Their carried body was therefore
 * built, truncated, queued, sent over the websocket and stored, and then
 * discarded unread at render.
 *
 * Membership costs a copy of the tool's output on the wire for every call, so
 * add a tool here only when something renders that copy.
 */
export const PRETTY_PRINT_TOOLS = new Set([
  'mcp__tlda__inbox',
  'tlda/inbox',
  'tlda__inbox',
  'inbox',
  'ScheduleWakeup',
  'mcp__tlda__screenshot',
  'tlda__screenshot',
  'screenshot',
  'mcp__tlda__propose_edit',
  'tlda__propose_edit',
  'propose_edit',
  'region_transfer',
  'view',
])

export function toolBaseName(name) {
  return String(name || '').split('__').pop()
}

export function humanToolName(name) {
  return String(name || '').replace(/^mcp__/, '').replace(/__/g, '/')
}

// `input` is the call's arguments, for the one card that is carried by its
// arguments rather than its name: delegate(help: true), below. A producer that
// gates on the name alone never extracts that result, so ingest has nothing to
// keep and the browser draws the one-line fallback.
export function isPrettyPrintTool(name, input = null) {
  return PRETTY_PRINT_TOOLS.has(name) || PRETTY_PRINT_TOOLS.has(toolBaseName(name)) || isDelegationHelpCall(name, input)
}

/**
 * Tools whose card is BUILT OUT OF the result, so the result has to survive the
 * trip to the browser.
 *
 * This is a narrower fact than PRETTY_PRINT_TOOLS above, and the two are not
 * interchangeable. Most pretty-print cards re-read what they show at render
 * time -- Skip, 2026-09-12: "search and thread don't need pretty bodies because
 * they pull data from the actual database in the rendering code." A region
 * transfer cannot: its arguments carry line numbers rather than text, so the
 * diff the card is made of exists nowhere but the result string.
 *
 * Adding a tool here changes what appears in everyone's chat, which is Skip's
 * decision and not a tidying one. It is not the place to put a tool because its
 * result "would be nice to have".
 */
export const RESULT_BEARING_CARDS = new Set([
  'region_transfer',
  // A view card is the tool's content: the measured text, and the capture
  // images the text references by uploaded URL. None of it can be re-read
  // from anywhere else at render time — the result string is the only copy
  // that reaches the browser — so the result crosses with the event.
  'view',
])

// `delegate(help: true)` delegates nothing: its result is the list of
// delegation choices, and that list exists nowhere at render time but the
// result string. Without it the card could show only the result's first line,
// one harness's aliases, which Skip read as the whole answer (2026-11-13:
// "Is this the actual fucking situation? Or is this a poor rendering?").
// Matched with the call's arguments because only the help form is built from
// its result; an ordinary delegation's card reads the task it created.
export function isDelegationHelpCall(name, input) {
  const raw = String(name || '')
  if ((raw === 'call_mcp_tool' || raw.endsWith(':call_mcp_tool')) && input?.ServerName === 'tlda') {
    return input.ToolName === 'delegate' && input.Arguments?.help === true
  }
  return humanToolName(raw).split('/').pop() === 'delegate' && input?.help === true
}

export function cardIsBuiltFromResult(name, input = null) {
  const human = humanToolName(name)
  return RESULT_BEARING_CARDS.has(human.split('/').pop()) || isDelegationHelpCall(name, input)
}
