/**
 * Stale `Diff failed` after the failing condition is gone.
 *
 * Intention: prove the user-visible stuck state in `useWholeDocumentDiff`
 * before repairing it. The effect's early-return path (hidden diff, no hash,
 * no column, or no pages) clears shapes and loading but never clears the
 * error, while the proceed path does (`setError(null)`). So once a whole-
 * document diff fails, the scrubber button can keep reading `Diff failed`
 * after the cause is gone.
 *
 * Instrument: render the real hook behind a button whose label is the exact
 * expression from the scrubber (`src/panels/TocTab.tsx`, the
 * `wholeDocumentDiffLoading ? 'Diffing…' : wholeDocumentDiffError
 * ? 'Diff failed' : …` line). Fail the diff via a mocked `fetch`, remove the
 * failure, then take the early-return path the way a person does — by
 * clicking the button, which toggles the diff off. The button must read
 * `Show diff` again. On unfixed `main` it still reads `Diff failed`.
 *
 * Reachability: the `!visible` early-return leg is one click away. The click
 * sequence below (show → fail → click the failed button) is the natural thing
 * a person does after a failure; no reload, no devtools. The fetch mock means
 * this test does not depend on the real ENOENT/500 behind the current
 * failures continuing to exist.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Editor, TLShapeId } from 'tldraw'

const FAIL_ONCE = new Response('{}', { status: 500 })
const RECOVERED = Response.json({ shapeIds: [], shapes: [], pageProofs: [] })
const pages = [{ shapeId: 'shape:test-page' as TLShapeId }]

async function setup(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const published: unknown[] = []
  const editor = {
    getShape: (id: string) => id === pages[0].shapeId ? { id, type: 'svg-page' } : undefined,
    getCurrentPageShapes: () => [], createShapes: (shapes: unknown[]) => published.push(...shapes),
  } as unknown as Editor
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.invalid/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: fetchImpl,
  })
  const react = await import('react')
  const { act, createElement, useRef } = react
  Object.assign(globalThis, { React: react })
  const { createRoot } = await import('react-dom/client')
  const { useWholeDocumentDiff } = await import('../src/hooks/useWholeDocumentDiff')

  function Harness() {
    const editorRef = useRef(editor)
    const {
      wholeDocumentDiffVisible,
      wholeDocumentDiffLoading,
      wholeDocumentDiffError,
      toggleWholeDocumentDiff,
    } = useWholeDocumentDiff(editorRef, 'test-proj', 'abcdef123456', pages, 500, 0)
    // Same expression as the scrubber button in src/panels/TocTab.tsx.
    const label = wholeDocumentDiffLoading
      ? 'Diffing…'
      : wholeDocumentDiffError
        ? 'Diff failed'
        : wholeDocumentDiffVisible
          ? 'Hide diff'
          : 'Show diff'
    return createElement('button', { type: 'button', onClick: toggleWholeDocumentDiff }, label)
  }

  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(createElement(Harness)) })
  const button = () => dom.window.document.querySelector('button')!
  async function flush(ticks = 4) {
    for (let i = 0; i < ticks; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
  }
  async function click() {
    await act(async () => {
      button().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    await flush()
  }
  return { button, click, flush, published, cleanup: () => { act(() => root.unmount()); dom.window.close() } }
}

test('toggling the diff off after a failure clears the scrubber error', async () => {
  let calls = 0
  const ui = await setup(async () => (calls === 0 ? (calls += 1, FAIL_ONCE.clone()) : RECOVERED.clone()))
  try {
    assert.equal(ui.button().textContent, 'Show diff')
    await ui.click()
    assert.equal(ui.button().textContent, 'Diff failed', 'the mocked failure must surface first, or nothing below means anything')
    // The failing condition is now gone (fetch recovers) and the person
    // clicks the button, toggling the diff off through the early-return path.
    await ui.click()
    assert.equal(
      ui.button().textContent,
      'Show diff',
      'after the cause is gone and the diff is toggled off, the scrubber must not keep reading `Diff failed`',
    )
  } finally { ui.cleanup() }
})

test('positive control: re-showing the diff after recovery renders it', async () => {
  let calls = 0
  const ui = await setup(async () => (calls === 0 ? (calls += 1, FAIL_ONCE.clone()) : RECOVERED.clone()))
  try {
    await ui.click()
    assert.equal(ui.button().textContent, 'Diff failed')
    await ui.click()
    await ui.click()
    await ui.flush(6)
    assert.equal(ui.button().textContent, 'Hide diff', 'the instrument must be able to reach the rendered state once fetch recovers')
  } finally { ui.cleanup() }
})


test('Show diff refuses a stale pane digest before creating a collected highlight', async () => {
  const { setSvgText, clearSvgTextStore } = await import('../src/stores/svgTextStore')
  setSvgText(pages[0].shapeId, 'a different displayed publication')
  let request: Record<string, unknown> | undefined
  const ui = await setup(async (_url, init) => {
    request = JSON.parse(String(init?.body))
    return Response.json({ shapes: [{ id: 'shape:must-not-appear', meta: { diffType: 'addition', diffPage: 1 } }],
      pageProofs: [{ pane: 'current', page: 1, sha256: 'f'.repeat(64) }] })
  })
  try {
    await ui.click()
    assert.equal(request?.historicalRevision, 'abcdef123456')
    assert.equal(ui.button().textContent, 'Diff failed')
    assert.deepEqual(ui.published, [])
  } finally { ui.cleanup(); clearSvgTextStore() }
})
