import test from 'node:test'
import assert from 'node:assert/strict'
import katex from 'katex'
import { baseMacros } from './katex-base-macros.mjs'

// The glyphs a reader sees, without the MathML annotation (it echoes the source).
const visible = tex => katex.renderToString(tex, { macros: { ...baseMacros }, output: 'html', throwOnError: true })
  .replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/\s+/g, '')

test('\\qty keeps the delimiter it is given: braces, parentheses and brackets', () => {
  assert.equal(visible('\\qty{x}'), '{x}')
  assert.equal(visible('\\qty(x)'), '(x)')
  assert.equal(visible('\\qty[x]'), '[x]')
  assert.equal(visible('\\qty{a+b}^2'), '{a+b}2')
})
