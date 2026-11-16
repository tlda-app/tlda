import assert from 'node:assert/strict'
import test from 'node:test'
import { evalDeckRDataFrame, resolveDeckWebRBaseUrl, runDeckCalculation, runDeckConsole, WEBR_CDN_BASE_URL, type RSession } from '../src/deckRSession'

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

test('runDeckConsole captures graphics before shelter purge and loads inline deck R context once', async () => {
  let purgeCount = 0
  const evalVoidCalls: string[] = []
  const writtenFiles: Array<{ path: string; bytes: string }> = []
  const session: RSession = {
    close() {},
    async evalRVoid(code: string) {
      evalVoidCalls.push(code)
    },
    FS: {
      async mkdir() {},
      async mount() {},
      async writeFile(path: string, data: Uint8Array) {
        writtenFiles.push({ path, bytes: Buffer.from(data).toString('utf8') })
      },
    },
    Shelter: class {
      purged = false
      constructor() { return Promise.resolve(this) as unknown as this }
      async captureR(_code: string, options: { withAutoprint: boolean; captureGraphics: unknown }) {
        assert.deepEqual(options.captureGraphics, { width: 504, height: 360 })
        return {
          output: [{ type: 'stdout', data: '[1] "plot ok"' }],
          images: [
            {
              toDataURL: () => {
                assert.equal(this.purged, false, 'image converted before shelter.purge()')
                return 'data:image/png;base64,iVBORw0KGgo='
              },
            },
          ],
        }
      }
      async purge() {
        this.purged = true
        purgeCount++
      }
    },
  }

  const contextJson = JSON.stringify({
    chunks: ['pop <- data.frame(x = c(0, 1), y = c(1, 0))'],
    files: [{ path: 'data/tiny.csv', base64: Buffer.from('x,y\n0,1\n').toString('base64') }],
  })
  const deckWithContext = {
    contentWindow: {},
    contentDocument: {
      querySelector: (sel: string) =>
        sel === '#tlda-deck-r-context' ? { textContent: contextJson } : null,
    },
  } as unknown as HTMLIFrameElement

  const res1 = await runDeckConsole(deckWithContext, 'plot(pop$x, pop$y)', async () => session)
  assert.equal(res1.text, '[1] "plot ok"')
  assert.deepEqual(res1.images, ['data:image/png;base64,iVBORw0KGgo='])
  assert.equal(purgeCount, 1)
  assert.equal(writtenFiles.length, 1)
  assert.equal(writtenFiles[0].path, 'data/tiny.csv')
  assert.equal(evalVoidCalls.some(c => c.includes('pop <- data.frame')), true)

  const countAfterFirst = evalVoidCalls.length
  await runDeckConsole(deckWithContext, 'mean(pop$y)', async () => session)
  assert.equal(evalVoidCalls.length, countAfterFirst, 'deck setup context runs only once per session')
  assert.equal(purgeCount, 2)
})

test('evalDeckRDataFrame parses serialized R data.frame rows from WebR output', async () => {
  const session: RSession = {
    close() {},
    Shelter: class {
      constructor() { return Promise.resolve(this) as unknown as this }
      async captureR(code: string) {
        assert.match(code, /__TLDA_DF_JSON_START__/)
        return {
          output: [
            {
              type: 'stdout',
              data: '__TLDA_DF_JSON_START__[{"j":1,"y0":0,"y1":1},{"j":2,"y0":1,"y1":1}]__TLDA_DF_JSON_END__',
            },
          ],
          images: [],
        }
      }
      async purge() {}
    },
  }
  const rows = await evalDeckRDataFrame(frame(), 'data.frame(j=1:2, y0=c(0,1), y1=c(1,1))', async () => session)
  assert.deepEqual(rows, [
    { j: 1, y0: 0, y1: 1 },
    { j: 2, y0: 1, y1: 1 },
  ])
})

test('a data.frame literal evaluates bare; the deck setup loads only for a name the deck defines', async () => {
  const contextJson = JSON.stringify({ chunks: ['pop <- data.frame(x = 1)'] })
  const deck = {
    contentWindow: {},
    contentDocument: { querySelector: (sel: string) => (sel === '#tlda-deck-r-context' ? { textContent: contextJson } : null) },
  } as unknown as HTMLIFrameElement
  const setup: string[] = []
  let defined = false
  const session: RSession = {
    close() {},
    async evalRVoid(code: string) { setup.push(code); if (code.includes('pop <-')) defined = true },
    Shelter: class {
      constructor() { return Promise.resolve(this) as unknown as this }
      async captureR(code: string) {
        if (code.includes('pop$x') && !defined) throw new Error("object 'pop' not found")
        return { output: [{ type: 'stdout', data: '__TLDA_DF_JSON_START__[{"j":1}]__TLDA_DF_JSON_END__' }], images: [] }
      }
      async purge() {}
    },
  }
  let announced = 0
  const rows = await evalDeckRDataFrame(deck, 'data.frame(j = 1)', async () => session, () => { announced++ })
  assert.deepEqual(rows, [{ j: 1 }])
  assert.equal(setup.length, 0, 'a literal ran without the deck setup')
  assert.equal(announced, 0)

  assert.deepEqual(await evalDeckRDataFrame(deck, 'data.frame(j = pop$x)', async () => session, () => { announced++ }), [{ j: 1 }])
  assert.equal(setup.some(code => code.includes('pop <-')), true, 'a deck name loaded the setup')
  assert.equal(announced, 1, 'and the reader was told while it loaded')

  await assert.rejects(
    evalDeckRDataFrame(deck, 'data.frame(j = nope$x)', async () => {
      return { ...session, Shelter: class {
        constructor() { return Promise.resolve(this) as unknown as this }
        async captureR() { throw new Error('unexpected symbol') }
        async purge() {}
      } } as RSession
    }),
    /unexpected symbol/,
    'any other R error is reported as it is',
  )
})

test('a deck whose live runtime ships no webr/ boots WebR from the CDN, not a same-origin 404', async t => {
  const script = 'https://tlda.example/docs/deck/site_libs/quarto-contrib/live-runtime/live-runtime.js'
  const seen: string[] = []
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  // The app's SPA fallback answers a missing path with 200 text/html.
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url))
    return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
  }) as typeof fetch
  assert.equal(await resolveDeckWebRBaseUrl(script), WEBR_CDN_BASE_URL)
  assert.deepEqual(seen, ['https://tlda.example/docs/deck/site_libs/quarto-contrib/live-runtime/webr/webr-worker.js'])
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch
  assert.equal(await resolveDeckWebRBaseUrl(script), WEBR_CDN_BASE_URL)
  // Counterfactual: a deck that does bundle the engine uses its own copy.
  globalThis.fetch = (async () => new Response('', { status: 200, headers: { 'content-type': 'text/javascript' } })) as typeof fetch
  assert.equal(await resolveDeckWebRBaseUrl(script), 'https://tlda.example/docs/deck/site_libs/quarto-contrib/live-runtime/webr/')
})
