import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const root = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')
// Undo only the recording-document carrier in memory for the countercase;
// do not depend on which revision happens to be checked out when tests run.
const before = (path: string) => {
  const current = read(path)
  const previous = path.endsWith('MarkingSticky.tsx')
    ? current.replace('beginMarkingSticky(pick: MarkingPick)', 'beginMarkingSticky(projectName: string, pick: MarkingPick)')
      .replace('startSticky(pick.solutionsDocKey,', 'startSticky(projectName,')
    : current.replace('useSolutionChapterMarking(document, editorMounted, beginMarkingSticky)', 'useSolutionChapterMarking(document, editorMounted, pick => beginMarkingSticky(projectName, pick))')
  assert.notEqual(previous, current, 'the countercase must actually undo the recording-document fix')
  return previous
}
const parse = (source: string) => ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const compile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText

// Execute the actual entry and its actual SvgDocument callback, with only the
// recording start boundary replaced. No React canvas or substitute UI mounts.
function startThroughCurrentCallback(stickySource: string, documentSource: string, previewProject: string, solutionsDocKey: string) {
  const parsed = parse(stickySource)
  const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['marksOf', 'beginMarkingSticky'].includes(node.name?.text ?? '')).map(node => node.getText(parsed)).join('\n')
    .replace(/export /g, '')
  const calls: Array<{ doc: string; options: { inMine: boolean; marks: { assignmentId: string; problemId: string; studentId: string } } }> = []
  const begin = new Function('startSticky', `${compile(functions)}; return beginMarkingSticky`)(
    (doc: string, options: typeof calls[number]['options']) => { calls.push({ doc, options }) },
  )
  const document = parse(documentSource)
  let callback = ''
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(document) === 'useSolutionChapterMarking') callback = node.arguments[2].getText(document)
    ts.forEachChild(node, visit)
  }
  visit(document)
  assert.ok(callback, 'the real caller must supply the marking callback')
  const onPick = new Function('beginMarkingSticky', 'projectName', `return (${callback})`)(begin, previewProject)
  onPick({ solutionsDocKey, assignmentId: 'assignment-four', exerciseId: 'exr-table', studentId: 'existing-fake', displayName: 'Existing fake' })
  assert.equal(calls.length, 1)
  return calls[0]
}

test('a files preview records under its assignment solutions document; the preimage detects the wrong project', () => {
  const old = startThroughCurrentCallback(before('src/classroom/MarkingSticky.tsx'), before('src/SvgDocument.tsx'), 'preview-book', 'course-solutions')
  assert.equal(old.doc, 'preview-book', 'countercase actually reaches the old wrong recording namespace')
  const current = startThroughCurrentCallback(read('src/classroom/MarkingSticky.tsx'), read('src/SvgDocument.tsx'), 'preview-book', 'course-solutions')
  assert.equal(current.doc, 'course-solutions')
  assert.equal(current.options.inMine, true)
  assert.deepEqual(current.options.marks, { assignmentId: 'assignment-four', studentId: 'existing-fake', problemId: 'ans-exr-table', studentName: 'Existing fake' })
})

test('the ordinary same-document path keeps its recording document', () => {
  for (const source of [before, read]) {
    const current = startThroughCurrentCallback(source('src/classroom/MarkingSticky.tsx'), source('src/SvgDocument.tsx'), 'course-solutions', 'course-solutions')
    assert.equal(current.doc, 'course-solutions')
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
