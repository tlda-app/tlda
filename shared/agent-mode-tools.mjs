/**
 * Mutation class per tlda MCP tool, derived from the `mutates` field on each
 * tool's own definition in mcp-server/index.mjs, mcp-server/fleet-tools.mjs and
 * mcp-server/lib/document-tools.mjs.
 *
 * WHY THIS FILE EXISTS, given that the brief asked for the classification to be
 * a property of the tool definition rather than a separate list: it is both.
 * The definition carries the field and is authoritative. This is a derivation,
 * because the enforcing hook is a short-lived separate process and must not
 * import the MCP server to ask it a question — importing index.mjs boots a
 * server. tests/agent-mode-tool-classification.test.mjs parses the definition
 * files and fails if any tool is missing here or disagrees with its `mutates`
 * field, so the two cannot drift apart silently. That test is the thing that
 * makes a derivation acceptable instead of a second source of truth.
 *
 * A tool absent from this map denies in Look and Talk (classifyTool returns
 * 'unknown', decide() refuses). That is the fail-closed behaviour for a newly
 * added tool, and it is why a missing row is a refusal rather than a hole.
 *
 * 'conditional' means the answer depends on the call's arguments; the rule
 * lives in conditionalClass() in agent-mode.mjs, next to the decision.
 */

export const TOOL_MUTATION_CLASS = Object.freeze({
  // --- mcp-server/index.mjs: document, canvas and build surface ---
  screenshot: 'yes',          // signals the human's browser, uploads a PNG, posts a chat message
  note: 'yes',
  ref: 'no',                  // explicitly read-only, project- and version-aware
  tex_outline: 'conditional',
  annotations: 'no',
  reply_note: 'yes',
  delete: 'yes',
  draw: 'yes',
  draw_arrow: 'yes',
  set_understanding: 'yes',
  get_understanding: 'no',
  scroll_to_line: 'yes',      // mutates nothing on disk; moves the human's viewport, which Look must not do
  set_chat_target: 'yes',     // reconfigures a panel the human is looking at
  project_version: 'no',
  rebuild_accepted_revision: 'yes',
  build: 'yes',
  lookup_theorem: 'no',
  set_preamble: 'yes',
  card: 'yes',                // places a card on the project's canvas
  view: 'conditional',        // overview/outline are pure text reads; slide/chapter captures prepare a browser capture on a miss
  rehearse: 'yes',            // records rehearsal state and files a rehearsal document
  attend: 'yes',              // records attendance state and merges into the rehearsal document

  // --- mcp-server/fleet-tools.mjs: fleet surface ---
  region_transfer: 'yes',
  login: 'yes',               // claims a server-created shell; participation-exempt, still classified
  propose_lecture_interval: 'yes',
  delegate: 'yes',
  chat: 'yes',                // participation-exempt, still classified
  chat_mark: 'yes',           // writes a highlight on a message
  chat_plan: 'no',            // reads the marks
  dismiss: 'yes',
  'spawn-mailbox': 'no',      // polls a launch verdict
  tasks: 'no',
  terminal: 'no',             // capture-pane plus one task lookup; the status write is still a TODO
  inbox: 'conditional',       // the default read acknowledges; drain also writes a file
  configuration: 'yes',
  label: 'yes',
  lifecycle: 'yes',
  search: 'no',
  thread: 'no',
  interrupt: 'yes',           // sends ESC to another agent's pane
  'task-append': 'yes',
  roster: 'no',               // documented passive read, wakes no one
  viewer: 'conditional',      // read with no location fields; moves the human's viewport with them
  timer: 'yes',
  cloud_launch: 'yes',        // fires a cloud machine's launch routine to start a new session
  playback_record: 'yes',
  playback_list: 'no',
  playback_get: 'no',
  playback_edit: 'yes',
  playback_transcript: 'no',
  subscription: 'conditional', // list is a read; create/change/remove are not
  report: 'yes',
})
