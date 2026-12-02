import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { clauseBreaks } from '../../../shared/tex-outline-parser.mjs'

const splitter = fileURLToPath(new URL('./clause-split.py', import.meta.url))

function splitParagraphs(paragraphs) {
  return new Promise((resolve, reject) => {
    const child = execFile('python3', [splitter, '--batch'], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(Object.assign(error, { status: 503 }))
      try { resolve(JSON.parse(stdout)) } catch (err) { reject(err) }
    })
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(JSON.stringify(paragraphs))
  })
}

// The TeX parser owns sentence and protected-token boundaries. spaCy proposes
// subdivisions of those sentences in one pass over the requested region.
export async function addTexOutlineClauses(source, root) {
  const paragraphs = []
  function collect(node) {
    if (node.kind !== 'paragraph') node.children.forEach(collect)
    else if (node.children.some(unit => unit.kind === 'sentence' && !unit.opaque)) paragraphs.push(node)
  }
  collect(root)
  if (!paragraphs.length) return root
  const texts = paragraphs.map(p => source.slice(p.children[0].start, p.end))
  const splits = await splitParagraphs(texts)
  if (splits.length !== texts.length) throw new Error('Clause splitter returned a different number of paragraphs')
  paragraphs.forEach((p, i) => {
    const units = [p.children[0].start]
    for (const ch of texts[i]) units.push(units.at(-1) + ch.length)
    const starts = splits[i].flat().map(([start, end]) => {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end >= units.length) {
        throw new Error('Clause splitter returned invalid offsets for paragraph ' + p.id)
      }
      return units[start]
    })
    let index = 0
    for (const unit of p.children) {
      while (index < starts.length && starts[index] <= unit.start) index++
      const first = index
      while (index < starts.length && starts[index] < unit.end) index++
      if (first === index || unit.kind !== 'sentence' || unit.opaque) continue
      const raw = source.slice(unit.start, unit.end)
      const safe = clauseBreaks(raw)
      const bounds = starts.slice(first, index).filter(pos => safe.has(pos - unit.start))
      if (!bounds.length) continue
      bounds.unshift(unit.start)
      unit.clauses = bounds.map((start, j) => {
        const end = j + 1 === bounds.length ? unit.end : start + source.slice(start, bounds[j + 1]).trimEnd().length
        return { start, end, id: unit.id + ':c' + (j + 1), notes: unit.notes.filter(n => n.start >= start && n.end <= end) }
      })
    }
  })
  return root
}
