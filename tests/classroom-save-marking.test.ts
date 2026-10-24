import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { markingSaveAction, saveMarking } from '../src/classroom/saveMarking'

test('the final student, including a one-student exercise, can be saved without advancing', async () => {
  for (const [index, total] of [[0, 1], [1, 2]]) {
    const action = markingSaveAction(index, total, true)
    assert.deepEqual(action, { label: 'Save', disabled: false, hasNext: false })
    const calls: string[] = []
    assert.equal(await saveMarking({
      save: async () => { calls.push('save'); return true },
      hasSavedMarking: () => true,
      grade: async () => { calls.push('grade') },
      advance: action.hasNext ? async () => { calls.push('advance') } : undefined,
    }), true)
    assert.deepEqual(calls, ['save', 'grade'])
  }
})

test('next student is selected only after save and grade complete', async () => {
  let finish!: () => void
  const grade = new Promise<void>(resolve => { finish = resolve })
  const calls: string[] = []
  const action = markingSaveAction(0, 2, true)
  assert.deepEqual(action, { label: 'Save & next', disabled: false, hasNext: true })
  const pending = saveMarking({
    save: async () => { calls.push('save'); return true },
    hasSavedMarking: () => true,
    grade: async () => { calls.push('grade'); await grade },
    advance: async () => { calls.push('advance') },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['save', 'grade'])
  finish(); await pending
  assert.deepEqual(calls, ['save', 'grade', 'advance'])
})

test('failed saves, missing feedback and failed grade requests keep the selected student', async () => {
  for (const failure of ['save', 'missing', 'grade']) {
    const calls: string[] = []
    const pending = saveMarking({
      save: async () => failure !== 'save',
      hasSavedMarking: () => failure !== 'missing',
      grade: async () => { calls.push('grade'); throw new Error('Grade request failed') },
      advance: async () => { calls.push('advance') },
    })
    if (failure === 'save') assert.equal(await pending, false)
    else await assert.rejects(pending, failure === 'missing' ? /Feedback was not placed/ : /Grade request failed/)
    assert.deepEqual(calls, failure === 'grade' ? ['grade'] : [])
  }
})

test('no student or no writable/saved feedback leaves save unavailable', () => {
  assert.equal(markingSaveAction(-1, 2, true).disabled, true)
  assert.equal(markingSaveAction(-1, 0, true).disabled, true)
  assert.equal(markingSaveAction(0, 1, false).disabled, true)
})

// Execute the component's JSX/control wiring with hooks and canvas boundaries
// stubbed. This catches the original disabled final button; it is not layout,
// browser input, recording capture or canvas-save acceptance.
test('the actual panel wires an enabled final Save to grading, with the old disable condition as countercase', async () => {
  const source = readFileSync(new URL('../src/classroom/MarkingSticky.tsx', import.meta.url), 'utf8')
  type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] }
  const calls: string[] = []
  const nav = { position: () => ({ index: 0, total: 1 }), step: async () => { calls.push('next') }, saveAndNext: async (_id: string, save: () => Promise<boolean>) => { await save() } }
  const environment = {
    element: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({ type, props: props || {}, children }),
    Fragment: Symbol('fragment'),
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useRef: () => ({ current: null }), useState: () => [false, () => {}],
    useCallback: (value: unknown) => value, useEffect: () => {},
    subscribeStickySession: () => {}, getStickySession: () => ({ status: 'idle' }),
    subscribeRecorder: () => {}, getRecorderState: () => ({}),
    hasWrappedMarking: () => true, createPortal: (value: unknown) => value,
    MarkingPencil: () => {}, MarkingAnswer: () => {}, stopEventPropagation: () => {},
    markingSaveAction, saveMarking,
    saveSticky: async () => { calls.push('save'); return true },
    classroomApi: { grade: async (assignment: string, student: string) => { calls.push(`grade:${assignment}:${student}`) } },
  }
  const render = (text: string) => {
    const file = ts.createSourceFile('MarkingSticky.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const component = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'MarkingSticky')!
    const compiled = ts.transpileModule(component.getText(file).replace(/^export /, ''), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'element', jsxFragmentFactory: 'Fragment' },
    }).outputText
    const run = new Function(...Object.keys(environment), `${compiled}; return MarkingSticky`)(...Object.values(environment))
    const tree = run({ pairs: [{ exerciseId: 'one', studentId: 'last', displayName: 'Last', assignmentId: 'assignment', navigation: nav }],
      editor: { getContainer: () => ({}) }, context: { exerciseId: 'one', navigation: nav } })
    const find = (value: unknown): Node | undefined => {
      if (!value || typeof value !== 'object' || !('children' in value)) return
      const node = value as Node
      if (node.type === 'button' && node.children.includes('Save')) return node
      for (const child of node.children.flat(Infinity)) { const found = find(child); if (found) return found }
    }
    return find(tree)!
  }
  const old = source.replace('disabled={saveAction.disabled}', 'disabled={disabled || index >= total - 1}')
  assert.notEqual(old, source, 'countercase reinstates the actual old final-student guard')
  assert.equal(render(old).props.disabled, true)
  const button = render(source)
  assert.equal(button.props.disabled, false)
  ;(button.props.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['save', 'grade:assignment:last'])
})
