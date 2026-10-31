import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileLaTeX, setBuildReporter } from './build-runner.mjs'

// Exercise the compile orchestration with controlled compiler outputs. This
// checks attribution, not whether real TeX would generate a .bcf for a document.
for (const tool of ['bibtex', 'biber']) {
  test(`failed ${tool} is named in warnings and terminal citation errors`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-bib-diagnostic-'))
    t.after(() => { setBuildReporter(null); rmSync(root, { recursive: true, force: true }) })
    setBuildReporter({ broadcastSignal() {} })
    const srcDir = join(root, 'source')
    const buildDir = join(root, 'build')
    mkdirSync(srcDir)
    mkdirSync(buildDir)
    const texPath = join(srcDir, 'main.tex')
    writeFileSync(texPath, 'body without a preamble')
    const commands = []
    const logs = []
    await assert.rejects(compileLaTeX({
      name: 'paper', srcDir, texDir: srcDir, buildDir, projDir: root,
      texBase: 'main', texPath, addLog: line => logs.push(line),
      async run(command) {
        commands.push(command)
        if (command.startsWith('pdflatex ')) {
          writeFileSync(join(buildDir, 'main.log'), 'Citation key undefined\n'.repeat(6))
          if (tool === 'biber') writeFileSync(join(buildDir, 'main.bcf'), 'control file')
        } else {
          throw new Error('bibliography command exited 2')
        }
      },
    }), { message: tool === 'biber'
      ? '6 undefined citations after biber recovery'
      : '6 undefined citations after bibtex and LaTeX passes' })
    assert.ok(logs.includes(`⚠ Citations may show as raw keys — ${tool} could not process the bibliography`))
    const bibliographyCommands = commands.filter(command => !command.startsWith('pdflatex '))
    assert.equal(bibliographyCommands.length, tool === 'biber' ? 3 : 1)
    assert.ok(bibliographyCommands.every(command => command.includes(tool)))
    if (tool === 'bibtex') assert.ok(logs.every(line => !/biber/i.test(line)))
    else assert.ok(logs.some(line => line.startsWith('biber recovery failed:')))
  })
}
