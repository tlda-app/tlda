import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

const exports = {}, require = createRequire(import.meta.url)
new Function('exports', 'require', ts.transpileModule(readFileSync(new URL('../src/readingQuoteMath.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText)(exports, require)
const { renderReadingPassage } = exports
const range = (text, token) => [{ start: text.indexOf(token), end: text.indexOf(token) + token.length }]

test('localized changed numbers and mathematical symbols are highlighted inside rendered math', () => {
  for (const [text, token] of [['We have $x^2 \\le 4$.', '4'], ['Then \\(\\alpha > 0\\).', '\\alpha']]) {
    const dom = new JSDOM(renderReadingPassage(text, range(text, token)))
    assert.ok(dom.window.document.querySelector('.katex'))
    const highlighted = dom.window.document.querySelector('[style*="background-color"]')
    assert.ok(highlighted, 'changed atom receives a highlight')
    assert.match(highlighted.textContent, token === '4' ? /4/ : /α/)
    assert.doesNotMatch(dom.window.document.body.textContent, /Changed source/)
    dom.window.close()
  }
})

test('structural TeX changes preserve the expression and show exact highlighted source rather than corrupt arguments', () => {
  const text = '$\\frac{x}{2}$'
  const dom = new JSDOM(renderReadingPassage(text, range(text, '\\frac')))
  assert.ok(dom.window.document.querySelector('.katex .mfrac'))
  assert.equal(dom.window.document.querySelector('mark').textContent, '\\frac')
  assert.match(dom.window.document.body.textContent, /Changed source/)
  dom.window.close()
})

test('quotes escape HTML and unknown version-specific macros retain inspectable source', () => {
  const dom = new JSDOM(renderReadingPassage('<img src=x onerror=alert(1)> $\\UnknownAuthorMacro{x}$'))
  assert.equal(dom.window.document.querySelector('img,script'), null)
  assert.match(dom.window.document.querySelector('code').textContent, /UnknownAuthorMacro/)
  dom.window.close()
})

test('standard physics macros and the exact supplied build macros render without leaking between versions', () => {
  const text = '$\\abs{x} \\le \\authorBound$'
  const first = new JSDOM(renderReadingPassage(text, [], { '\\authorBound': '7' }))
  const second = new JSDOM(renderReadingPassage(text, [], { '\\authorBound': '9' }))
  assert.match(first.window.document.querySelector('.katex-html').textContent, /7/)
  assert.match(second.window.document.querySelector('.katex-html').textContent, /9/)
  const unknown = new JSDOM(renderReadingPassage(text))
  assert.match(unknown.window.document.querySelector('code').textContent, /authorBound/)
  first.window.close(); second.window.close(); unknown.window.close()
})
