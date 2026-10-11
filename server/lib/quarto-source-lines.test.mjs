import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { injectQuartoSourceLines, stampQuartoSourceLines } from './quarto-source-lines.mjs'

// Render-side source lines for quarto HTML.
//
// The editor coupling (FleetSourceEditorShape + htmlSourceAnchors) follows
// `data-source-line` anchors, and tlda's markdown renderer emits them — but
// stock quarto HTML carries none, so qmd coupling degraded to a no-op. This
// module stamps them at render time: sentinel comments injected into a copy
// of the qmd source (never the person's file), rendered once by quarto, then
// transferred onto blocks and stripped. These tests pin the contract: exact
// line numbers on 1:1 blocks, skips where injection would alter parsing, and
// a stamped page that matches its clean twin modulo the markers.

const SNACK = `# Snack

A paragraph here.

\`\`\`python
x = 1
\`\`\`
`

test('atx headings and plain paragraphs take trailing markers', () => {
  const { text, markers } = injectQuartoSourceLines(SNACK)
  assert.deepEqual(markers.map(m => m.line), [1, 3, 5])
  assert.match(text, /^# Snack <!--tlda:1-->$/m)
  assert.match(text, /^A paragraph here\. <!--tlda:3-->$/m)
})

test('front matter is never touched', () => {
  const src = `---\ntitle: Snack\nformat: html\n---\n\n# Snack\n`
  const { text, markers } = injectQuartoSourceLines(src)
  assert.deepEqual(markers.map(m => m.line), [6])
  assert.ok(!text.includes('tlda:1') && !text.includes('tlda:2'))
})

test('fences take an own-line marker before the block, never inside it', () => {
  const { text, markers } = injectQuartoSourceLines(SNACK)
  assert.ok(markers.some(m => m.line === 5 && m.mode === 'own-line'))
  const lines = text.split('\n')
  const fence = lines.findIndex(l => l.startsWith('```'))
  assert.equal(lines[fence - 1], '<!--tlda:5-->')
  assert.ok(!lines.slice(fence, fence + 3).some(l => l.includes('tlda:')))
})

test('tight lists, setext, tables and div fences are skipped', () => {
  const src = `# T\n\n- alpha\n- beta\n\nSetext\n======\n\n| a |\n|---|\n| 1 |\n\n::: {.callout-note}\nBody.\n:::\n`
  const { text, markers } = injectQuartoSourceLines(src)
  // Only the ATX heading marks: the tight items are hidden, the setext
  // title spans two lines, the table rows have no 1:1 block, and the whole
  // `:::` div region (fences and body together) parses as one paragraph
  // token, so div interiors stay unmarked in v1.
  assert.deepEqual(markers.map(m => m.line), [1])
  assert.ok(!text.includes('tlda:14'))
})

test('nested fences are skipped; only top-level fences mark', () => {
  const src = `# T\n\n- item\n\n  \`\`\`python\n  x = 1\n  \`\`\`\n\n\`\`\`python\ny = 2\n\`\`\`\n`
  const { markers } = injectQuartoSourceLines(src)
  // The loose `- item` paragraph marks trailing; the nested fence is skipped.
  assert.deepEqual(markers.map(m => m.line), [1, 3, 9])
})

test('injection is idempotent: a killed render cannot double-mark', () => {
  const first = injectQuartoSourceLines(SNACK)
  const second = injectQuartoSourceLines(first.text)
  assert.equal(second.text, first.text)
  assert.deepEqual(second.markers, first.markers)
})

test('crlf sources mark the same lines with no carriage residue', () => {
  const { text, markers } = injectQuartoSourceLines('# T\r\n\r\nPara here.\r\n')
  assert.deepEqual(markers.map(m => m.line), [1, 3])
  assert.ok(!text.includes('\r'))
  assert.match(text, /^Para here\. <!--tlda:3-->$/m)
})

test('stamp transfers sentinels onto blocks and leaves no residue', () => {
  const marked = readFileSync(new URL('./fixtures/quarto-marked-snack.html', import.meta.url), 'utf8')
  const { html, stamped } = stampQuartoSourceLines(marked)
  // h1 <- inline sentinel, p <- inline sentinel, code scaffold div <-
  // standalone sentinel ahead of the fence.
  assert.equal(stamped, 3)
  assert.deepEqual([...html.matchAll(/data-source-line="(\d+)"/g)].map(m => m[1]), ['1', '3', '5'])
  assert.ok(!html.includes('tlda:'), 'sentinel comments must be fully stripped')
})

test('own-line sentinel ahead of bare media output stamps the media, not the next heading', () => {
  // F1: an R plot renders as a lone <img> with no block wrapper. The cell's
  // own-line sentinel must land on that img; resolving past it stamps the
  // following slide's h2 (a false anchor) and costs the true heading line
  // its first-wins stamp. Measured on a reveal deck (lines 15/20).
  const html = `<!doctype html><html><body><div class="slides">`
    + `<section><h2>A plot <!--tlda:13--></h2><!--tlda:15-->`
    + `<img data-src="deck_files/figure-revealjs/plot-1.png"></section>`
    + `<section><h2>Third slide <!--tlda:20--></h2></section>`
    + `</div></body></html>`
  const { html: out, stamped, unstamped } = stampQuartoSourceLines(html)
  assert.equal(unstamped, 0)
  assert.equal(stamped, 3)
  assert.match(out, /<img[^>]*data-source-line="15"/)
  assert.match(out, /<h2[^>]*data-source-line="20">Third slide<\/h2>/)
  assert.ok(!out.includes('tlda:'), 'sentinel comments must be fully stripped')
})

test('stamp output matches the clean quarto render modulo markers', () => {
  const marked = readFileSync(new URL('./fixtures/quarto-marked-snack.html', import.meta.url), 'utf8')
  const clean = readFileSync(new URL('./fixtures/quarto-clean-snack.html', import.meta.url), 'utf8')
  const { html } = stampQuartoSourceLines(marked)
  const sig = (h) => signatureOf(h)
  assert.equal(sig(html), sig(clean))
})

function signatureOf(html) {
  // Scope to the document body: quarto embeds the input filename in <title>
  // and other chrome, which legitimately differs between the twins.
  const main = html.match(/<main[^>]*>([\s\S]*)<\/main>/)?.[1] ?? html
  const tags = [...main.matchAll(/<(h1|h2|h3|p|pre|li|ul|ol|table|thead|tbody|tr|td|th|blockquote|div|section|header|footer|figure|figcaption)(\s[^>]*)?>|<\/(h1|h2|h3|p|pre|li|ul|ol|table|thead|tbody|tr|td|th|blockquote|div|section|header|footer|figure|figcaption)>/g)]
    .map(m => m[0].replace(/\sdata-source-line="\d+"/g, ''))
  const texts = [...main.replace(/<[^>]+>/g, '\n').split('\n')].map(t => t.replace(/\s+/g, ' ')).filter(t => t.trim())
  return JSON.stringify({ tags, texts })
}

// A block that comes from an INCLUDED file says which file and line it came
// from. The root's `data-source-line` keeps meaning "a line of the root", so a
// reader that predates `data-source-inc` sees an included block as unstamped
// rather than mistaking another file's line number for a root line.

test('an included file marks with its own file in the marker', () => {
  const { text, markers } = injectQuartoSourceLines(SNACK, { file: 'chapters/part2.qmd' })
  assert.deepEqual(markers.map(m => m.line), [1, 3, 5])
  assert.match(text, /^# Snack <!--tlda-inc:chapters%2Fpart2\.qmd:1-->$/m)
  assert.ok(!/<!--tlda:\d+-->/.test(text), 'no root-form marker in an included file')
})

test('injecting an include is idempotent and drops stale markers of either form', () => {
  const first = injectQuartoSourceLines(SNACK, { file: 'part2.qmd' })
  const again = injectQuartoSourceLines(first.text, { file: 'part2.qmd' })
  assert.equal(again.text, first.text)
  const stale = injectQuartoSourceLines(`# T <!--tlda:9-->\n\nPara <!--tlda-inc:old.qmd:4-->\n`, { file: 'part2.qmd' })
  assert.ok(!/tlda:9|old\.qmd/.test(stale.text))
})

test('stamp puts an include marker on its block as data-source-inc and strips it', () => {
  const html = `<!doctype html><html><body><main>`
    + `<h2>Root <!--tlda:12--></h2>`
    + `<p>From part2 <!--tlda-inc:chapters%2Fpart2.qmd:34--></p>`
    + `</main></body></html>`
  const { html: out, stamped, unstamped } = stampQuartoSourceLines(html)
  assert.equal(stamped, 2)
  assert.equal(unstamped, 0)
  assert.match(out, /<h2[^>]*data-source-line="12"/)
  assert.match(out, /<p[^>]*data-source-inc="chapters\/part2\.qmd:34"/)
  assert.ok(!/<p[^>]*data-source-line/.test(out), 'an included block never carries the root attribute')
  assert.ok(!out.includes('tlda'), 'sentinel comments must be fully stripped')
})

test('a file name with spaces and punctuation survives the round trip', () => {
  const { text } = injectQuartoSourceLines('# T\n', { file: 'shared/a b (1).qmd' })
  const marker = text.match(/<!--(tlda-inc:[^>]*?)-->/)[1]
  const { html } = stampQuartoSourceLines(`<html><body><h1>T <!--${marker}--></h1></body></html>`)
  assert.match(html, /data-source-inc="shared\/a b \(1\)\.qmd:1"/)
})

test('the first marker wins across both kinds, and the root form is unchanged', () => {
  const html = `<html><body><p>x <!--tlda-inc:a.qmd:2--> <!--tlda:7--></p></body></html>`
  const { html: out, stamped, unstamped } = stampQuartoSourceLines(html)
  assert.equal(stamped, 1)
  assert.equal(unstamped, 1)
  assert.match(out, /data-source-inc="a\.qmd:2"/)
  assert.ok(!/data-source-line/.test(out))
})

test('an include marker ahead of a cell that rendered nothing does not claim the next block', () => {
  // The hidden cell's own-line marker (line 5) is followed by a heading that
  // carries its own marker (line 9). The heading is line 9's to stamp.
  const html = `<html><body><main>`
    + `<!--tlda-inc:part2.qmd:5-->`
    + `<h2>Next section <!--tlda-inc:part2.qmd:9--></h2>`
    + `</main></body></html>`
  const { html: out, stamped, unstamped } = stampQuartoSourceLines(html)
  assert.equal(stamped, 1)
  assert.equal(unstamped, 1)
  assert.match(out, /<h2[^>]*data-source-inc="part2\.qmd:9"/)
  assert.ok(!/part2\.qmd:5/.test(out))
})

test('the root form keeps its existing behaviour for the same shape', () => {
  const html = `<html><body><main>`
    + `<!--tlda:5-->`
    + `<h2>Next section <!--tlda:9--></h2>`
    + `</main></body></html>`
  const { html: out } = stampQuartoSourceLines(html)
  // Unchanged on purpose: stored annotations are anchored to the line this stamps today.
  assert.match(out, /<h2[^>]*data-source-line="5"/)
})
