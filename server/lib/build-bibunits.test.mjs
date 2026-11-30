import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileLaTeX, setBuildReporter } from './build-runner.mjs'

// A bibunits paper (survival-response's arXiv_v2.tex): the main .aux names no
// \bibdata, and bu1.aux and bu2.aux each name their own. BibTeX on the main
// file alone fails and leaves every citation undefined.
test('a bibunits document runs BibTeX on each unit, and the main file naming no \\bibdata is not a failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bibunits-'))
  setBuildReporter({ broadcastSignal() {} })
  t.after(() => { setBuildReporter(null); rmSync(root, { recursive: true, force: true }) })
  const srcDir = join(root, 'source'), buildDir = join(root, 'build')
  for (const dir of [srcDir, buildDir, join(root, 'build-cache')]) mkdirSync(dir)
  writeFileSync(join(srcDir, 'main.tex'), 'body without a preamble')
  writeFileSync(join(srcDir, 'refs.bib'), '@article{a, year = {2020}}\n')
  const commands = [], logs = []
  await compileLaTeX({
    name: 'paper', srcDir, texDir: srcDir, buildDir, projDir: root, texBase: 'main', texPath: join(srcDir, 'main.tex'), addLog: line => logs.push(line),
    async run(command) {
      commands.push(command)
      if (command.startsWith('pdflatex ')) {
        writeFileSync(join(buildDir, 'main.aux'), '\\relax\n')
        for (const unit of ['bu1', 'bu2']) writeFileSync(join(buildDir, `${unit}.aux`), '\\bibstyle{plain}\n\\bibdata{refs}\n\\citation{a}\n')
        const defined = existsSync(join(buildDir, 'bu1.bbl')) && existsSync(join(buildDir, 'bu2.bbl'))
        writeFileSync(join(buildDir, 'main.log'), defined ? 'Output written on main.dvi\n' : "LaTeX Warning: Citation `a' on page 1 undefined\nOutput written on main.dvi\n")
      } else if (/bibtex "main"/.test(command)) {
        throw Object.assign(new Error('I found no \\bibdata command'), { code: 2 })
      } else if (/bibtex "(bu\d)"/.test(command)) {
        writeFileSync(join(buildDir, `${command.match(/bibtex "(bu\d)"/)[1]}.bbl`), 'entries')
      }
    },
  }).catch(() => {})
  assert.ok(commands.some(c => /bibtex "bu1"/.test(c)), JSON.stringify(commands))
  assert.ok(commands.some(c => /bibtex "bu2"/.test(c)), JSON.stringify(commands))
  assert.ok(!logs.some(l => l.includes('Citations may show as raw keys')), JSON.stringify(logs))
  assert.ok(!logs.some(l => l.includes('undefined citations after bibtex')), JSON.stringify(logs))
})
