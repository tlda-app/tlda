import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire, registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import * as esmState from '@codemirror/state'
import * as esmLanguage from '@codemirror/language'
import * as esmMarkdown from '@codemirror/lang-markdown'
import * as esmHighlight from '@lezer/highlight'
import { r } from '@codemirror/legacy-modes/mode/r'
import { yaml } from '@codemirror/legacy-modes/mode/yaml'
import { EditorView, type DecorationSet } from '@codemirror/view'

const require = createRequire(import.meta.url)
const component = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
const styleDefinition = component.match(/const sourceHighlightStyle = (HighlightStyle\.define\(\[[\s\S]*?\]\))/)?.[1]
assert.ok(styleDefinition, 'load the actual source editor highlighting style')
type Span = { from: number; to: number; class: string }
type Window = { from: number; to: number }
const formats = [
  ['ESM', esmState, esmLanguage, esmMarkdown, esmHighlight],
  ['CommonJS', require('@codemirror/state'), require('@codemirror/language'), require('@codemirror/lang-markdown'), require('@lezer/highlight')],
] as const

// Exercise the installed package's actual private view plugin, without a DOM
// layout substitute. Its only view inputs here are state and visible ranges.
function exercise(format: typeof formats[number], source: string, ranges: Window[]) {
  const [, stateModule, language, markdown, highlight] = format
  const style = new Function('HighlightStyle', 'tags', `return ${styleDefinition}`)(language.HighlightStyle, highlight.tags)
  const extension = language.syntaxHighlighting(style)
  const chunkLanguages = {
    r: new language.LanguageSupport(language.StreamLanguage.define(r)),
    yaml: new language.LanguageSupport(language.StreamLanguage.define(yaml)),
  }
  let state = stateModule.EditorState.create({ doc: source, extensions: [markdown.markdown({
    base: markdown.markdownLanguage,
    codeLanguages: (info: string) => chunkLanguages[info.replace(/^\{/, '').split(/[\s,}]/, 1)[0].toLowerCase() as keyof typeof chunkLanguages] || null,
  }), extension] })
  assert.ok(language.ensureSyntaxTree(state, source.length, 5000), 'the complete source is parsed')
  // ensureSyntaxTree advances the parse context; the next transaction makes
  // that tree the state's current tree, which the real view plugin reads.
  state = state.update({}).state
  const tree = language.syntaxTree(state)
  assert.equal(tree.length, source.length, 'both algorithms receive the same complete tree')
  const oldSpans: Span[] = []
  let cursors = 0
  // Every highlightTree call takes one root cursor. Count actual tree work,
  // not elapsed time, so this control also fails on an unpatched install.
  const cursor = tree.cursor.bind(tree)
  tree.cursor = (...args: Parameters<typeof cursor>) => { cursors++; return cursor(...args) }
  const oldStart = performance.now()
  for (const { from, to } of ranges) highlight.highlightTree(tree, [style],
    (from: number, to: number, className: string) => oldSpans.push({ from, to, class: className }), from, to)
  const oldElapsedMs = performance.now() - oldStart
  const oldCalls = cursors
  cursors = 0
  const start = performance.now()
  const plugin = (extension[0] as any).inner.create({
    state, viewport: { from: 0, to: source.length }, visibleRanges: ranges,
  })
  const elapsedMs = performance.now() - start
  const spans: Span[] = []
  for (const it = plugin.decorations.iter(); it.value; it.next())
    spans.push({ from: it.from, to: it.to, class: it.value.spec.class })
  assert.deepEqual(spans, oldSpans, 'every emitted boundary and CSS class stays identical')
  assert.equal(oldCalls, ranges.length, 'positive control: old loop visits every range')
  assert.equal(cursors, ranges.length ? 1 : 0, 'one root traversal, even for disjoint ranges')
  return { rangeCount: ranges.length, spanCount: spans.length, oldCalls, newCalls: cursors, oldElapsedMs, elapsedMs }
}

for (const format of formats) {
  test(`${format[0]}: disjoint, adjacent, empty and clipped highlighting ranges preserve exact spans`, () => {
    const source = '# A **strong** heading\n\n- An *emphasis* and [link](https://example.org).\n\n```js\nconst value = "text"\n```\n\n<div>HTML</div>\n'
    for (const ranges of [[], [{ from: 0, to: source.length }],
      [{ from: 3, to: 7 }, { from: 7, to: 12 }, { from: 17, to: 24 }, { from: 45, to: source.length - 3 }],
      Array.from({ length: Math.floor(source.length / 3) }, (_, i) => ({ from: i * 3, to: i * 3 + 1 })),
    ]) exercise(format, source, ranges)
  })
}

// Supply a real checkout file for the bounded native acceptance run. Never
// commit private course content or silently replace it with generated text.
const sourcePath = process.env.TLDA_HIGHLIGHT_SOURCE
test('real document: Raw and Outline depths 1–4 preserve all spans in both module formats', {
  skip: !sourcePath && 'set TLDA_HIGHLIGHT_SOURCE to the real source file for this acceptance check',
}, async t => {
  registerHooks({ load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    if (url.endsWith('/src/SlidePicture.tsx')) return { format: 'module', shortCircuit: true,
      source: 'export function SlidePicture(){throw Error("Pictures are outside this highlighting check")}' }
    return next(url, context)
  } })
  const { outlineReading } = await import('../src/shapes/source-editor-reading')
  const { depthFoldRanges, quartoCodeFolding } = await import('../src/shapes/source-editor-fold')
  const source = readFileSync(sourcePath!, 'utf8')
  const reading = outlineReading({ project: 'test', file: 'deck.qmd', pictures: false, notes: false, macros: {}, jump: () => {} })
  let base = esmState.EditorState.create({ doc: source, extensions: [esmMarkdown.markdown(), quartoCodeFolding(), reading] })
  const rows = base.field((reading as any[])[0]).source.rows as Map<number, { kind: string }>
  const firstBeat = [...rows].find(([, row]) => row.kind === 'beat')
  assert.ok(firstBeat, 'real source contains a readable bullet')
  const anchor = base.doc.line(firstBeat[0]).from + 2
  base = base.update({ selection: { anchor } }).state
  if (process.env.TLDA_HIGHLIGHT_RANGES) {
    const captured = JSON.parse(readFileSync(process.env.TLDA_HIGHLIGHT_RANGES, 'utf8'))
    // Start with the highest-range live case so the unpatched counterfactual
    // fails at the actual 206-call workload, before the smaller depth cases.
    for (const view of captured.depths.toReversed()) for (const format of formats)
      t.diagnostic(JSON.stringify({ format: format[0], capturedDepth: view.depth, ...exercise(format, source, view.ranges) }))
  }
  for (const depth of [0, 1, 2, 3, 4] as const) {
    let ranges: Window[] = [{ from: 0, to: source.length }]
    if (depth) {
      esmLanguage.ensureSyntaxTree(base, base.doc.length, 5000)
      const state = base.update({ effects: depthFoldRanges(base, depth, { separateNotes: true, showNotes: false })
        .ranges.map(range => esmLanguage.foldEffect.of(range)) }).state
      // This is CodeMirror ViewState.computeVisibleRanges' own RangeSet call,
      // with the full-source viewport observed in the real Outline session.
      const decorations = state.facet(EditorView.decorations).filter(d => typeof d !== 'function') as DecorationSet[]
      ranges = []
      esmState.RangeSet.spans(decorations, 0, source.length, {
        span(from, to) { ranges.push({ from, to }) }, point() {},
      }, 20)
    }
    for (const format of formats) t.diagnostic(JSON.stringify({ format: format[0], depth: depth || 'Raw',
      sourceCharacters: source.length, ...exercise(format, source, ranges) }))
  }
})
