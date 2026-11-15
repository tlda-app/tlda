import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'
import ts from 'typescript'

const source = fs.readFileSync(new URL('./role-deploy.mjs', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('role-deploy.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const pick = name => parsed.statements.find(node =>
  (ts.isFunctionDeclaration(node) && node.name?.text === name)
  || (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText(parsed) === name)))
const context = vm.createContext({ ...fs, join, Date })
vm.runInContext([pick('CARRIED_ASSET_MAX_AGE_MS'), pick('carryPreviousAssets')].map(node => node.getText(parsed)).join('\n') + '\nthis.carry = carryPreviousAssets', context)

test('a deploy carries the previous build\'s recent assets and never replaces the candidate\'s own', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'role-assets-'))
  const prev = join(root, 'prev'), next = join(root, 'next')
  fs.mkdirSync(prev); fs.mkdirSync(next)
  const now = Date.now()
  fs.writeFileSync(join(prev, 'app-OLD.js'), 'old app')
  fs.writeFileSync(join(prev, 'xterm-OLD.js'), 'old xterm')
  fs.writeFileSync(join(prev, 'shared-SAME.js'), 'previous bytes')
  fs.writeFileSync(join(prev, 'ancient-GONE.js'), 'too old')
  const ancient = new Date(now - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(join(prev, 'ancient-GONE.js'), ancient, ancient)
  fs.writeFileSync(join(next, 'app-NEW.js'), 'new app')
  fs.writeFileSync(join(next, 'shared-SAME.js'), 'candidate bytes')

  assert.equal(context.carry(prev, next, now), 2)
  assert.equal(fs.readFileSync(join(next, 'xterm-OLD.js'), 'utf8'), 'old xterm')
  assert.equal(fs.readFileSync(join(next, 'app-OLD.js'), 'utf8'), 'old app')
  assert.equal(fs.readFileSync(join(next, 'shared-SAME.js'), 'utf8'), 'candidate bytes')
  assert.ok(!fs.existsSync(join(next, 'ancient-GONE.js')))
  assert.equal(Math.round(fs.statSync(join(next, 'app-OLD.js')).mtimeMs), Math.round(fs.statSync(join(prev, 'app-OLD.js')).mtimeMs), 'a carried file keeps its age')
  fs.rmSync(root, { recursive: true })
})
