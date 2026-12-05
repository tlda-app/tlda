import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bindLinkedProjectLane, mintLaneWarning } from './paper-lane.mjs'

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'paper-lane-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  mkdirSync(home)
  const daemonConfigFile = path.join(root, 'daemon.yaml')
  writeFileSync(daemonConfigFile, BASE)
  const checkout = (name, parent = root) => {
    const dir = path.join(parent, name)
    mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', dir])
    return dir
  }
  return { root, home, daemonConfigFile, checkout, math: path.join(home, '.tlda', 'configs', 'math') }
}

const BASE = 'profiles:\n  math:\n    read:\n      allow: [cwd]\n'
const paper = { mainFile: 'main.tex', documentRoots: ['main.tex'] }

test('linking a TeX project writes the math lane', t => {
  const f = fixture(t)
  const dir = f.checkout('paper')
  const result = bindLinkedProjectLane({ project: paper, checkoutDir: dir, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result.action, 'wrote')
  assert.equal(readFileSync(path.join(dir, '.tlda-daemon.yaml'), 'utf8'), `agentConfigDir: ${f.math}\n`)
})

test('a TeX root among other roots is a paper', t => {
  const f = fixture(t)
  const dir = f.checkout('paper')
  const result = bindLinkedProjectLane({ project: { mainFile: 'notes.md', documentRoots: [{ path: 'notes.md' }, { path: 'paper/main.tex' }] }, checkoutDir: dir, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result.action, 'wrote')
})

test('a non-TeX project is untouched', t => {
  const f = fixture(t)
  const dir = f.checkout('chapter')
  const result = bindLinkedProjectLane({ project: { mainFile: 'chapter.qmd', documentRoots: ['chapter.qmd', 'notes.md'] }, checkoutDir: dir, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result, null)
  assert.equal(existsSync(path.join(dir, '.tlda-daemon.yaml')), false)
})

test('an existing lane is kept byte for byte', t => {
  const f = fixture(t)
  const dir = f.checkout('paper')
  const text = '# chosen by hand\nagentConfigDir: /elsewhere/configs/app\n'
  writeFileSync(path.join(dir, '.tlda-daemon.yaml'), text)
  const result = bindLinkedProjectLane({ project: paper, checkoutDir: dir, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result.action, 'kept')
  assert.equal(result.agentConfigDir, '/elsewhere/configs/app')
  assert.equal(readFileSync(path.join(dir, '.tlda-daemon.yaml'), 'utf8'), text)
})

test('a lane file without a lane keeps its keys and gains the math lane', t => {
  const f = fixture(t)
  const dir = f.checkout('paper')
  const text = '# math profile\ndefault: math'
  writeFileSync(path.join(dir, '.tlda-daemon.yaml'), text)
  const result = bindLinkedProjectLane({ project: paper, checkoutDir: dir, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result.action, 'appended')
  assert.equal(readFileSync(path.join(dir, '.tlda-daemon.yaml'), 'utf8'), `${text}\nagentConfigDir: ${f.math}\n`)
})

test('an override governing from an enclosing directory is not shadowed', t => {
  const f = fixture(t)
  const outer = f.checkout('outer')
  writeFileSync(path.join(outer, '.tlda-daemon.yaml'), 'default: math\n')
  const inner = path.join(outer, 'scratch', 'paper')
  mkdirSync(inner, { recursive: true })
  const result = bindLinkedProjectLane({ project: paper, checkoutDir: inner, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result.action, 'inherited')
  assert.equal(result.file, path.join(outer, '.tlda-daemon.yaml'))
  assert.equal(existsSync(path.join(inner, '.tlda-daemon.yaml')), false)
  assert.equal(readFileSync(path.join(outer, '.tlda-daemon.yaml'), 'utf8'), 'default: math\n')
})

test('the lane root follows the declared Claude accounts', t => {
  const f = fixture(t)
  writeFileSync(f.daemonConfigFile, `${BASE}accounts:\n  claude:\n    default: lab\n    values:\n      lab: { configRoot: ${f.root}/lanes, token: ${f.root}/token }\n`)
  const dir = f.checkout('paper')
  const result = bindLinkedProjectLane({ project: paper, checkoutDir: dir, daemonConfigFile: f.daemonConfigFile, home: f.home })
  assert.equal(result.agentConfigDir, path.join(f.root, 'lanes', 'math'))
})

test('the warning fires for a TeX project on the base lane', t => {
  const f = fixture(t)
  const dir = f.checkout('paper')
  const bindings = [{ project: 'ode-paper', sourceDir: dir, documentRoots: ['main.tex'] }]
  const unset = mintLaneWarning({ cwd: path.join(dir, 'sections'), bindings, agentConfigDir: undefined, home: f.home })
  assert.match(unset, /paper project "ode-paper" \(TeX root\)/)
  assert.match(unset, /agentConfigDir \(unset\)/)
  const base = mintLaneWarning({ project: 'ode-paper', cwd: dir, bindings, agentConfigDir: path.join(f.home, '.tlda', 'configs', 'base'), home: f.home })
  assert.match(base, /resolves to the base lane/)
})

test('no warning on the math lane, for a non-TeX project, or outside any binding', t => {
  const f = fixture(t)
  const dir = f.checkout('paper')
  const chapter = f.checkout('chapter')
  const bindings = [
    { project: 'ode-paper', sourceDir: dir, documentRoots: ['main.tex'] },
    { project: 'chapter', sourceDir: chapter, documentRoots: ['chapter.qmd'] },
  ]
  assert.equal(mintLaneWarning({ cwd: dir, bindings, agentConfigDir: f.math, home: f.home }), null)
  assert.equal(mintLaneWarning({ cwd: chapter, bindings, agentConfigDir: undefined, home: f.home }), null)
  assert.equal(mintLaneWarning({ cwd: f.root, bindings, agentConfigDir: undefined, home: f.home }), null)
})

test('a non-default permission profile on the base lane warns with the cwd and override file', t => {
  const f = fixture(t)
  const bare = path.join(f.root, 'work')
  mkdirSync(bare)
  const warning = mintLaneWarning({ cwd: bare, bindings: [], agentConfigDir: undefined, permissionRequest: 'math', defaultProfile: 'app-dev', home: f.home })
  assert.match(warning, /permission profile "math" resolves to the base lane/)
  assert.ok(warning.includes(`cwd ${bare}, override file none, agentConfigDir (unset)`), warning)
  assert.equal(mintLaneWarning({ cwd: bare, bindings: [], agentConfigDir: undefined, permissionRequest: 'app-dev', defaultProfile: 'app-dev', home: f.home }), null)
  assert.equal(mintLaneWarning({ cwd: bare, bindings: [], agentConfigDir: undefined, home: f.home }), null)
  assert.equal(mintLaneWarning({ cwd: bare, bindings: [], agentConfigDir: f.math, permissionRequest: 'math', defaultProfile: 'app-dev', home: f.home }), null)
})
