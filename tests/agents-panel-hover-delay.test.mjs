import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const root = process.env.HOVER_DELAY_SRC_ROOT || new URL('..', import.meta.url).pathname
const row = readFileSync(`${root}/src/shapes/FleetAgentDirectoryRow.tsx`, 'utf8')
const card = readFileSync(`${root}/src/shapes/FleetAgentHoverCard.tsx`, 'utf8')

test('agent-list name hovers wait longer than the default card delay', () => {
  const defaultDelay = Number(card.match(/const DEFAULT_SHOW_DELAY_MS = (\d+)/)?.[1])
  const listDelay = Number(row.match(/export const AGENT_DIRECTORY_HOVER_SHOW_DELAY_MS = (\d+)/)?.[1])
  assert.equal(defaultDelay, 450)
  assert.equal(listDelay, 900)
  const column = row.slice(row.indexOf('export function FleetAgentDirectoryNameColumn'))
  const scheduleCall = column.slice(column.indexOf('agentHover.schedule('), column.indexOf('onMouseLeave'))
  assert.match(scheduleCall, /\},\s*AGENT_DIRECTORY_HOVER_SHOW_DELAY_MS\)/)
})
