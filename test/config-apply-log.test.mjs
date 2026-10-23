import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, readdirSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('apply log retains stdout, stderr and exit status and prints its path last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'config-apply-log-'))
  const moduleUrl = new URL('../cli/lib/config-apply-log.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {beginConfigApplyLog} from ${JSON.stringify(moduleUrl)};
    beginConfigApplyLog(${JSON.stringify(dir)});
    console.log('apply stdout'); console.error('apply stderr'); process.exit(7);
  `], {encoding: 'utf8'})
  assert.equal(child.status, 7)
  const file = join(dir, 'config-apply', readdirSync(join(dir, 'config-apply'))[0])
  const text = readFileSync(file, 'utf8')
  assert.match(text, /apply stdout\napply stderr/)
  assert.match(text, /config apply exit=7/)
  assert.equal(text.trim().split('\n').at(-1), `Apply log: ${file}`)
  assert.equal(child.stderr.trim().split('\n').at(-1), `Apply log: ${file}`)
  assert.equal(statSync(file).mode & 0o777, 0o600)
})
