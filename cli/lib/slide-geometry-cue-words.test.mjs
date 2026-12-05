// A cue with data-label wraps slide words: the words strip reads them as
// slide text and the cue as its label. An older or wordless cue is all label.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractWordsOnlyStripFromHtml, extractWordsOnlyStripFromQmd } from './slide-geometry-check.mjs'

const expected = {
  baseLines: ['We will collect responses.', 'Old form.', 'Bare.', 'Label only.'],
  baseCues: ['everyone', 'Flip coins', 'Draw again'],
}

test('the QMD words strip keeps a labelled cue\'s words in the line and reads its label as the cue', () => {
  const qmd = [
    '## Slide', '',
    '- We will [collect]{.step-cue data-step="0" data-label="everyone"} responses.',
    '- Old form. [Flip coins]{.step-cue}',
    '- Bare. []{.step-cue}',
    '- Label only. []{.step-cue data-label="Draw again"}',
  ].join('\n')
  const [slide] = extractWordsOnlyStripFromQmd(qmd)
  assert.deepEqual({ baseLines: slide.baseLines, baseCues: slide.baseCues }, expected)
})

test('the rendered-HTML words strip reads the same lines and cues', async () => {
  const html = '<div class="reveal"><div class="slides"><section id="s"><h2>Slide</h2><ul>'
    + '<li>We will <span class="step-cue" data-step="0" data-label="everyone">collect</span> responses.</li>'
    + '<li>Old form. <span class="step-cue">Flip coins</span></li>'
    + '<li>Bare.<span class="step-cue"></span></li>'
    + '<li>Label only.<span class="step-cue" data-label="Draw again"></span></li>'
    + '</ul></section></div></div>'
  const [slide] = await extractWordsOnlyStripFromHtml(html)
  assert.deepEqual({ baseLines: slide.baseLines, baseCues: slide.baseCues }, expected)
})
