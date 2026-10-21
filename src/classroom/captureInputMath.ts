import { browserAdaptor } from 'mathjax-full/js/adaptors/browserAdaptor.js'
import { HTMLHandler } from 'mathjax-full/js/handlers/html/HTMLHandler.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'
import { CHTML } from 'mathjax-full/js/output/chtml.js'

// Match Quarto's MathJax 3 content runtime. Vite owns every font; submitted
// scripts and configuration are never executed in the application or layout.
const fonts = import.meta.glob('/node_modules/mathjax-full/es5/output/chtml/fonts/woff-v2/*.woff', {
  eager: true, query: '?url', import: 'default',
}) as Record<string, string>
const FONT_BASE = 'https://mathjax-fonts.invalid/'

export async function prepareCaptureMath(doc: Document, signal: AbortSignal, dataUri: (blob: Blob) => Promise<string>) {
  const pending = [...doc.querySelectorAll<HTMLElement>('.math')].filter(node => node.textContent?.trim()
    && !node.querySelector('mjx-container,.MathJax,.katex,svg'))
  const stats = { mathCount: pending.length, fontBytes: 0, fontResources: 0 }
  if (!pending.length) return stats
  const host = doc.defaultView
  if (!host) throw new Error('The submitted math layout closed.')
  const adaptor = browserAdaptor()
  adaptor.window = host as typeof adaptor.window
  const tex = new TeX<HTMLElement, Text, Document>({
    packages: AllPackages.filter(name => !['html', 'action', 'noerrors', 'noundefined'].includes(name)),
    tags: 'ams', formatError: (_jax: unknown, error: Error) => { throw error },
  })
  const output = new CHTML<HTMLElement, Text, Document>({ fontURL: FONT_BASE.slice(0, -1) })
  const rendered = new HTMLHandler<HTMLElement, Text, Document>(adaptor).create(doc, { InputJax: tex, OutputJax: output })
  for (const node of pending) {
    signal.throwIfAborted()
    const source = node.textContent!.trim().replace(node.classList.contains('display') ? /^\\\[([\s\S]*)\\\]$/ : /^\\\(([\s\S]*)\\\)$/, '$1')
    const em = parseFloat(host.getComputedStyle(node).fontSize) || 16
    const measure = doc.createElement('span')
    measure.style.cssText = 'display:inline-block;width:60ex;height:0;visibility:hidden'
    node.append(measure)
    const ex = measure.getBoundingClientRect().width / 60 || em / 2
    measure.remove()
    node.replaceChildren(rendered.convert(source, { display: node.classList.contains('display'), em, ex, containerWidth: node.parentElement?.clientWidth || doc.documentElement.clientWidth }))
  }
  const style = output.styleSheet(rendered)
  let css = style.textContent || ''
  for (const url of new Set([...css.matchAll(/https:\/\/mathjax-fonts\.invalid\/([\w-]+\.woff)/g)].map(match => match[0]))) {
    const name = url.slice(FONT_BASE.length)
    const entry = Object.entries(fonts).find(([path]) => path.endsWith('/' + name))
    if (!entry) throw new Error(`The app's MathJax font ${name} is missing.`)
    const response = await fetch(entry[1], { credentials: 'omit', signal })
    if (!response.ok) throw new Error(`The app's MathJax font ${name} returned HTTP ${response.status}.`)
    const blob = await response.blob()
    stats.fontBytes += blob.size; stats.fontResources++
    css = css.replaceAll(url, await dataUri(blob))
  }
  if (css.includes(FONT_BASE)) throw new Error('The app could not carry every MathJax font.')
  style.textContent = css
  doc.head.append(style)
  void doc.documentElement.offsetWidth
  await doc.fonts.ready
  signal.throwIfAborted()
  if (doc.querySelector('mjx-merror,.mjx-merror,.katex-error')) throw new Error('Submitted page mathematics did not render.')
  return stats
}
