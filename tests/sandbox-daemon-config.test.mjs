// `tlda-dev serve --sandbox --sandbox-daemon-config FILE`: the sandbox daemon's
// generated config, and the only settings an operator may add to it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { readSandboxDaemonConfig, sandboxDaemonConfigFor } from '../cli/lib/dev-worktree.mjs'
import { validateDaemonConfigTopLevel } from '../shared/daemon-config-schema.mjs'

const dir = mkdtempSync(join(tmpdir(), 'sandbox-daemon-config-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const file = (name, text) => { const path = join(dir, name); writeFileSync(path, text); return path }

test('the generated sandbox config is locked to the sandbox server and mints nothing', () => {
  const config = sandboxDaemonConfigFor('feature/x', 'https://host:5190')
  validateDaemonConfigTopLevel(config)
  assert.deepEqual(config.models, {})
  assert.equal(config.jsonlTranscriptRoots, undefined)
  const env = config.environments.values[config.environments.default]
  assert.equal(env.database, 'https://host:5190')
  assert.equal(env.store, 'https://host:5190')
})

test('models and transcript roots are added before the daemon starts', () => {
  const overrides = readSandboxDaemonConfig(file('ok.yaml', YAML.stringify({
    models: { default: 'haiku', values: { haiku: { id: 'claude-haiku-5-5', harness: { kind: 'claude', required: [], preferences: [] } } } },
    jsonlTranscriptRoots: ['/tmp/sandbox-sessions'],
  })))
  const config = sandboxDaemonConfigFor('feature/x', 'https://host:5190', overrides)
  validateDaemonConfigTopLevel(config)
  assert.equal(config.models.default, 'haiku')
  assert.deepEqual(config.jsonlTranscriptRoots, ['/tmp/sandbox-sessions'])
  assert.equal(config.environments.values[config.environments.default].database, 'https://host:5190', 'the lock to the sandbox server is kept')
})

test('anything that could point the sandbox daemon elsewhere is refused', () => {
  assert.throws(() => readSandboxDaemonConfig(file('env.yaml', 'environments: { default: live }\n')), /only models, jsonlTranscriptRoots may be set; got environments/)
  assert.throws(() => readSandboxDaemonConfig(file('roots.yaml', 'jsonlTranscriptRoots: [relative/path]\n')), /absolute directory paths/)
  assert.throws(() => readSandboxDaemonConfig(file('list.yaml', '- models\n')), /must be a YAML mapping/)
})
