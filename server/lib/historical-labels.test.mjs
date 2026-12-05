// Labels at a revision, as that revision compiled them.
//
// A reader that peeks at a label in a past version of a paper needs that
// version's page and position for it. The live build's source map holds only
// the current build's labels, so a past version's labels are recorded by its
// own historical compile, beside its page count, and the history meta route
// returns them per target. A version whose sidecar predates this answers null:
// never the current build's labels in their place.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeProjectStore, createProject, initProjectStore, projectDir, updateProject } from './project-store.mjs'
import history from '../routes/history.mjs'

const preamble = ['\\documentclass{article}', '\\usepackage{amsthm}', '\\usepackage{hyperref}', '\\newtheorem{theorem}{Theorem}', '\\begin{document}']
const u1 = [...preamble, '\\begin{theorem}\\label{thm:base}', 'Every natural number is at most its double.', '\\end{theorem}', '\\end{document}', ''].join('\n')
const u2 = [...preamble, '\\begin{theorem}\\label{thm:zero}', 'Zero is a natural number.', '\\end{theorem}', '\\newpage',
  '\\begin{theorem}\\label{thm:base}', 'Every natural number is at most twice itself.', '\\end{theorem}', '\\end{document}', ''].join('\n')

async function meta(name, hash7) {
  const handler = history.stack.find(layer => layer.route?.path === '/shadow/:hash7/meta').route.stack.at(-1).handle
  let response, code = 200
  await handler({ params: { name, hash7 }, query: {} }, { status(c) { code = c; return this }, json(data) { response = data } })
  return { code, response }
}

test('the history meta route gives each version the labels it compiled', { skip: spawnSync('pdflatex', ['--version']).status !== 0 && 'no pdflatex' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-historical-labels-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const name = 'labels-example'
  await initProjectStore(dir)
  t.after(closeProjectStore)
  createProject({ name, documentRoots: ['main.tex'], title: 'Labels test' })
  await updateProject(name, { targets: [{ mainFile: 'main.tex', texBase: 'main' }] })
  const repo = join(projectDir(name), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(repo, 'main.tex'), u1)
  git('add', '.'); git('commit', '-qm', 'u1')
  const first = git('rev-parse', 'HEAD').slice(0, 7)
  writeFileSync(join(repo, 'main.tex'), u2)
  git('add', '.'); git('commit', '-qm', 'u2')
  const second = git('rev-parse', 'HEAD').slice(0, 7)

  const at = async hash7 => {
    const { code, response } = await meta(name, hash7)
    assert.equal(code, 200, JSON.stringify(response))
    const [target] = response.targets
    return Object.fromEntries((target.labels || []).map(label => [label.label, label]))
  }
  const one = await at(first)
  const two = await at(second)
  assert.deepEqual([one['thm:base'].number, one['thm:base'].page], ['1', 1])
  assert.deepEqual([two['thm:base'].number, two['thm:base'].page], ['2', 2])
  assert.equal(one['thm:zero'], undefined, 'a label added later is not in the earlier version')
  assert.ok(Number.isFinite(one['thm:base'].yTop) && Number.isFinite(two['thm:base'].yTop), 'each label is placed on its page')

  // A sidecar written before labels were recorded says so: null, not a guess.
  const sidecar = join(projectDir(name), 'history', `shadow-${first}`, 'main.meta.json')
  writeFileSync(sidecar, JSON.stringify({ texBase: 'main', pages: 1, version: first, compiledAt: 1 }))
  const { response } = await meta(name, first)
  assert.equal(response.targets[0].labels, null)
})
