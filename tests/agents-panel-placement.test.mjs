// A parent placed by a subagent's more recent activity shows that time, starred.
import test from 'node:test'
import assert from 'node:assert/strict'
import { familyPlacementLeads, placedActivityCell } from '../src/shapes/FleetAgentDirectoryModel.ts'

const now = Date.now()
const minutes = m => now - m * 60_000

test('the member that placed each family is found from both pre-grouped and root-first shownAgents arrays', () => {
  // Active, newest first: lean's subagent at 1m places lean's family above survival at 1.5m.
  const lean = { id: 'fleet:lean', _ts: minutes(27) }
  const leanSub = { id: 'fleet:lean-sub', _ts: minutes(1) }
  const leanSubSub = { id: 'fleet:lean-sub-sub', _ts: minutes(59) }
  const survival = { id: 'fleet:survival', _ts: minutes(1.5) }
  const loner = { id: 'fleet:loner', _ts: minutes(5) }
  // The family is emitted root first at its best member's place (orderFleetAgentsByParent).
  const shown = [lean, leanSub, leanSubSub, survival, loner]
  const parents = new Map([['fleet:lean-sub', 'fleet:lean'], ['fleet:lean-sub-sub', 'fleet:lean-sub']])
  // Must work on the actual root-first `shownAgents` array passed by FleetAgentsShape!
  for (const input of [[leanSub, survival, loner, lean, leanSubSub], shown]) {
    const leads = familyPlacementLeads(input, parents)
    assert.equal(leads.get('fleet:lean')?.id, 'fleet:lean-sub')
    assert.equal(leads.has('fleet:survival'), false, 'a row placed by its own time has no lead')
    assert.equal(leads.has('fleet:loner'), false)
  }
  // When the root itself is the most recent member, it has no placement lead.
  const recentRoot = { id: 'fleet:lean', _ts: minutes(0.5) }
  assert.equal(familyPlacementLeads([recentRoot, leanSub, leanSubSub], parents).has('fleet:lean'), false)
  // Ascending Active sort (oldest first) picks the oldest member instead.
  assert.equal(familyPlacementLeads(shown, parents, true).get('fleet:lean')?.id, 'fleet:lean-sub-sub')
})

test('the placed parent shows the subagent time starred outside the aligned text, and says whose it is', async () => {
  const cell = placedActivityCell('27m', minutes(1), 'lean-sub')
  assert.equal(cell?.text, '1m')
  assert.equal(cell?.starred, true)
  assert.match(cell?.title || '', /^Placed here by lean-sub, active 1m; this agent itself 27m$/)
  // Same displayed time: nothing to mark.
  assert.equal(placedActivityCell('1m', minutes(1), 'lean-sub'), null)
  const { readFileSync } = await import('node:fs')
  const row = readFileSync(new URL('../src/shapes/FleetAgentDirectoryRow.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  assert.match(row, /\{row\.agoStarred && <span className="fleet-agents-seen-star" aria-hidden="true">\*<\/span>\}/)
  assert.match(css, /\.fleet-agents-shape \.fleet-agents-seen-star\s*\{[\s\S]*?display:\s*inline-block;[\s\S]*?width:\s*0;[\s\S]*?overflow:\s*visible;/)
})

// Read from the component's source, as agents-panel-held-order does: the panel's
// data comes from the live fleet connection.
test('the footer is one composer-style field showing the filter as ghost text, with no "This project" button; rows get their placement lead', async () => {
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, />This project</, 'the "This project" footer button is gone (it came with 0791c9151, unasked)')
  assert.doesNotMatch(panel, /project: \$\{currentDoc\}/, 'a project filter reads as its plain summary')
  // The field is the footer (chat#10975495): composer buttons, mint then filter,
  // at rest too, and the applied filter as the field's ghost text. No filter row.
  assert.match(panel, /placeholder=\{!fieldOpen \? \(filteredRoster\.active \? filterSummary : 'filter agents'\)/)
  assert.match(panel, /<PersistentCornerButtonSlider className="fleet-composer-gutter fleet-agents-field-actions" onSelect=\{openFieldSelector\}>\s+<button[^>]*\s+data-composer-rail-action="mint"[\s\S]*?data-composer-rail-action="filter"/)
  assert.doesNotMatch(panel, /\{fieldOpen && <PersistentCornerButtonSlider/, 'the buttons show at rest')
  assert.match(panel, /useState<'mint' \| 'filter'>\('filter'\)/, 'the field is a filter until mint is chosen')
  assert.match(panel, /setFieldOpen\(false\)\s+setFieldMode\('filter'\)/, 'closing returns it to filter')
  assert.doesNotMatch(panel, /title="Clear agent filter"/, 'no filter row with its own ×')
  // Skip asked for the project default (chat#10743780); it stays.
  assert.match(panel, /initialAgentPanelFilter\(getPref\('fleet-agents-filter'\), currentDoc, getPref\('fleet-agents-default-scope'\)\)/)
  assert.match(panel, /view\.sort === 'active' \? familyPlacementLeads\(shownAgents, childFolding\.parentByChildId, view\.asc\)/)
  assert.match(panel, /placedByTs=\{placementLeads\.get\(item\.agent\.id\)\?\._ts\}/)
})

test('the footer count reads x/y awake while a filter is applied and remains a draggable awake label chip', async () => {
  const { awakeCountLabel } = await import('../src/shapes/agent-panel-filter.ts')
  assert.equal(awakeCountLabel(25, null), '25 awake', 'no filter: all awake')
  assert.equal(awakeCountLabel(25, 3), '3/25 awake')
  assert.equal(awakeCountLabel(25, 0), '0/25 awake', 'a filter matching no awake agent says so')
  assert.equal(awakeCountLabel(25, 3, true), '3+/25 awake', 'more filtered rows to load: a lower bound')
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  assert.match(panel, /filteredRoster\.active \? listedAgents\.filter\(\(agent: any\) => fleetAgentCategory\(agent\) === 'awake'\)\.length : null/)
  assert.match(panel, /className="fleet-agents-label-chip fleet-agents-awake-pill"[\s\S]*?startDrag\(e, 'label', 'awake', 'awake', fleetAgentLabelColor\('awake'\)\)[\s\S]*?>\{awakeLabel\}<\/span>/)
})
