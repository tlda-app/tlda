import test from 'node:test'
import assert from 'node:assert/strict'
import katex from 'katex'
import { baseMacros } from './katex-base-macros.mjs'

const renderHtml = tex => katex.renderToString(tex, { macros: { ...baseMacros }, output: 'html', throwOnError: true })

// The glyphs a reader sees, without the MathML annotation (it echoes the source).
const visible = tex => renderHtml(tex)
  .replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/\s+/g, '')

test('\\qty keeps the delimiter it is given: braces, parentheses and brackets', () => {
  assert.equal(visible('\\qty{x}'), '{x}')
  assert.equal(visible('\\qty(x)'), '(x)')
  assert.equal(visible('\\qty[x]'), '[x]')
  assert.equal(visible('\\qty{a+b}^2'), '{a+b}2')
})

test('\\pp, \\sbb, \\cbb auto-size while bare \\p, \\sb, \\cb stay fixed and starred stretch', () => {
  const tallParenFixed = renderHtml('\\p{\\frac{1}{n}}')
  const tallParenStar = renderHtml('\\p*{\\frac{1}{n}}')
  const tallParenDouble = renderHtml('\\pp{\\frac{1}{n}}')
  assert.ok(!tallParenFixed.includes('delimsizing'), 'bare \\p on tall content must stay fixed')
  assert.ok(tallParenStar.includes('delimsizing'), '\\p* on tall content must stretch')
  assert.ok(tallParenDouble.includes('delimsizing'), '\\pp on tall content must auto-size')

  const tallBracketDouble = renderHtml('\\sbb{\\frac{a}{b}}')
  const tallBraceDouble = renderHtml('\\cbb{x \\mid \\frac{a}{b}}')
  assert.ok(tallBracketDouble.includes('delimsizing'), '\\sbb on tall content must auto-size')
  assert.ok(tallBraceDouble.includes('delimsizing'), '\\cbb on tall content must auto-size')
  assert.equal(visible('\\cbb{x \\mid y}'), '{x∣y}')
})

test('chat-safe base macros render \\explain, \\class, \\rmse, and \\MSE without trust', () => {
  const macros = {
    ...baseMacros,
    '\\explain': '\\overset{\\texttip{\\small{\\text{?}}}{#2}}{#1}',
    '\\mathexplain': '\\overset{\\mathtip{\\small{\\text{?}}}{#2}}{#1}',
  }
  const rendered = katex.renderToString(
    '\\explain{\\hat\\tau}{why: $a - b$} + \\mathexplain{\\theta}{\\sum_i x_i} + \\class{fragment}{x} + \\rmse + \\MSE',
    { macros, output: 'html', throwOnError: true },
  )
  const text = rendered.replace(/<[^>]+>/g, '').replace(/\s+/g, '')
  assert.equal(text, 'τ^?+θ?+x+rmse+MSE')
})
