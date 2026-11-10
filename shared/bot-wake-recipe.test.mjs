import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const configDir = mkdtempSync(join(tmpdir(), 'bot-wake-recipe-'))
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'bots.yaml'), [
  'bots:',
  '  teacher:',
  '    script: /bots/teacher/teacher-bot.mjs',
  '    env:',
  '      TEACHER_MODE: "live"',
  'environments:',
  '  testing:',
  '    - teacher',
  '',
].join('\n'))

const { recipeForWake, botLaunchFromDeclaration } = await import('./bot-declaration.mjs')

test('a wake of a declared bot launches the declared script and env, not the ones stored at its first mint', () => {
  const stored = { kind: 'bot', model: 'bot', cwd: '/work', botScript: '/old/place/teacher-bot.mjs', botName: 'teacher', botEnv: { TEACHER_MODE: 'old' } }
  const recipe = recipeForWake(stored, 'bot:testing:teacher')
  assert.equal(recipe.botScript, undefined, 'the stored script must not be replayed over the declaration')
  assert.equal(recipe.botEnv, undefined)
  assert.equal(recipe.kind, 'bot')
  assert.equal(recipe.cwd, '/work')
  assert.equal(botLaunchFromDeclaration('bot:testing:teacher').botScript, '/bots/teacher/teacher-bot.mjs')
  assert.deepEqual(botLaunchFromDeclaration('bot:testing:teacher').botEnv, { TEACHER_MODE: 'live' })
})

test('an undeclared bot and an ordinary agent keep their stored recipe', () => {
  const stored = { kind: 'bot', botScript: '/somewhere/else.mjs' }
  assert.deepEqual(recipeForWake(stored, 'bot:testing:unknown'), stored)
  const agent = { kind: 'claude', model: 'opus', cwd: '/work' }
  assert.deepEqual(recipeForWake(agent, 'b1a2c3d4-mint'), agent)
})
