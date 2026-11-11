import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareRenvEnvironment } from './build-renv.mjs'

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'tlda-renv-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const first = join(base, 'instance-one')
  const second = join(base, 'instance-two')
  const bytes = JSON.stringify({ R: { Version: '4.6.1' }, Packages: {} })
  for (const path of [first, second]) {
    await mkdir(path)
    await writeFile(join(path, 'renv.lock'), bytes)
  }
  return { first, second, options: { name: 'course:deck', cacheRoot: join(base, 'cache'), env: {}, log() {} } }
}

test('projects share a restored library by lockfile and R runtime; reuse refreshes its idle age', async t => {
  const { first, second, options } = await setup(t)
  const restores = []
  let version = '4.6.1'
  let platform = 'example-platform'
  const run = async (_file, args, settings) => {
    if (args[2].startsWith('cat(')) return { stdout: `${version}\n${platform}\n/example/R/bin` }
    restores.push(settings.env.RENV_PATHS_LIBRARY)
    return { stdout: '' }
  }
  const a = await prepareRenvEnvironment({ ...options, projectDir: first, run })
  const old = new Date(Date.now() - 10 * 86400000)
  await utimes(a.RENV_PATHS_LIBRARY, old, old)
  const beforeReuse = Date.now()
  const b = await prepareRenvEnvironment({ ...options, projectDir: second, name: 'other', run })
  assert.equal(a.RENV_PATHS_LIBRARY, b.RENV_PATHS_LIBRARY)
  assert.equal(a.QUARTO_R, '/example/R/bin', 'Quarto must use the R that restored the library')
  assert.equal(restores.length, 1)
  assert.ok((await stat(a.RENV_PATHS_LIBRARY)).mtimeMs >= beforeReuse - 1)
  await writeFile(join(second, 'renv.lock'), JSON.stringify({ R: { Version: '4.6.1' }, Packages: { knitr: { Version: '1.51' } } }))
  const changed = await prepareRenvEnvironment({ ...options, projectDir: second, run })
  const other = await prepareRenvEnvironment({ ...options, projectDir: second, name: 'other', run })
  assert.notEqual(changed.RENV_PATHS_LIBRARY, a.RENV_PATHS_LIBRARY)
  assert.equal(other.RENV_PATHS_LIBRARY, changed.RENV_PATHS_LIBRARY)
  assert.equal(restores.length, 2)
  version = '4.6.2'
  const newerR = await prepareRenvEnvironment({ ...options, projectDir: second, run })
  assert.notEqual(newerR.RENV_PATHS_LIBRARY, changed.RENV_PATHS_LIBRARY)
  platform = 'other-platform'
  const otherPlatform = await prepareRenvEnvironment({ ...options, projectDir: second, run })
  assert.notEqual(otherPlatform.RENV_PATHS_LIBRARY, newerR.RENV_PATHS_LIBRARY)
  assert.equal(restores.length, 4)
})

test('an incompatible R refuses before restore and a failed restore is retried', async t => {
  const { first, options } = await setup(t)
  let version = '4.1.2'
  let attempts = 0
  const run = async (_file, args) => {
    if (args[2].startsWith('cat(')) return { stdout: `${version}\nexample-platform\n/example/R/bin` }
    attempts++
    if (attempts === 1) throw Object.assign(new Error('restore failed'), { code: 1, stderr: 'package unavailable' })
    return { stdout: '' }
  }
  const prepare = () => prepareRenvEnvironment({ ...options, projectDir: first, run })
  await assert.rejects(prepare(), /records R 4.6.1.*R 4.1.2/)
  assert.equal(attempts, 0)
  version = '4.6.1'
  await assert.rejects(prepare(), /exited with status 1[\s\S]*package unavailable/)
  await prepare()
  await prepare()
  assert.equal(attempts, 2, 'only a successful restore may mark this library reusable')
})

test('concurrent builds restore once and a project without a lockfile keeps its environment', async t => {
  const { first, second, options } = await setup(t)
  let attempts = 0
  const run = async (_file, args) => {
    if (args[2].startsWith('cat(')) return { stdout: '4.6.1\nexample-platform\n/example/R/bin' }
    attempts++
    await new Promise(resolve => setTimeout(resolve, 50))
    return { stdout: '' }
  }
  const result = await Promise.all([first, second].map(projectDir => prepareRenvEnvironment({ ...options, projectDir, run })))
  assert.equal(attempts, 1)
  assert.equal(result[0].RENV_PATHS_LIBRARY, result[1].RENV_PATHS_LIBRARY)
  await rm(join(first, 'renv.lock'))
  assert.equal(await prepareRenvEnvironment({ ...options, projectDir: first, run: () => assert.fail('R must not start') }), options.env)
})
