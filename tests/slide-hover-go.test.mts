import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Hovering a fragment line shows its slide and never moves the live deck; the
// viewer's Go takes the deck to that slide and fragment step.
registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/fleet/fleet-data.mjs')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const isDeviceReady = () => true
          export const getHumanId = () => 'fleet:reader'
          export const getDeviceId = () => 'device-1'
          export const fleetEphemeral = async () => ({})
          export const fleetDurable = async () => ({})
        `,
      }
    }
    return next(url, context)
  },
})

const dom = new JSDOM('<body></body>', { url: 'https://tlda.invalid/?project=p' })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
Object.assign(dom.window, { __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } } })

const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
const hover = await import('../src/sourceSlideHover')

const posted: unknown[] = []
const frame = { contentWindow: { postMessage: (message: unknown) => posted.push(message) }, contentDocument: dom.window.document } as unknown as HTMLIFrameElement
htmlIframeElements.set('deck', frame)

const requests: Array<{ payload: Record<string, unknown> }> = []
dom.window.addEventListener('wm-managed-surface-request', (event: Event) => requests.push((event as CustomEvent).detail.request))

const box = { shapeId: 'deck', x: 0, y: 1000, w: 1290, h: 1000, indexh: 4, indexv: 0, id: 'their-peers', title: 'Their peers' }
const near = { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }

test('hovering a fragment line shows its slide and sends the deck nothing', () => {
  posted.length = 0
  requests.length = 0
  hover.showSlide({ box, step: 2 }, near, 'source-editor')
  assert.deepEqual(posted, [], 'no command reached the deck')
  const request = requests.at(-1)
  assert.ok(request, 'the viewer was asked to open')
  assert.deepEqual(request.payload.deckPlace, { shapeId: 'deck', indexh: 4, indexv: 0, step: 2, slideId: 'their-peers' })
  assert.equal(request.payload.label, 'Their peers · step 2')
})

test('Go takes the deck to the slide and its fragment step', () => {
  posted.length = 0
  assert.equal(hover.goToDeckPlace({ shapeId: 'deck', indexh: 4, indexv: 0, step: 2 }), true)
  assert.deepEqual(posted, [
    { type: 'tlda-slide-goto', indexh: 4, indexv: 0 },
    { type: 'tlda-fragment-goto', indexh: 4, indexv: 0, current: 2 },
  ])
})

test('Go to a slide with no step opens it at the start of its fragments', () => {
  posted.length = 0
  hover.goToDeckPlace({ shapeId: 'deck', indexh: 1, indexv: 2, step: null })
  assert.deepEqual(posted.at(-1), { type: 'tlda-fragment-goto', indexh: 1, indexv: 2, current: 0 })
})
