import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const execFileAsync = promisify(execFile)
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'tlda.mjs')

// Every verb of `tlda classroom`, from CLASSROOM_COMMANDS and the cmdClassroom
// switch in tlda.mjs. Each verb's --help must name that verb; only setup's
// may print the setup help.
const VERBS = ['setup', 'login', 'repair', 'assignments', 'attach', 'new']

for (const verb of VERBS) {
  test(`classroom ${verb} --help names ${verb}`, async () => {
    const { stdout } = await execFileAsync(process.execPath, [CLI, 'classroom', verb, '--help'])
    assert.ok(
      stdout.includes(`tlda classroom ${verb}`),
      `expected ${verb} help to name ${verb}, got: ${JSON.stringify(stdout.slice(0, 160))}`,
    )
    if (verb !== 'setup') {
      assert.ok(
        !stdout.includes('tlda classroom setup'),
        `expected ${verb} help not to print setup's help, got: ${JSON.stringify(stdout.slice(0, 160))}`,
      )
    }
  })
}

// The no-verb case is unchanged by the per-verb repair: it prints the
// existing generic help (the setup help), as before.
test('classroom --help (no verb) prints the existing setup help', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI, 'classroom', '--help'])
  assert.ok(
    stdout.includes('tlda classroom setup'),
    `expected no-verb help to remain the setup help, got: ${JSON.stringify(stdout.slice(0, 160))}`,
  )
})
