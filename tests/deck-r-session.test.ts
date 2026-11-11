import assert from 'node:assert/strict'
import test from 'node:test'
import { runDeckCalculation, type RSession } from '../src/deckRSession'

function frame(value?: (name: string) => Promise<unknown>, authoredR = false) {
  return {
    contentWindow: value ? { _ojs: { ojsConnector: { mainModule: { value } } } } : {},
    contentDocument: { querySelector: () => authoredR ? {} : null },
  } as unknown as HTMLIFrameElement
}

function runtime() {
  let purged = 0
  const codes: string[] = []
  const session = {
    close() {},
    Shelter: class {
      constructor() { return Promise.resolve(this) as unknown as this }
      async captureR(code: string) {
        codes.push(code)
        if (code === 'stop()') throw new Error('R evaluation failed')
        return { output: [{ type: 'stdout', data: '[1] 2' }], images: [] }
      }
      async purge() { purged++ }
    },
  } as unknown as RSession
  return { session, codes, get purged() { return purged } }
}

test('console uses authored runtime and releases deferred setup without starting another R', async () => {
  const r = runtime()
  let starts = 0
  const deck = frame(async name => {
    assert.equal(name, 'webROjs')
    return {
      process: { startConsole: async () => { starts++; return r.session } },
      ensureWebR: async () => { throw new Error('bypassed deferred setup') },
    }
  })
  const unused = async (): Promise<RSession> => { throw new Error('started a second runtime') }
  assert.equal(await runDeckCalculation(deck, '1+1', unused), '[1] 2')
  await assert.rejects(runDeckCalculation(deck, 'stop()', unused), /R evaluation failed/)
  assert.equal(starts, 2)
  assert.equal(r.purged, 2, 'temporary R objects are released on success and failure')
})

test('decks without R work both with and without OJS', async () => {
  for (const deck of [frame(), frame(async () => { throw new Error('webROjs is not defined') })]) {
    const r = runtime()
    assert.equal(await runDeckCalculation(deck, '1+1', async () => r.session), '[1] 2')
    assert.deepEqual(r.codes, ['1+1'])
  }
})

test('a failed or unready authored session never falls back to a second runtime', async () => {
  const unused = async (): Promise<RSession> => { throw new Error('started a second runtime') }
  await assert.rejects(runDeckCalculation(frame(async () => { throw new Error('setup failed') }), '1+1', unused), /setup failed/)
  await assert.rejects(runDeckCalculation(frame(undefined, true), '1+1', unused), /not available yet/)
  await assert.rejects(runDeckCalculation(frame(async () => { throw new Error('webROjs is not defined') }, true), '1+1', unused), /webROjs is not defined/)
  await assert.rejects(runDeckCalculation(null, '1+1', unused), /not available yet/)
})
