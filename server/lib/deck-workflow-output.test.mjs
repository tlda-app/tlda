import test from 'node:test'
import assert from 'node:assert/strict'
import { associateFigureDescriptions } from './deck-workflow-output.mjs'

const HTML = `<!DOCTYPE html><html><body>
<div class="reveal"><div class="slides">
<section id="slide-a" class="slide level2">
<h2>Slide A</h2>
<div class="figure-description"><p><em>Two dots mark the 2020 rates.</em></p></div>
<div class="cell"><figure><img src="plot.png"></figure></div>
</section>
<section id="slide-b" class="slide level2">
<h2>Slide B</h2>
<p>Visible text stays.</p>
</section>
</div></div>
</body></html>`

test('figure descriptions leave slide layout but remain accessible without hover tips', () => {
  const out = associateFigureDescriptions(HTML)
  assert.match(out, /class="figure-description"[^>]*style="[^"]*position:\s*absolute[^"]*clip-path:\s*inset\(50%\)/, 'description is visually hidden but stays in the accessibility tree')
  assert.doesNotMatch(out, /data-tip=/, 'figure has no visible hover payload')
  assert.match(out, /Two dots mark the 2020 rates\./, 'description text is retained')
  assert.match(out, /aria-describedby="tlda-figure-description-1"/, 'aria association preserved')
  assert.match(out, /Visible text stays\./, 'unrelated slide content untouched')
})

test('decks without figure descriptions pass through unchanged', () => {
  const plain = '<html><body><div class="reveal"><div class="slides"><section><p>x</p></section></div></div></body></html>'
  assert.equal(associateFigureDescriptions(plain), plain)
})
