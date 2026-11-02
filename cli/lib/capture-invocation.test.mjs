import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

for (const runner of ['deck-capture', 'document-view-capture']) {
  test(`${runner}: direct and symlink launches validate arguments and write the failure`, () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tlda-capture-invocation-'))
    try {
      const current = join(scratch, 'current')
      symlinkSync(root, current, 'dir')
      for (const [kind, base] of [['direct', root], ['symlink', current]]) {
        const out = join(scratch, kind)
        const child = spawnSync(process.execPath, [join(base, `cli/lib/${runner}.mjs`), '--out', out], { encoding: 'utf8', timeout: 10000 })
        assert.ifError(child.error)
        assert.equal(child.status, 1, `${kind}: ${child.stderr}`)
        assert.match(child.stderr, /failed: missing --server/)
        assert.deepEqual(JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')), { ok: false, error: 'missing --server' })
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test(`${runner}: imports remain inert with absent, missing, and other entry points`, () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tlda-capture-import-'))
    try {
      const url = pathToFileURL(join(root, `cli/lib/${runner}.mjs`)).href
      for (const entry of [undefined, join(scratch, 'missing.mjs'), fileURLToPath(import.meta.url)]) {
        const out = join(scratch, 'result')
        const script = `process.argv = ['node', ${JSON.stringify(entry)}, '--out', ${JSON.stringify(out)}]; await import(${JSON.stringify(url)}); console.log('imported')`
        const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 10000 })
        assert.ifError(child.error)
        assert.equal(child.status, 0, child.stderr)
        assert.equal(child.stdout, 'imported\n')
        assert.equal(child.stderr, '')
        assert.equal(existsSync(out), false)
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}
