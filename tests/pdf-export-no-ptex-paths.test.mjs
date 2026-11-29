import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pdfExportCommands } from '../server/lib/ensure.mjs'

const tex = cmd => { try { execSync(`${cmd} -v`, { stdio: 'ignore' }); return true } catch { return false } }
const haveTex = tex('latexmk') && tex('pdflatex')

// A paper including a figure PDF, as a served paper does: pdfTeX would record
// the figure's absolute path, which names the server's private directory.
function paper(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-ptex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'private-account', 'source')
  mkdirSync(join(source, 'figure'), { recursive: true })
  writeFileSync(join(source, 'fig.tex'), '\\documentclass{article}\\pagestyle{empty}\\begin{document}figure\\end{document}\n')
  execSync('pdflatex -interaction=nonstopmode fig.tex', { cwd: source, stdio: 'ignore' })
  execSync(`mv fig.pdf figure/fig.pdf`, { cwd: source })
  writeFileSync(join(source, 'main.tex'), `\\documentclass{article}\\usepackage{graphicx}\\begin{document}Text.\\includegraphics{${join(source, 'figure', 'fig.pdf')}}\\end{document}\n`)
  const buildDir = join(dir, 'build')
  mkdirSync(buildDir)
  return { source, buildDir }
}
const privatePaths = pdf => {
  const bytes = readFileSync(pdf).toString('latin1')
  return { ptex: (bytes.match(/PTEX\.\w+/g) || []).length, paths: bytes.includes('private-account') }
}

test('the exported PDF names no server path: neither latexmk nor the pdflatex rerun writes PTEX entries', { skip: !haveTex && 'no latexmk/pdflatex on PATH' }, async t => {
  const { source, buildDir } = paper(t)
  const commands = pdfExportCommands('main', buildDir)
  execSync(commands.latexmk, { cwd: source, stdio: 'ignore' })
  assert.deepEqual(privatePaths(join(buildDir, 'main.pdf')), { ptex: 0, paths: false }, 'latexmk pass')
  rmSync(join(buildDir, 'main.pdf'))
  execSync(commands.pdflatex, { cwd: source, stdio: 'ignore' })
  assert.ok(existsSync(join(buildDir, 'main.pdf')), 'the rerun writes the job named for the target')
  assert.deepEqual(privatePaths(join(buildDir, 'main.pdf')), { ptex: 0, paths: false }, 'pdflatex rerun')
})

test('counterfactual: the same paper built without suppression names the figure path', { skip: !haveTex && 'no latexmk/pdflatex on PATH' }, async t => {
  const { source, buildDir } = paper(t)
  execSync(`latexmk -pdf -f -interaction=nonstopmode -output-directory="${buildDir}" "main.tex"`, { cwd: source, stdio: 'ignore' })
  const found = privatePaths(join(buildDir, 'main.pdf'))
  assert.ok(found.ptex > 0 && found.paths, `expected the unsuppressed PDF to carry the path, got ${JSON.stringify(found)}`)
})
