import test from 'node:test'
import assert from 'node:assert/strict'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'

/**
 * R2: KaTeX everywhere, no MathJax. The injector used to carry a MathJax v3
 * config (MATHJAX_CONFIG) plus a RevealMath v2/v3 fixup, and injected them
 * into every served page that loaded MathJax. Served HTML now comes from
 * project builds that already carry the KaTeX macro header, so the injector
 * emits nothing math-related at all.
 *
 * The doc-health beacon keeps watching `mjx-merror`/`mjx-container` as a
 * tripwire (a non-KaTeX render slipping through must read as broken, not as
 * healthy), but the literal `mathjax` appears nowhere in served bytes.
 */

const CLEAN_DECK = `<html><head></head><body class="quarto-light">
<div class="reveal"><div class="slides"><section>deck</section></div></div>
</body></html>`

const CLEAN_CHAPTER = `<html><head></head><body><main><p>chapter</p></main></body></html>`

// Yesterday's trigger inputs: a page that still loads MathJax must pass
// through without the injector adding any MathJax of its own.
const DECK_WITH_MATHJAX = `<html><head></head><body class="quarto-light">
<script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
<script>Reveal.initialize({ plugins: [RevealMath], math: { mathjax: 'x' } })</script>
<div class="reveal"><div class="slides"><section>deck</section></div></div>
</body></html>`

const CHAPTER_WITH_MATHJAX = `<html><head></head><body><main>
<script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
<p>chapter</p>
</main></body></html>`

for (const [name, fn, clean, dirty] of [
  ['injectSlidesBridge', injectSlidesBridge, CLEAN_DECK, DECK_WITH_MATHJAX],
  ['injectBridge', injectBridge, CLEAN_CHAPTER, CHAPTER_WITH_MATHJAX],
]) {
  test(`${name} emits zero mathjax for clean input`, () => {
    assert.doesNotMatch(fn(clean), /mathjax/i)
  })

  test(`${name} adds no MathJax of its own to input that still loads it`, () => {
    const out = fn(dirty)
    // The input's own references pass through untouched; the injector adds
    // no config block, no plugin rewrite, no re-typeset call.
    assert.doesNotMatch(out, /window\.MathJax\s*=/)
    assert.doesNotMatch(out, /RevealMath\.MathJax3/)
    assert.doesNotMatch(out, /mathjax3:\s*\{/)
    assert.doesNotMatch(out, /typesetPromise/)
    assert.doesNotMatch(out, /MathJax\.Hub/)
  })

  test(`${name} still installs the doc-health beacon`, () => {
    assert.match(fn(clean), /__tldaDocHealthCheck/)
  })
}
