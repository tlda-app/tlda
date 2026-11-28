/**
 * The classroom reader adds `_tldaDeck=1` to every page it frames, chapters
 * and hand-ins included. A load wait on such a page must settle when the page
 * has loaded unless the page really is a reveal deck, whose strip layout comes
 * after its load. Before this, a hand-in page waited for a deck layout it would
 * never get, and marking a student never formed its pair.
 *
 * The control is the deck itself: with `.reveal .slides` and no laid-out
 * section, the wait stays pending until the layout is written.
 */
import { JSDOM } from 'jsdom'
import {
  htmlIframeElements,
  noteHtmlIframeLoaded,
  whenHtmlIframeLoaded,
  disposeHtmlIframeLoadWaiters,
  describeHtmlIframeLayout,
} from '../src/htmlIframeRegistry'

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

const outcome = async (p: Promise<boolean>): Promise<'pending' | 'loaded' | 'cancelled'> => {
  let result: 'pending' | 'loaded' | 'cancelled' = 'pending'
  void p.then(loaded => { result = loaded ? 'loaded' : 'cancelled' })
  await new Promise(r => setTimeout(r, 0))
  return result
}

const href = (shape: string) => `https://class.example.test/docs/submission-x/received/u/hw1.html?_tldaShape=${encodeURIComponent(shape)}&_tldaDeck=1&view=scroll`
const frame = (shape: string, body: string) => {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`)
  return { iframe: { src: href(shape), contentWindow: { location: { href: href(shape) } }, contentDocument: dom.window.document } as unknown as HTMLIFrameElement, dom }
}

// 1. A hand-in page carrying the deck flag, with no deck in it.
{
  const shape = 'shape:classroom-received-hw1'
  disposeHtmlIframeLoadWaiters(shape); htmlIframeElements.delete(shape)
  const { loaded } = whenHtmlIframeLoaded(shape, '')
  equal(await outcome(loaded), 'pending', 'chapter: pending before the frame loads')
  noteHtmlIframeLoaded(shape, frame(shape, '<main><div id="ans-sum">55</div></main>').iframe)
  equal(await outcome(loaded), 'loaded', 'chapter: a flagged page with no reveal deck settles LOADED on load')
  const described = describeHtmlIframeLayout(htmlIframeElements.get(shape))
  equal(described.startsWith('/docs/submission-x/received/u/hw1.html (deck flag set; not a reveal deck; layout ready: yes)'), true, `chapter: described as ${described}`)
}

// 2. Control: a reveal deck waits for its strip layout, then settles.
{
  const shape = 'shape:classroom-deck'
  disposeHtmlIframeLoadWaiters(shape); htmlIframeElements.delete(shape)
  const { iframe, dom } = frame(shape, '<div class="reveal"><div class="slides"><div class="scroll-page"></div></div></div>')
  const { loaded } = whenHtmlIframeLoaded(shape, '')
  noteHtmlIframeLoaded(shape, iframe)
  equal(await outcome(loaded), 'pending', 'deck: still pending before its layout is written')
  // The failure message names the condition that has not held, without the query.
  const described = describeHtmlIframeLayout(iframe)
  equal(described.includes('a reveal deck, 0 of 1 scroll pages laid out') && described.includes('layout ready: no'), true, `deck: described as ${described}`)
  equal(described.includes('?') || described.includes('_tldaShape'), false, `deck: the description leaves the query out: ${described}`)
  ;(dom.window.document.querySelector('.scroll-page') as HTMLElement).style.setProperty('--tlda-section-top', '12px')
  equal(await outcome(loaded), 'loaded', 'deck: settles LOADED once every page has its section offset')
}

console.log('htmlIframeDeckFlag: 2 cases passed')
