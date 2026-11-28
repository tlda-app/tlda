// A script that `_quarto.yml` runs (`pre-render`, `post-render`) loads other files:
// a JavaScript hook imports a sibling module, a Python generator loads its helper
// by `Path(__file__).with_name(...)`, an R generator `source()`s its functions. The
// build renders from a synced copy, so those files are part of what the hook needs.
// Before this, the closure stopped at the script named in the config.
//
// TLDA_CLOSURE_TEST_MODULE selects another implementation for a counterfactual run.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { deriveCourseBookSpec } from './course-book-spec.mjs'
import { qmdChunkSourcedFiles, qmdDeckRenderRoots } from './qmd-deck-roots.mjs'

const { scanQuartoConfigInputs } = await import(process.env.TLDA_CLOSURE_TEST_MODULE || './qmd-doc-closure.mjs')
const deps = { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles }

function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-script-closure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), body)
  }
  return root
}

const config = commands => ['project:', '  type: default', '  pre-render:', ...commands.map(c => `    - ${c}`), ''].join('\n')

test('a JavaScript hook carries the modules it imports, transitively', t => {
  const root = project(t, {
    '_quarto.yml': config(['node bin/check-macros.mjs --book']),
    'doc.qmd': '# Doc\n',
    'bin/check-macros.mjs': "import { maskCode } from './qty-sites.mjs'\nconst lazy = await import('../lib/lazy.js')\nimport fs from 'node:fs'\nimport yaml from 'yaml'\n",
    'bin/qty-sites.mjs': "export { x } from './nested/deep.mjs'\nconst cjs = require('./cjs-helper')\n",
    'bin/nested/deep.mjs': 'export const x = 1\n',
    'bin/cjs-helper.js': 'module.exports = {}\n',
    'lib/lazy.js': 'export default 1\n',
    'bin/unrelated.mjs': 'export const y = 2\n',
  })
  const { files, missing } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  for (const file of ['bin/check-macros.mjs', 'bin/qty-sites.mjs', 'bin/nested/deep.mjs', 'bin/cjs-helper.js', 'lib/lazy.js']) {
    assert.ok(files.includes(file), `${file} travels with the hook; got ${files.join(', ')}`)
  }
  assert.ok(!files.includes('bin/unrelated.mjs'), 'a module nothing imports stays out')
  assert.deepEqual(missing, [])
})

test('a JavaScript hook carries the files it reads relative to itself by new URL(..., import.meta.url)', t => {
  const root = project(t, {
    '_quarto.yml': config(['node bin/check-macros.mjs --book']),
    'doc.qmd': '# Doc\n',
    'bin/check-macros.mjs': [
      "import { readFileSync } from 'node:fs'",
      "import { fileURLToPath } from 'node:url'",
      "const macros = readFileSync(fileURLToPath(new URL('../katex-assets/macros.js', import.meta.url)), 'utf8')",
      "const words = readFileSync(new URL('./words.txt', import.meta.url), 'utf8')",
      "const remote = new URL('https://example.invalid/x.js', import.meta.url)",
      "const computed = new URL(name, import.meta.url)",
      '',
    ].join('\n'),
    'katex-assets/macros.js': 'window.macros = {}\n',
    'katex-assets/unrelated.js': '\n',
    'bin/words.txt': 'word\n',
  })
  const { files, missing } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  for (const file of ['bin/check-macros.mjs', 'katex-assets/macros.js', 'bin/words.txt']) {
    assert.ok(files.includes(file), `${file} travels with the hook; got ${files.join(', ')}`)
  }
  assert.ok(!files.includes('katex-assets/unrelated.js'), 'a file the hook does not name stays out')
  assert.deepEqual(missing, [])
})

test('a Python generator carries what it loads by with_name and its sibling modules', t => {
  const root = project(t, {
    '_quarto.yml': config(['bin/build-handouts.py', 'python3 bin/generate-index.py']),
    'doc.qmd': '# Doc\n',
    'bin/build-handouts.py': [
      'import os, re',
      'import check_tools',
      'from pathlib import Path',
      "MAKE = Path(__file__).with_name('make-handout.py')",
      '',
    ].join('\n'),
    'bin/check_tools.py': 'import json\n',
    'bin/make-handout.py': "FILTER = Path(__file__).with_name('answer-warning.lua')\n",
    'bin/answer-warning.lua': 'return {}\n',
    'bin/generate-index.py': 'SCHEDULE = Path(__file__).with_name("schedule.json")\n',
    'bin/schedule.json': '{}\n',
  })
  const { files, missing } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  for (const file of ['bin/check_tools.py', 'bin/make-handout.py', 'bin/answer-warning.lua', 'bin/schedule.json']) {
    assert.ok(files.includes(file), `${file} travels with the generator; got ${files.join(', ')}`)
  }
  assert.ok(!files.some(file => /(?:^|\/)(?:os|re|json|pathlib)\.py$/.test(file)))
  assert.deepEqual(missing, [], 'a stdlib import is not a missing project file')
})

test('an R generator carries what it source()s, resolved from the project root', t => {
  const root = project(t, {
    '_quarto.yml': config(['Rscript R/generate-nsw.R']),
    'doc.qmd': '# Doc\n',
    'R/generate-nsw.R': 'source("R/helpers.R")\nsource("https://example.com/remote.R")\n',
    'R/helpers.R': 'source("R/more.R")\n',
    'R/more.R': 'f <- function() 1\n',
  })
  const { files, missing } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  for (const file of ['R/generate-nsw.R', 'R/helpers.R', 'R/more.R']) {
    assert.ok(files.includes(file), `${file} travels with the generator; got ${files.join(', ')}`)
  }
  assert.deepEqual(missing, [])
})

test('an import that does not exist yet is reported missing, so its creation is watched', t => {
  const root = project(t, {
    '_quarto.yml': config(['node bin/hook.mjs']),
    'doc.qmd': '# Doc\n',
    'bin/hook.mjs': "import './later.mjs'\n",
  })
  const { missing } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  assert.deepEqual(missing.map(item => item.path), ['bin/later.mjs'])
  assert.equal(missing[0].from, 'bin/hook.mjs')
})

test('a script reaching outside the project is not followed and does not refuse the project', t => {
  const root = project(t, {
    '_quarto.yml': config(['node bin/hook.mjs']),
    'doc.qmd': '# Doc\n',
    'bin/hook.mjs': "import '../../elsewhere.mjs'\n",
  })
  const { files } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  assert.ok(files.includes('bin/hook.mjs'))
  assert.ok(!files.some(file => file.includes('elsewhere')))
})

test('mutually importing modules terminate', t => {
  const root = project(t, {
    '_quarto.yml': config(['node bin/a.mjs']),
    'doc.qmd': '# Doc\n',
    'bin/a.mjs': "import './b.mjs'\n",
    'bin/b.mjs': "import './a.mjs'\n",
  })
  const { files } = scanQuartoConfigInputs(root, 'doc.qmd', deps)
  assert.ok(files.includes('bin/a.mjs') && files.includes('bin/b.mjs'))
})
