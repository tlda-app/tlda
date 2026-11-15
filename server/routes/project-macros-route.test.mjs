import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import katex from 'katex'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore, outputDir, sourceDir } from '../lib/project-store.mjs'
import { baseMacros } from '../../shared/katex-base-macros.mjs'
import { checkChatRender } from '../../shared/chat-render-check.mjs'

async function withProjectsServer(fn) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-macros-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    await fn(base)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

test('a built-format project with no TeX preamble has an empty macro set', async () => {
  await withProjectsServer(async (base) => {
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'submission', mainFile: 'homework.qmd', format: 'qmd' }),
    })
    assert.equal(created.status, 201)

    const response = await fetch(`${base}/submission/macros`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { macros: {} })
  })
})

test('an unbuilt svg/TeX project still returns 404 rather than claiming an empty preamble', async () => {
  await withProjectsServer(async (base) => {
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'paper', mainFile: 'main.tex', format: 'svg' }),
    })
    assert.equal(created.status, 201)

    const response = await fetch(`${base}/paper/macros`)
    assert.equal(response.status, 404)
  })
})

test('Quarto project extracts shared/qtm285-macros.html, respects \\providecommand, and renders cleanly in KaTeX and chat-render-check', async () => {
  await withProjectsServer(async (base) => {
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'qtm285-book', mainFile: 'index.qmd', format: 'qmd' }),
    })
    assert.equal(created.status, 201)

    const src = sourceDir('qtm285-book')
    mkdirSync(join(src, 'shared'), { recursive: true })
    writeFileSync(
      join(src, 'shared', 'qtm285-macros.html'),
      `<script type="text/x-tex" id="qtm285-macros">
% Course TeX macros
\\providecommand{\\E}{\\operatorname{E}}
\\providecommand{\\Var}{\\operatorname{V}}
\\providecommand{\\sb}[1]{[#1]}
\\providecommand{\\p}[1]{(#1)}
\\providecommand{\\cb}[1]{\\{#1\\}}
\\providecommand{\\customprov}[1]{\\mathcal{#1}}
\\newcommand{\\hashmark}{#}
\\newcommand{\\pcb}[1]{\\color{\\hashmark EF476F}\\left\\{ \\color{black} #1 \\color{\\hashmark EF476F} \\right\\} \\color{black}}
\\newcommand{\\ingroupa}[1]{\\textcolor{\\hashmark F8766D}{#1}}
\\newcommand{\\mua}[1]{\\ingroupa{\\mu(0, #1)}}
\\newcommand{\\explain}[2]{\\overset{\\texttip{\\small{\\text{?}}}{#2}}{#1}}
\\DeclareMathOperator{\\ATE}{ATE}
</script>
`,
      'utf8',
    )

    const response = await fetch(`${base}/qtm285-book/macros`)
    assert.equal(response.status, 200)
    const { macros } = await response.json()

    // \providecommand entries already in baseMacros must NOT overwrite function-valued pairedDelimiter
    assert.equal(Object.hasOwn(macros, '\\sb'), false)
    assert.equal(Object.hasOwn(macros, '\\p'), false)
    assert.equal(Object.hasOwn(macros, '\\cb'), false)
    assert.equal(Object.hasOwn(macros, '\\E'), false)
    assert.equal(Object.hasOwn(macros, '\\Var'), false)
    // \providecommand for commands absent from baseMacros IS kept
    assert.equal(macros['\\customprov'], '\\mathcal{#1}')
    assert.equal(macros['\\hashmark'], '#')
    assert.equal(macros['\\ATE'], '{\\operatorname{ATE}}')

    const merged = { ...baseMacros, ...macros }
    const html = katex.renderToString(
      '\\mua{x} + \\pcb{Y} + \\explain{a}{b} + \\pp{\\frac{1}{2}} + \\sbb{x} + \\cbb{x} + \\p*{\\frac{1}{2}} + \\ATE + \\customprov{F}',
      { macros: merged, output: 'html', throwOnError: true },
    )
    assert.ok(html.includes('#EF476F'))
    assert.ok(html.includes('delimsizing'))

    const msg = 'Inline $\\mua{x} + \\pcb{Y} + \\explain{a}{difference} + \\pp{\\frac{1}{2}} + \\sbb{x} + \\cbb{x}$ and $\\class{fragment}{z}$:\n\n$$\\explain{\\hat\\tau}{diff: $u-v$}$$'
    assert.deepEqual(checkChatRender(msg, macros).validity, [])
  })
})

test('HTML/Quarto project falls back to built output .html x-tex script when source has none', async () => {
  await withProjectsServer(async (base) => {
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rendered-deck', mainFile: 'deck.html', format: 'html' }),
    })
    assert.equal(created.status, 201)

    const out = outputDir('rendered-deck')
    mkdirSync(out, { recursive: true })
    writeFileSync(
      join(out, 'deck.html'),
      `<!doctype html><html><head><script type="text/x-tex">\\newcommand{\\deckmacro}[1]{\\widehat{#1}}</script></head><body></body></html>`,
      'utf8',
    )

    const response = await fetch(`${base}/rendered-deck/macros`)
    assert.equal(response.status, 200)
    const { macros } = await response.json()
    assert.equal(macros['\\deckmacro'], '\\widehat{#1}')
    assert.deepEqual(checkChatRender('Slide uses $\\deckmacro{\\theta}$.', macros).validity, [])
  })
})
