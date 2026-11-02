import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { assertNoWalkthrough, readWalkthroughs, stripWalkthroughs } from '../../shared/deck-workflow.mjs'

/** The caller owns a disposable build tree. Originals stay in memory. */
export function prepareWalkthroughRender(projectDir, root) {
  const originals = []
  const payloads = []
  try {
    const files = scanMarkdownDependencyClosure(root, projectDir, { includeNavigationLinks: false }).files
    for (const file of files.filter(file => /\.(?:qmd|md|rmd|markdown)$/i.test(file))) {
      const path = join(projectDir, file)
      const source = readFileSync(path, 'utf8')
      if (!/working-spec|Verbatim working spec, Skip to candy-writer, chat#9801268/.test(source)) continue
      const parsed = readWalkthroughs(source)
      if (parsed.errors.length) throw new Error(parsed.errors.join('; '))
      const stripped = stripWalkthroughs(source)
      payloads.push(...parsed.blocks.map(block => block.text).filter(text => !stripped.includes(text)))
      for (const match of source.matchAll(/<!--\s*Verbatim working spec, Skip to candy-writer, chat#9801268[^\n]*:\r?\n([\s\S]*?)-->/g)) {
        const text = match[1].replace(/\r?\n$/, '')
        if (text && !stripped.includes(text)) payloads.push(text)
      }
      if (stripped !== source) { originals.push([path, source]); writeFileSync(path, stripped) }
    }
  } catch (error) {
    for (const [path, source] of originals) writeFileSync(path, source)
    throw error
  }
  return { payloads, restore: () => { for (const [path, source] of originals) writeFileSync(path, source) } }
}

/** Associate the existing description with the whole realized figure/sequence.
 * Patch opening tags only: do not serialize or restyle unrelated authored HTML.
 * Descriptions leave slide layout (Skip: plot descriptions as tooltips, not
 * visible slide text) and ride on their figures as data-tip payloads for the
 * deck extension's existing hover script, in its unpadded base64url encoding.
 */
export function associateFigureDescriptions(html) {
  if (!html.includes('figure-description')) return html
  const dom = new JSDOM(html, { includeNodeLocations: true })
  try {
    const patches = []
    const attributes = new Map()
    const setAttribute = (node, name, value) => {
      if (!attributes.has(node)) attributes.set(node, new Map())
      attributes.get(node).set(name, value)
    }
    const groups = new Map()
    const descriptions = dom.window.document.querySelectorAll('.reveal .slides section .figure-description')
    for (const [index, description] of [...descriptions].entries()) {
      const slide = description.closest('section')
      const id = description.id || `tlda-figure-description-${index + 1}`
      if (!description.id) setAttribute(description, 'id', id)
      // Visually hidden, not display:none: the description is the figures'
      // screen-reader text (aria-describedby target), so it stays in the
      // accessibility tree while taking no slide layout space.
      const style = description.getAttribute('style') || ''
      const hidden = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap'
      setAttribute(description, 'style', style ? `${style.replace(/;?\s*$/, ';')}${hidden}` : hidden)
      if (!groups.has(slide)) groups.set(slide, [])
      groups.get(slide).push({ id, node: description })
    }
    for (const [slide, descriptions] of groups) {
      const candidates = [...slide.querySelectorAll('figure, .r-stack, img, svg, canvas, video')]
        .filter(node => !descriptions.some(description => description.node.contains(node)) && node.closest('section') === slide)
      const tipText = descriptions.map(d => (d.node.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n')
      for (const figure of candidates.filter(node => !candidates.some(parent => parent !== node && parent.contains(node)))) {
        const ids = new Set((figure.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean))
        descriptions.forEach(description => ids.add(description.id))
        setAttribute(figure, 'aria-describedby', [...ids].join(' '))
        if (tipText && !figure.hasAttribute('data-tip')) {
          setAttribute(figure, 'data-tip', Buffer.from(tipText, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''))
        }
        if (figure.classList.contains('r-stack') && !figure.hasAttribute('role')) setAttribute(figure, 'role', 'figure')
      }
    }
    for (const [node, changes] of attributes) {
      const tag = dom.nodeLocation(node)?.startTag
      if (!tag) continue
      let text = html.slice(tag.startOffset, tag.endOffset)
      for (const [name, value] of changes) {
        const escaped = value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
        const attribute = new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i')
        const replacement = ` ${name}="${escaped}"`
        text = attribute.test(text) ? text.replace(attribute, replacement) : text.replace(/\s*\/?>$/, ending => replacement + ending)
      }
      patches.push({ from: tag.startOffset, to: tag.endOffset, text })
    }
    return patches.sort((a, b) => b.from - a.from).reduce((result, patch) => result.slice(0, patch.from) + patch.text + result.slice(patch.to), html)
  } finally { dom.window.close() }
}

export function finishDeckWorkflowOutput(outputPath, payloads = []) {
  const html = readFileSync(outputPath, 'utf8')
  assertNoWalkthrough(html, payloads)
  const associated = associateFigureDescriptions(html)
  if (associated !== html) writeFileSync(outputPath, associated)
}
