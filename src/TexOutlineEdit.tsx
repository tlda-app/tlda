import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Compartment, EditorState, RangeSetBuilder, StateField, type Text } from '@codemirror/state'
import { foldGutter, foldKeymap, foldService } from '@codemirror/language'
import { Decoration, EditorView, hoverTooltip, keymap } from '@codemirror/view'
import { createOutlineEditor } from './deckOutlineCodeMirror'
import { getVimMode, subscribeVimMode } from './vimMode'

const token = / \{#([\w:-]+)(?: \.(?:lead|locked))*\}$/
type Frame = { start: number; level: number; env?: string }

function indexRows(doc: Text) {
  const folds = new Map<number, { from: number; to: number }>()
  const styles = new RangeSetBuilder<Decoration>()
  const stack: Frame[] = []
  let end = 0
  function finish(to: number) {
    const { start } = stack.pop()!
    const from = doc.lineAt(start).to
    if (to > from) folds.set(start, { from, to })
  }
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i)
    const { text } = line
    if (!text.trim()) continue
    if (/^ +\| /.test(text)) { end = line.to; continue }
    const close = /^<!-- end #(\w+) -->$/.exec(text)
    if (close && stack.some(f => f.env === close[1])) {
      while (stack.at(-1)?.env !== close[1]) finish(end)
      finish(line.to)
    } else {
      const row = /^( *)(#{1,4}|-) /.exec(text)
      if (!row) continue
      const heading = row[2] !== '-'
      const level = heading ? row[2].length : 5 + row[1].length / 2
      const env = heading && /^#### \\begin\s*\{/.test(text) ? token.exec(text)?.[1] : undefined
      while (stack.length && stack.at(-1)!.level >= level && !stack.at(-1)!.env && !env) finish(end)
      if (env) while (stack.length && stack.at(-1)!.level >= 5) finish(end)
      stack.push({ start: line.from, level, env })
      const lead = token.exec(text)?.[0].includes(' .lead')
      const cls = heading ? 'heading' : level === 5 ? lead ? 'lead' : 'handle' : 'child'
      styles.add(line.from, line.from, Decoration.line({ class: 'tex-outline-' + cls }))
    }
    end = line.to
  }
  while (stack.length) finish(end)
  return { folds, styles: styles.finish() }
}

const rowIndex = StateField.define({
  create: state => indexRows(state.doc),
  update: (index, tr) => tr.docChanged ? indexRows(tr.newDoc) : index,
  provide: field => EditorView.decorations.from(field, index => index.styles),
})

export interface TexOutlineSnapshot {
  body: string
  source: string
  spans: Record<string, [number, number]>
  sections: Array<{ value: string; rank: number; title: string }>
  meta: { project: string; file: string; expectedRevision: string; section: string | null; depth: number; lock: 'moves' | 'none' }
}

export function TexOutlineEdit({ snapshot, draft, onChange, readOnly }: {
  snapshot: TexOutlineSnapshot; draft: string; onChange: (value: string) => void; readOnly: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const editing = useRef(new Compartment())
  const body = useRef(draft)
  body.current = draft
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  useEffect(() => {
    const editor = createOutlineEditor(host.current!, {
      doc: body.current, useVim, onChange,
      extensions: [
        editing.current.of([]),
        rowIndex,
        foldService.of((state, from) => state.field(rowIndex).folds.get(from) ?? null),
        foldGutter(), keymap.of(foldKeymap),
        EditorView.contentAttributes.of({ 'aria-label': 'Editable TeX outline' }),
        hoverTooltip((v, pos) => {
          let line = v.state.doc.lineAt(pos)
          while (line.number > 1 && /^ +\| /.test(line.text)) line = v.state.doc.line(line.number - 1)
          const id = token.exec(line.text)?.[1]
          if (!id || !Object.hasOwn(snapshot.spans, id)) return null
          const span = snapshot.spans[id]
          return { pos, create: () => {
            const dom = document.createElement('pre')
            dom.className = 'tex-outline-raw'
            dom.textContent = snapshot.source.slice(...span)
            return { dom }
          } }
        }),
      ],
    })
    view.current = editor
    return () => { view.current = null; editor.destroy() }
  }, [snapshot, useVim, onChange])
  useEffect(() => {
    view.current?.dispatch({ effects: editing.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]) })
  }, [readOnly, snapshot, useVim])
  useEffect(() => {
    const v = view.current
    if (v && v.state.doc.toString() !== draft) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: draft } })
  }, [draft])
  return <div className="tex-outline-editor" ref={host} />
}
