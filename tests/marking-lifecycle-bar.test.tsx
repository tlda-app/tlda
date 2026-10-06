/**
 * Who the marking bar is about, and who its Return hits.
 *
 * The bar used to read its student from `markingStudent` — the gradebook cell
 * the link named. The picker never touches the URL, so after picking Maanu the
 * bar still read Edward: ink landed on Maanu, Return hit Edward. These render
 * the bar and read the resulting DOM, so a bar that names the wrong student or
 * returns them fails — a source-text assertion could not.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// The component imports its stylesheet the way the bundler expects. Node has no
// loader for that, so stand one in: the test is about the rendered DOM, not the
// styling, and without this the import fails before any assertion runs.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

type Pair = {
  exerciseId: string
  studentId: string
  displayName: string
  contentRef: string
  assignmentId: string
}

const ADA: Pair = { exerciseId: 'exr-a', studentId: 'ada', displayName: 'Ada Lovelace', contentRef: 'ref-ada', assignmentId: 'hw1' }
const BO: Pair = { exerciseId: 'exr-b', studentId: 'bo', displayName: 'Boole Junior', contentRef: 'ref-bo', assignmentId: 'hw1' }

function submission(studentId: string, gradingStatus = 'ungraded') {
  return {
    assignmentId: 'hw1',
    studentId,
    contentRef: `ref-${studentId}`,
    submittedAt: '2026-10-01T20:00:00Z',
    gradingStatus,
    feedback: [],
    answerIds: ['ans-exr-a'],
  }
}

async function renderBar({ urlStudent, pairs, target, returnedMarks = 3 }: {
  urlStudent: string
  pairs: Pair[]
  target: string
  returnedMarks?: number
}) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', {
    url: `https://example.invalid/?project=x&markingCourse=c1&markingAssignment=hw1&markingStudent=${urlStudent}`,
  })
  const returns: Array<{ url: string; body: unknown }> = []
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: string, init?: { method?: string; body?: string }) => {
      const url = String(input)
      if (init?.method === 'POST' && url.includes('/return')) {
        returns.push({ url, body: init.body ? JSON.parse(init.body) : null })
        const studentId = url.includes('/submissions/ada/') ? 'ada' : 'bo'
        return new Response(JSON.stringify({ ...submission(studentId, 'returned'), returnedMarks }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/submissions/ada')) {
        return new Response(JSON.stringify(submission('ada')), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/submissions/bo')) {
        return new Response(JSON.stringify(submission('bo')), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {} } })
  const react = await import('react')
  const { act, createElement } = react
  Object.assign(globalThis, { React: react })
  const { createRoot } = await import('react-dom/client')
  const { MarkingLifecycle } = await import('../src/classroom/MarkingLifecycle')
  const { LayersContext } = await import('../src/classroom/layersContext')
  const noop = () => {}
  const layersValue = {
    state: { layers: [], target },
    setVisible: noop, setTarget: noop, selectionCount: 0,
    moveSelection: noop, copySelection: noop, register: noop, unregister: noop,
  }
  const fullPairs = pairs.map(pair => ({
    ...pair,
    viewerRole: 'instructor' as const,
    wrapper: dom.window.document.createElement('div'),
    answerMarkup: '<div></div>',
  }))
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => {
    root.render(createElement(LayersContext.Provider, { value: layersValue }, createElement(MarkingLifecycle, { pairs: fullPairs })))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return {
    document: dom.window.document,
    returns,
    act,
    updateTarget: async (next: string) => {
      await act(async () => {
        root.render(createElement(LayersContext.Provider,
          { value: { ...layersValue, state: { layers: [], target: next } } },
          createElement(MarkingLifecycle, { pairs: fullPairs })))
      })
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    },
    cleanup: () => { root.unmount(); dom.window.close() },
  }
}

test('the bar names the target pair student, not the URL one', async () => {
  // The observed defect: picked Ada while the URL still named Bo.
  const { document, cleanup } = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'marking:ref-ada:exr-a' })
  try {
    const bar = document.querySelector('.markingLifecycle')!
    assert.ok(bar, 'the bar renders')
    assert.match(bar.textContent!, /ada/, 'it names the picked student')
    assert.doesNotMatch(bar.textContent!, /bo/, 'not the stale URL student')
    const chips = [...bar.querySelectorAll('.statusChip')].map(chip => chip.textContent)
    assert.deepEqual(chips, ['a', 'ungraded'], 'the exercise chip makes the binding visible')
  } finally {
    cleanup()
  }
})

test('Return hits the focused pair exercise, never the URL student', async () => {
  const { document, returns, act, cleanup } = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'marking:ref-ada:exr-a' })
  try {
    const button = document.querySelector('.markingLifecycle button')!
    assert.ok(button, 'Return is offered while a pair is on the target')
    await act(async () => { button.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(returns.length, 1, 'one return call')
    assert.match(returns[0].url, /submissions\/ada\/return/, "Ada's submission, not Bo's")
    assert.deepEqual(returns[0].body, { problemId: 'ans-exr-a' }, 'the exercise the ink went to')
    // And the bar reflects the return rather than offering it again.
    assert.match(document.querySelector('.markingLifecycle')!.textContent!, /returned/)
    assert.equal(document.querySelector('.markingLifecycle button'), null)
  } finally {
    cleanup()
  }
})

test('moving the target moves the bar', async () => {
  // The dropdown is the way back to a layer he left: the bar follows it there
  // rather than sticking to the last pick.
  const first = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'marking:ref-ada:exr-a' })
  try {
    assert.match(first.document.querySelector('.markingLifecycle')!.textContent!, /ada/)
  } finally {
    first.cleanup()
  }
  const second = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'marking:ref-bo:exr-b' })
  try {
    const bar = second.document.querySelector('.markingLifecycle')!
    assert.match(bar.textContent!, /bo/)
    const chips = [...bar.querySelectorAll('.statusChip')].map(chip => chip.textContent)
    assert.deepEqual(chips, ['b', 'ungraded'])
  } finally {
    second.cleanup()
  }
})

test('with no pair on the target the bar shows the URL student and offers no Return', async () => {
  const { document, cleanup } = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'common' })
  try {
    const bar = document.querySelector('.markingLifecycle')!
    assert.match(bar.textContent!, /bo/, 'the arrival student, as the fallback')
    assert.equal(bar.querySelector('button'), null, 'nothing is being marked, so there is nothing to return')
  } finally {
    cleanup()
  }
})

test('a target with no open pair is the same fallback, not a crash', async () => {
  const { document, cleanup } = await renderBar({ urlStudent: 'bo', pairs: [], target: 'marking:ref-ada:exr-a' })
  try {
    const bar = document.querySelector('.markingLifecycle')!
    assert.match(bar.textContent!, /bo/)
    assert.equal(bar.querySelector('button'), null)
  } finally {
    cleanup()
  }
})

test('a Return report does not follow the bar to another student', async () => {
  const { document, act, updateTarget, cleanup } = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'marking:ref-ada:exr-a', returnedMarks: 0 })
  try {
    const button = document.querySelector('.markingLifecycle button')!
    await act(async () => { button.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.match(document.querySelector('.markingLifecycle')!.textContent!, /Returned nothing/)

    await updateTarget('marking:ref-bo:exr-b')

    const bar = document.querySelector('.markingLifecycle')!
    assert.match(bar.textContent!, /bo/)
    assert.doesNotMatch(bar.textContent!, /Returned nothing/, 'the report belonged to Ada')
  } finally {
    cleanup()
  }
})

test('returning an empty draft says nothing was delivered', async () => {
  const { document, act, cleanup } = await renderBar({ urlStudent: 'bo', pairs: [ADA, BO], target: 'marking:ref-ada:exr-a', returnedMarks: 0 })
  try {
    const button = document.querySelector('.markingLifecycle button')!
    await act(async () => { button.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.match(
      document.querySelector('.markingLifecycle')!.textContent!,
      /Returned nothing/,
      'the server copied zero marks and the bar must not report a green count',
    )
  } finally {
    cleanup()
  }
})
