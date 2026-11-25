import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareAgyFleetBundle, standbyKickoffPrompt } from './agy.mjs'
import { kickoffPrompt as codexKickoffPrompt } from './codex.mjs'

for (const globalLocation of ['AGENTS.md', 'GEMINI.md', 'config/AGENTS.md', 'config/GEMINI.md']) {
  test(`agy omits guidance already supplied by the native global ${globalLocation}`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guidance-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const home = path.join(root, 'home')
    const lane = path.join(root, 'lane', 'agy')
    fs.mkdirSync(lane, { recursive: true })
    const globalFile = path.join(home, '.gemini', globalLocation)
    fs.mkdirSync(path.dirname(globalFile), { recursive: true })
    const base = '# Interaction\nFollow the shared instructions.\n'
    const app = '\n## App work\nFollow the app instructions.\n'
    const baseFile = path.join(root, 'base-guidance.md')
    fs.writeFileSync(baseFile, base)
    fs.symlinkSync(baseFile, globalFile)
    const laneFile = path.join(lane, 'AGENTS.md')
    fs.writeFileSync(laneFile, base + app)
    const prepare = () => prepareAgyFleetBundle({
      localAgentId: 'guidance-test', agentConfigDir: lane,
      env: { HOME: home, TMPDIR: root },
    })
    const bundle = prepare()
    const bundledFile = path.join(bundle.bundleDir, 'AGENTS.md')
    assert.equal(fs.readFileSync(bundledFile, 'utf8'), app)
    assert.equal(fs.readFileSync(globalFile, 'utf8') + fs.readFileSync(bundledFile, 'utf8'), base + app)
    assert.equal(fs.readFileSync(laneFile, 'utf8'), base + app)

    // Relaunching a base seat removes the previous app bundle, including an
    // older symlink, without changing either authored guidance file.
    fs.unlinkSync(bundledFile)
    fs.symlinkSync(laneFile, bundledFile)
    fs.writeFileSync(laneFile, base)
    prepare()
    assert.equal(fs.existsSync(bundledFile), false)
    assert.equal(fs.readFileSync(laneFile, 'utf8'), base)

    // A different or absent global contract cannot replace this lane's text.
    fs.writeFileSync(globalFile, '# Different global guidance\n')
    prepare()
    assert.equal(fs.readFileSync(bundledFile, 'utf8'), base)
    fs.unlinkSync(globalFile)
    prepare()
    assert.equal(fs.readFileSync(bundledFile, 'utf8'), base)
  })
}

test('agy kickoff requests login and skill reads without rereading native guidance', () => {
  const prompt = standbyKickoffPrompt('guidance-test', { agentTag: 'fleet:guidance', agentConfigDir: '/opt/example/lane/agy' })
  assert.match(prompt, /STANDBY42/)
  assert.match(prompt, /\[tlda-agent:fleet:guidance\]/)
  assert.match(prompt, /login\(\)/)
  assert.match(prompt, /inbox\(\)/)
  assert.match(prompt, /SKILL\.md/)
  assert.doesNotMatch(prompt, /read .*AGENTS\.md/)
  assert.match(codexKickoffPrompt('guidance-test'), /read the project guidance in AGENTS\.md/)
})
