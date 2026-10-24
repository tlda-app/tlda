import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const root = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')
// Undo only the recording-document carrier in memory for the countercase;
// do not depend on which revision happens to be checked out when tests run.
const before = (current: string) => {
  const previous = current.replace('startSticky(pair.solutionsDocKey,', 'startSticky(projectName,')
  assert.notEqual(previous, current, 'the countercase must actually undo the recording-document fix')
  return previous
}
const parse = (source: string) => ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const compile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText

function selectedPair(solutionsDocKey: string) {
  const source = parse(read('src/classroom/useSolutionChapterMarking.ts'))
  let update = ''
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'setActivePairs'
      && ts.isArrowFunction(node.arguments[0])) update = node.arguments[0].getText(source)
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(update, 'the actual answer-selection carrier must exist')
  const select = new Function('exerciseId', 'answer', 'wrapper', 'markup', 'frameDocument', 'assignment', 'solutionsDocKey', 'navigation',
    compile(`return (${update})`))('exr-table', { studentId: 'existing-fake', displayName: 'Existing fake', contentRef: 'submitted-paper' },
    {}, '<p>answer</p>', {}, { id: 'assignment-four' }, solutionsDocKey, undefined)
  return select([])[0]
}

// Execute the actual writable-marking callback, replacing only its session
// boundary. This is a namespace diagnostic, not rendered marking-UI proof.
function startThroughCurrentCallback(stickySource: string, previewProject: string, solutionsDocKey: string, status = 'idle') {
  const parsed = parse(stickySource)
  const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node)
    && node.name?.text === 'marksOf').map(node => node.getText(parsed)).join('\n')
    .replace(/export /g, '')
  const calls: Array<{ doc: string; options: { inMine: boolean; marks: { assignmentId: string; problemId: string; studentId: string } } }> = []
  let callback = ''
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === 'openWriting') callback = node.initializer!.getText(parsed)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(callback, 'the writable-marking callback must exist')
  const openWriting = new Function('startSticky', 'getStickySession', 'setStickySession', 'editor', 'projectName',
    compile(`${functions}; return (${callback})`))(
    async (doc: string, options: typeof calls[number]['options']) => { calls.push({ doc, options }) },
    () => ({ status }), () => { throw new Error('No warning was supplied') }, {}, previewProject,
  )
  openWriting(selectedPair(solutionsDocKey), [], null)
  assert.equal(calls.length, status === 'idle' ? 1 : 0)
  return calls[0]
}

test('a files preview records under its assignment solutions document; the preimage detects the wrong project', () => {
  const source = read('src/classroom/MarkingSticky.tsx')
  const old = startThroughCurrentCallback(before(source), 'preview-book', 'course-solutions')
  assert.equal(old.doc, 'preview-book', 'countercase actually reaches the old wrong recording namespace')
  const current = startThroughCurrentCallback(source, 'preview-book', 'course-solutions')
  assert.equal(current.doc, 'course-solutions')
  assert.equal(current.options.inMine, true)
  assert.equal(current.options.record, false, 'opening marking must not request recording')
  assert.deepEqual(current.options.marks, { assignmentId: 'assignment-four', studentId: 'existing-fake', problemId: 'ans-exr-table', studentName: 'Existing fake' })
})

test('the ordinary same-document path keeps its recording document', () => {
  const source = read('src/classroom/MarkingSticky.tsx')
  for (const candidate of [before(source), source]) {
    const current = startThroughCurrentCallback(candidate, 'course-solutions', 'course-solutions')
    assert.equal(current.doc, 'course-solutions')
  }
})

test('opening marking does not replace an already active take', () => {
  for (const status of ['writing', 'starting', 'recording', 'wrapping']) {
    assert.equal(startThroughCurrentCallback(read('src/classroom/MarkingSticky.tsx'), 'preview-book', 'course-solutions', status), undefined)
  }
})

test('missing assignment recording identity raises the named error before marking is enabled', () => {
  const source = read('src/classroom/useSolutionChapterMarking.ts')
  const parsed = parse(source)
  let guard: ts.IfStatement | undefined
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.thenStatement.getText(parsed).includes('has no solutions document for recording marked work')) guard = node
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(guard)
  assert.ok(guard.getStart(parsed) < source.indexOf('enableMarkingSelection(true)'))
  const check = new Function('assignment', 'solutionsDocKey', compile(guard.getText(parsed)))
  for (const missing of [undefined, '', ' ']) {
    assert.throws(() => check({ id: 'assignment-four' }, missing), /assignment assignment-four has no solutions document/)
  }
  assert.doesNotThrow(() => check({ id: 'assignment-four' }, 'course-solutions'))
})
