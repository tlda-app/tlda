import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareFlyReaderMachineSettings, validateFlyReaderMachineSettings } from '../cli/lib/config-apply-fly-readers.mjs'

const original = () => ({ image: 'registry.example/app:before',
  env: { PORT: '5176', FLY_PROCESS_GROUP: 'app' },
  guest: { cpus: 1, memory_mb: 512 }, mounts: [{ volume: 'volume-example', path: '/srv/data' }],
  metadata: { fly_process_group: 'app', owner: 'example' }, restart: { policy: 'on-failure' } })
const declaration = `app = "example-backend"
[env]
TLDA_SERVER_ENTRY = "classroom"
TLDA_CLASSROOM_DB = "/srv/data/classroom.db"
TLDA_CLASSROOM_FILES_DIR = "/srv/data/projects"
TLDA_CLASSROOM_ROOMS_DIR = "/srv/data/projects"
`

test('Pic preparation pins the four declared settings and preserves every other operational value', () => {
  const config = original(), before = structuredClone(config)
  const expected = structuredClone(config)
  delete expected.image
  const proposed = prepareFlyReaderMachineSettings(config, declaration, 'pic')
  assert.deepEqual(proposed, {
    ...expected,
    env: { ...config.env, TLDA_SERVER_ENTRY: 'classroom', TLDA_CLASSROOM_DB: '/srv/data/classroom.db',
      TLDA_CLASSROOM_FILES_DIR: '/srv/data/projects', TLDA_CLASSROOM_ROOMS_DIR: '/srv/data/projects' },
  })
  assert.deepEqual(config, before)
  assert.deepEqual(validateFlyReaderMachineSettings(config, proposed, 'pic'), proposed)
})

test('a proposed snapshot cannot authorize an unrelated machine or environment change', () => {
  const config = original(), proposed = prepareFlyReaderMachineSettings(config, declaration, 'pic')
  for (const change of [
    value => { value.env.PORT = '9999' },
    value => { value.env.UNRELATED_SETTING = 'unexpected' },
    value => { value.guest.memory_mb = 1024 },
    value => { value.mounts[0].volume = 'another-volume' },
    value => { value.metadata.owner = 'another-owner' },
    value => { value.restart.policy = 'always' },
  ]) {
    const invalid = structuredClone(proposed)
    change(invalid)
    assert.throws(() => validateFlyReaderMachineSettings(config, invalid, 'pic'), /outside the four Pic entry settings/)
  }
  assert.throws(() => validateFlyReaderMachineSettings(config, proposed, 'pic-dev'), /Only the Pic/)
})

test('preparation refuses absent, ambiguous, or non-absolute Pic storage declarations', () => {
  assert.throws(() => prepareFlyReaderMachineSettings(original(), '', 'pic'), /one explicit/)
  assert.throws(() => prepareFlyReaderMachineSettings(original(), declaration + 'TLDA_SERVER_ENTRY = "classroom"\n', 'pic'), /one explicit/)
  assert.throws(() => prepareFlyReaderMachineSettings(original(), declaration.replace('/srv/data/classroom.db', 'classroom.db'), 'pic'), /absolute storage/)
})

test('retained operations and other deployments keep their original settings boundary', () => {
  const config = original(), expected = structuredClone(config)
  delete expected.image
  assert.deepEqual(prepareFlyReaderMachineSettings(config, declaration, 'pic-dev'), expected)
  assert.deepEqual(validateFlyReaderMachineSettings(config, undefined, 'pic'), expected)
  assert.deepEqual(validateFlyReaderMachineSettings(config, expected, 'pic-dev'), expected)
})
