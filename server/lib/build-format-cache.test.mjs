import assert from 'node:assert/strict'
import test from 'node:test'
import { exec } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { compileLaTeX, setBuildReporter } from './build-runner.mjs'

// The real binary, not an agent's guard at ~/.claude/bin/pdflatex, which
// refuses to compile under FLEET_ID. The server resolves the real one.
function realPdflatex() {
  const guard = join(homedir(), '.claude', 'bin')
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir || dir === guard) continue
    if (existsSync(join(dir, 'pdflatex'))) return join(dir, 'pdflatex')
  }
  return null
}
const PDFLATEX = realPdflatex()

// A paper whose preamble reads two source files: a class beside it and an
// \input from the source dir (survival-response and idiosyncratic-randomization).
function paper(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-fmt-cache-'))
  setBuildReporter({ broadcastSignal() {} })
  t.after(() => { setBuildReporter(null); rmSync(root, { recursive: true, force: true }) })
  const srcDir = join(root, 'source')
  mkdirSync(srcDir)
  writeFileSync(join(srcDir, 'paperclass.cls'), '\\LoadClass{article}\n')
  writeFileSync(join(srcDir, 'preamble.tex'), '\\newcommand{\\fromPreamble}{one}\n')
  writeFileSync(join(srcDir, 'unrelated.tex'), 'not read by the preamble\n')
  writeFileSync(join(srcDir, 'main.tex'), '\\documentclass{paperclass}\n\\input{preamble}\n\\begin{document}\n\\fromPreamble\n\\end{document}\n')
  let n = 0
  // One build: the format dump runs for real (the behavior under test); the
  // compile and everything after it are not run.
  async function build() {
    const buildDir = join(root, `build-${n++}`)
    mkdirSync(buildDir)
    const logs = []
    await compileLaTeX({
      name: 'paper', srcDir, texDir: srcDir, buildDir, projDir: root, texBase: 'main', texPath: join(srcDir, 'main.tex'), addLog: line => logs.push(line),
      async run(command, opts) {
        if (command.startsWith('pdflatex -ini ')) return promisify(exec)(`"${PDFLATEX}"${command.slice('pdflatex'.length)}`, { ...opts, maxBuffer: 50 * 1024 * 1024 })
      },
    }).catch(() => {})
    return logs
  }
  return { srcDir, root, build }
}

test('the format dump resolves a preamble \\input and \\documentclass from the source dir', { skip: !PDFLATEX && 'no pdflatex' }, async t => {
  const { build } = paper(t)
  const logs = await build()
  assert.ok(!logs.some(l => l.startsWith('Format creation failed')), JSON.stringify(logs))
  assert.ok(logs.some(l => l.startsWith('Format built in')), JSON.stringify(logs))
  assert.ok(!logs.includes('Using cached format'), JSON.stringify(logs))
  assert.ok((await build()).includes('Using cached format'))
})

test('editing a file the preamble read invalidates the cached format; editing one it did not read does not', { skip: !PDFLATEX && 'no pdflatex' }, async t => {
  const { srcDir, build } = paper(t)
  await build()
  writeFileSync(join(srcDir, 'unrelated.tex'), 'still not read by the preamble\n')
  assert.ok((await build()).includes('Using cached format'))

  writeFileSync(join(srcDir, 'preamble.tex'), '\\newcommand{\\fromPreamble}{two}\n')
  let logs = await build()
  assert.ok(!logs.includes('Using cached format'), JSON.stringify(logs))
  assert.ok(logs.some(l => l.startsWith('Format built in')), JSON.stringify(logs))

  writeFileSync(join(srcDir, 'paperclass.cls'), '\\LoadClass[11pt]{article}\n')
  logs = await build()
  assert.ok(!logs.includes('Using cached format'), JSON.stringify(logs))

  rmSync(join(srcDir, 'preamble.tex'))
  logs = await build()
  assert.ok(logs.some(l => l.startsWith('Rebuilding format: recorded preamble input preamble.tex ')), JSON.stringify(logs))
  assert.ok(logs.some(l => l.startsWith('Format creation failed: ! LaTeX Error: File `preamble.tex\' not found.')), JSON.stringify(logs))
})

// Another target's .aux reaches this target's build dir from the shared
// build-cache, and \externaldocument reads it during the dump, so its labels
// are baked into the format (idiosyncratic-randomization's manuscript).
test('a changed .aux that \\externaldocument read during the dump invalidates the cached format', { skip: !PDFLATEX && 'no pdflatex' }, async t => {
  const { srcDir, root, build } = paper(t)
  writeFileSync(join(srcDir, 'main.tex'), '\\documentclass{article}\n\\usepackage{xr}\n\\externaldocument[s:]{supp}\n\\begin{document}\n\\ref{s:x}\n\\end{document}\n')
  mkdirSync(join(root, 'build-cache'))
  writeFileSync(join(root, 'build-cache', 'supp.aux'), '\\newlabel{x}{{1}{1}}\n')
  let logs = await build()
  assert.ok(logs.some(l => l.startsWith('Format built in')), JSON.stringify(logs))
  assert.ok((await build()).includes('Using cached format'))

  writeFileSync(join(root, 'build-cache', 'supp.aux'), '\\newlabel{x}{{2}{1}}\n')
  logs = await build()
  assert.ok(!logs.includes('Using cached format'), JSON.stringify(logs))
  assert.ok(logs.some(l => l.startsWith('Format built in')), JSON.stringify(logs))
})

// On a cold build-cache the first xr pass dumps the format before the sibling
// target has written its .aux, so \externaldocument finds whatever stale copy
// sits in the source dir. Once the build dir holds the fresh .aux it comes
// first on TEXINPUTS; a format keyed only on the stale file's content would be
// reused for good, since that file never changes (idiosyncratic-randomization
// tracks a stale supplementary_appendix.aux at its root).
test('a file that now precedes a recorded input on TEXINPUTS invalidates the cached format', { skip: !PDFLATEX && 'no pdflatex' }, async t => {
  const { srcDir, root, build } = paper(t)
  writeFileSync(join(srcDir, 'main.tex'), '\\documentclass{article}\n\\usepackage{xr}\n\\externaldocument[s:]{supp}\n\\begin{document}\n\\ref{s:x}\n\\end{document}\n')
  writeFileSync(join(srcDir, 'supp.aux'), '\\newlabel{x}{{9}{1}}\n')
  let logs = await build()
  assert.ok(logs.some(l => l.startsWith('Format built in')), JSON.stringify(logs))
  assert.ok((await build()).includes('Using cached format'), 'control: an unchanged search path reuses the format')

  mkdirSync(join(root, 'build-cache'), { recursive: true })
  writeFileSync(join(root, 'build-cache', 'supp.aux'), '\\newlabel{x}{{2}{1}}\n')
  logs = await build()
  assert.ok(!logs.includes('Using cached format'), JSON.stringify(logs))
  assert.ok(logs.some(l => l.startsWith('Rebuilding format: ') && l.includes('supp.aux')), JSON.stringify(logs))
  assert.ok(logs.some(l => l.startsWith('Format built in')), JSON.stringify(logs))
  assert.ok((await build()).includes('Using cached format'), 'the rebuilt format, keyed on the build dir copy, is reused')
})

// mylatexformat typesets a filecontents body during the dump, so the dump
// fails on every build; and a format compile skips the preamble, so it could
// not write the file anyway. The target goes straight to the PRETEX wrapper.
test('a preamble with a filecontents environment is not dumped, and says why', { skip: !PDFLATEX && 'no pdflatex' }, async t => {
  const { srcDir, build } = paper(t)
  writeFileSync(join(srcDir, 'main.tex'), '\\begin{filecontents*}[overwrite]{refs.bib}\n@book{a,\n  title={T}}\n\\end{filecontents*}\n\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n')
  const logs = await build()
  assert.ok(logs.includes('No format: the preamble writes files with filecontents, which a format would skip'), JSON.stringify(logs))
  assert.ok(!logs.some(l => l.startsWith('Format creation failed') || l === 'Building preamble format...'), JSON.stringify(logs))
  assert.ok(logs.includes('No format available — using pretex wrapper'), JSON.stringify(logs))

  // A commented-out environment is not one: control that the dump still runs.
  writeFileSync(join(srcDir, 'main.tex'), '% \\begin{filecontents*}{refs.bib}\n\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n')
  assert.ok((await build()).some(l => l.startsWith('Format built in')))
})
