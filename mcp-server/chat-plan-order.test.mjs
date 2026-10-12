import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { addChatMark } from '../shared/chat-marks.mjs'

process.env.FLEET_ID = 'fleet:test-agent'
const configDir = mkdtempSync(join(tmpdir(), 'chat-plan-order-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'chat-plan-order-test'
writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:',
  '  default: chat-plan-order-test',
  '  values:',
  '    chat-plan-order-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

test('chat_plan orders slide_id-only marks with the current deck order', async () => {
  const text = 'Conservative Anyway, then A Drop in the Ocean.'
  const later = addChatMark([], {
    text, quote: 'Conservative Anyway', status: 'live', by: 'fleet:test-agent',
    slide: { deck: 'test-deck', id: 'conservative-anyway' },
  }).mark
  const earlier = addChatMark([], {
    text, quote: 'A Drop in the Ocean', status: 'live', by: 'fleet:test-agent',
    slide: { deck: 'test-deck', id: 'a-drop-in-the-ocean' },
  }).mark
  assert.equal(Object.hasOwn(later.slide, 'n'), false)
  assert.equal(Object.hasOwn(earlier.slide, 'n'), false)

  __setFleetTransportForTest({
    ephemeral: async operation => {
      assert.equal(operation, 'chat-plan')
      return {
        ok: true,
        events: [{
          id: 9,
          timestamp: '2026-10-12T02:00:00Z',
          text,
          metadata: { chat_marks: [later, earlier] },
        }],
      }
    },
    durable: async () => { throw new Error('chat_plan must not send a durable operation') },
  })

  const result = await handleFleetTool('chat_plan', { deck: 'test-deck' }, {
    slideOrder: ['a-drop-in-the-ocean', 'conservative-anyway'],
  })
  const plan = result.content[0].text
  assert.equal(result.isError, undefined, plan)
  const earlierIndex = plan.indexOf('slide #a-drop-in-the-ocean')
  const laterIndex = plan.indexOf('slide #conservative-anyway')
  assert.notEqual(earlierIndex, -1)
  assert.notEqual(laterIndex, -1)
  assert.ok(earlierIndex < laterIndex)
})
