import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import test from 'node:test'
import { installFlyConfig } from '../scripts/install-fly-config.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'fly-private-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'private')
  const instances = ['course', 'preview'].map(deployment => ({ deployment, installed: join(root, deployment) }))
  for (const { deployment, installed } of instances) {
    const dir = join(source, deployment)
    mkdirSync(dir, { recursive: true }); mkdirSync(installed)
    writeFileSync(join(dir, 'server.yaml'), 'tokenGating: true\ntokensFromEnvironmentOnly: true\n')
    writeFileSync(join(dir, 'daemon.yaml'), `environments:\n  default: ${deployment}\n  values:\n    ${deployment}:\n      database: https://${deployment}.operator.local\n      store: https://${deployment}.operator.local\n      licenseKey: ""\n`)
    for (const file of ['server.yaml', 'daemon.yaml']) copyFileSync(join(dir, file), join(installed, file))
  }
  return { root, source, instances }
}

test('complete private pairs preserve effective config, separate stores and unrelated data', t => {
  const { source, instances } = setup(t)
  writeFileSync(join(instances[0].installed, 'fleet.db'), 'keep data')
  writeFileSync(join(instances[0].installed, 'server.yaml'), '# older comment\ntokenGating: true\ntokensFromEnvironmentOnly: true\n')
  const before = instances.flatMap(item => ['server.yaml', 'daemon.yaml'].map(file => [join(item.installed, file), readFileSync(join(item.installed, file))]))
  assert.deepEqual(installFlyConfig(source, instances), { instances: ['course', 'preview'], dryRun: false })
  for (const [file, bytes] of before) assert.deepEqual(readFileSync(file), bytes)
  assert.equal(readFileSync(join(instances[0].installed, 'fleet.db'), 'utf8'), 'keep data')
})

function limitedBoot(source, instances) {
  return spawnSync('/bin/sh', ['-c', 'ulimit -f 2; exec "$@"', 'limited-boot', process.execPath,
    new URL('../scripts/install-fly-config.mjs', import.meta.url).pathname,
    source, ...instances.flatMap(item => [item.deployment, item.installed])], { encoding: 'utf8' })
}

test('equivalent accepted pairs are not rewritten under an actual file-size limit', t => {
  const { source, instances } = setup(t)
  const file = join(source, 'course/server.yaml')
  writeFileSync(file, '# ' + 'large accepted comment '.repeat(1800) + '\n' + readFileSync(file, 'utf8'))
  copyFileSync(file, join(instances[0].installed, 'server.yaml'))
  const before = readFileSync(join(instances[0].installed, 'server.yaml'))
  const result = limitedBoot(source, instances)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readFileSync(join(instances[0].installed, 'server.yaml')), before)
  assert.equal(installFlyConfig(source, instances, { dryRun: true }).dryRun, true)
})

test('actual write failure leaves no partial fresh pair and preserves accepted peers', t => {
  const { source, instances } = setup(t)
  const accepted = join(instances[0].installed, 'server.yaml'), before = readFileSync(accepted)
  const fresh = instances[1]
  for (const file of ['server.yaml', 'daemon.yaml']) rmSync(join(fresh.installed, file))
  const file = join(source, 'preview/server.yaml')
  writeFileSync(file, '# ' + 'large staged comment '.repeat(1800) + '\n' + readFileSync(file, 'utf8'))
  const result = limitedBoot(source, instances)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /EFBIG|file too large/i)
  assert.deepEqual(readFileSync(accepted), before)
  for (const file of ['server.yaml', 'daemon.yaml']) assert.equal(existsSync(join(fresh.installed, file)), false)
  assert.equal(installFlyConfig(source, instances, { dryRun: true }).dryRun, true)
  installFlyConfig(source, instances)
  for (const file of ['server.yaml', 'daemon.yaml']) assert.deepEqual(readFileSync(join(fresh.installed, file)), readFileSync(join(source, 'preview', file)))
})

test('real boot command dry run reads complete pairs without applying environment overlays', t => {
  const { source, instances } = setup(t)
  const output = execFileSync(process.execPath, [new URL('../scripts/install-fly-config.mjs', import.meta.url).pathname,
    source, ...instances.flatMap(item => [item.deployment, item.installed]), '--dry-run'], {
    encoding: 'utf8', env: { ...process.env, TLDA_CLASSROOM_READER_URLS: 'not JSON', TLDA_PROMOTION_SOURCE_URL: '__unused__' },
  })
  assert.equal(JSON.parse(output).dryRun, true)
})

test('private drift in preview refuses before either instance changes', t => {
  const { source, instances } = setup(t)
  const first = join(instances[0].installed, 'server.yaml')
  writeFileSync(first, '# retain this exact file on refusal\ntokenGating: true\ntokensFromEnvironmentOnly: true\n')
  const before = readFileSync(first)
  writeFileSync(join(source, 'preview/server.yaml'), 'tokenGating: false\n')
  assert.throws(() => installFlyConfig(source, instances), /source\/installed drift/)
  assert.deepEqual(readFileSync(first), before)
})

test('missing, partial, empty and example declarations never fall back', t => {
  const { root, source, instances } = setup(t)
  assert.throws(() => installFlyConfig(join(root, 'absent'), instances), /ENOENT/)
  const file = join(source, 'preview/server.yaml')
  rmSync(file)
  assert.throws(() => installFlyConfig(source, instances), /ENOENT/)
  writeFileSync(file, '{}\n')
  assert.throws(() => installFlyConfig(source, instances), /complete configuration/)
  writeFileSync(file, 'deepgramBridgeUrl: wss://bridge.example.com\n')
  assert.throws(() => installFlyConfig(source, instances), /example destination/)
  writeFileSync(file, 'deepgramBridgeUrl: __PRIVATE_BRIDGE__\n')
  assert.throws(() => installFlyConfig(source, instances), /placeholder/)
  assert.equal(existsSync(join(root, 'absent')), false)
})

test('installed drift and shared instance directories are refused', t => {
  const { source, instances } = setup(t)
  assert.throws(() => installFlyConfig(source, [instances[0], { ...instances[1], installed: instances[0].installed }]), /must be separate/)
  writeFileSync(join(instances[0].installed, 'server.yaml'), 'tokenGating: false\n')
  assert.throws(() => installFlyConfig(source, instances, { dryRun: true }), /source\/installed drift/)
})

test('entrypoint selects private YAML, retains public branding, and installs preview only once', () => {
  const source = readFileSync(new URL('../scripts/fly-entrypoint-live.sh', import.meta.url), 'utf8')
  assert.match(source, /set -- \/opt\/tlda\/config\/deployments/)
  assert.match(source, /node \/app\/scripts\/install-fly-config.mjs "\$@"/)
  assert.doesNotMatch(source, /install-private-environment-url|cp "\$(?:DEPLOYMENT_DIR|PREVIEW_SRC)\/(?:server|daemon).yaml"/)
  assert.match(source, /cp -R "\$DEPLOYMENT_DIR\/dist-overrides\/\." \/app\/dist\//)
  assert.match(source, /export TLDA_PREVIEW_DESTINATION="\$PREVIEW_SRC"/)
})
