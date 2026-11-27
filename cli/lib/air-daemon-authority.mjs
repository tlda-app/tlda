import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readDaemonConfig } from '../../agent-launch/permission-ledger.mjs'
import { CONFIG_DIR, getActiveEnvName, getMachineId } from '../../shared/config.mjs'
import { fleetDaemonEnvironmentNames } from '../../shared/daemon-config-schema.mjs'
import { assertOwnerCapableLaunchdManager } from './config-apply-transition.mjs'
import { importPinnedModule } from './pinned-module.mjs'
import { readStagedDaemonFile } from './config-apply-staged-daemon.mjs'

// Reviewed deployment-utils af23938ba27c0b7d7c76e800989ffe8f34786134.
const installerPath = '/Users/skip/work/deploy/_utils/provision-air-teaching-authority.mjs'
const installerHash = '3b833da6148d310d5618018a7aca5fa60eebef21374c9bd385b2f1947115be84'
const evaluatorOrigin = 'b6519fda3df0b7d029d4cec9730ecd1f9db00e5f'
const helperHash = '6dd9be4a51422719fe42e3c3a2ac36707ea07d90f93bba0752ceb88fd56dad77'
const scheduleHash = 'a4f1bc37d46213c76b20d9e0cd2d603076d9ef9fdb569df249ec43b3c2a9efce'
const files = [
  ['bin/teaching-window.mjs', '644', helperHash],
  ['config/teaching-windows.json', '600', scheduleHash],
  ['config/deploy.json', '644'],
]
const root = '/Library/Application Support/tlda/air-daemon/testing'
const configDir = '/Users/skip/.config/tlda'
const stdio = { encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }

function checkAirRole(config) {
  if (getMachineId() !== 'air' || config.machineId !== 'air'
      || !fleetDaemonEnvironmentNames(config.environments?.values).includes('testing')) {
    throw new Error('Expected the installed air machine declaration and testing daemon')
  }
}

function previewAirTeachingWindow(evaluator) {
  if (evaluator.TEACHING_GUARD_VERSION !== 2 || typeof evaluator.checkTeachingWindow !== 'function') {
    throw new Error('Expected teaching evaluator protocol version 2')
  }
  // Same v2 operation as ordinary config apply. No override in this preview.
  const receipt = evaluator.checkTeachingWindow(root + '/config/teaching-windows.json', { GIT_PUSH_OPTION_COUNT: '0' }, new Date(), 'config-apply')
  if (typeof receipt !== 'string' || !receipt.trim()) throw new Error('Teaching evaluator did not return a receipt')
  return receipt
}

function checkReceipt(value) {
  if (!value || value.root !== root || value.evaluatorOrigin !== evaluatorOrigin
      || typeof value.sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(value.sourceCommit)
      || typeof value.teachingReceipt !== 'string' || !value.teachingReceipt.trim()
      || !Array.isArray(value.files) || value.files.length !== files.length) {
    throw new Error('Incomplete deployment authority receipt')
  }
  for (const [path, mode, pin] of files) {
    const entry = value.files.find(item => item?.path === path)
    if (!entry || entry.mode !== mode || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0
        || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256) || (pin && pin !== entry.sha256)
        || entry.acl !== (mode === '600' ? 'user:skip allow read' : undefined)) {
      throw new Error('Invalid deployment authority file receipt: ' + path)
    }
  }
}
export async function applyAirDaemonAuthority(args) {
  const dryRun = args.includes('--dry-run')
  const selection = args.filter(arg => arg !== '--dry-run')
  if (selection.length !== 2 || selection[0] !== '--only' || selection[1] !== 'air-daemon-authority'
      || args.length !== (dryRun ? 3 : 2)) {
    throw new Error('Air authority accepts only --only air-daemon-authority and optional --dry-run')
  }
  const envName = getActiveEnvName()
  requireAirOwner(envName)
  const installer = await importPinnedModule(installerPath, installerHash)
  if (typeof installer.prepareAirTeachingAuthority !== 'function' || typeof installer.applyAirTeachingAuthority !== 'function') {
    throw new Error('Deployment installer lacks its reviewed interface')
  }
  if (dryRun) {
    const plan = await installer.prepareAirTeachingAuthority()
    if (typeof plan?.admitted !== 'boolean' || typeof plan.teachingReceipt !== 'string' || !plan.teachingReceipt.trim()) {
      throw new Error('Invalid deployment authority plan')
    }
    if (!plan.admitted) throw new Error('Teaching admission refused: ' + plan.teachingReceipt)
    return 'Read-only authority plan for com.tlda.fleet-daemon.testing: ' + plan.teachingReceipt +
      '\nInstallation and daemon readiness require separate evidence.'
  }
  const installed = await installer.applyAirTeachingAuthority()
  if (!['authority installed and inspected; daemon unchanged', 'authority already installed and inspected; unchanged'].includes(installed?.status)) {
    throw new Error('No installed authority receipt')
  }
  checkReceipt(installed)
  const inspection = await inspectAirDaemonAuthority(envName)
  for (const entry of installed.files) {
    const { bytes, mode } = readStagedDaemonFile(root + '/' + entry.path)
    if (bytes.length !== entry.bytes || mode.toString(8) !== entry.mode || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
      throw new Error('Installed state differs from deployment receipt: ' + entry.path)
    }
  }
  return installed.status + '\n' + inspection
}

function requireAirOwner(envName) {
  if (envName !== 'testing') throw new Error('This selector inspects only the Air testing daemon')
  if (process.platform !== 'darwin' || process.getuid() !== 501 || process.geteuid() !== 501 || userInfo().username !== 'skip') {
    throw new Error('Air authority inspection requires the unprivileged Darwin owner Skip (UID 501)')
  }
  if (CONFIG_DIR !== configDir || userInfo().homedir !== '/Users/skip') throw new Error('Air authority requires the fixed owner configuration')
  checkAirRole(readDaemonConfig(configDir + '/daemon.yaml'))
  assertOwnerCapableLaunchdManager(execFileSync('/bin/launchctl', ['managername'], stdio))
}

export async function inspectAirDaemonAuthority(envName) {
  requireAirOwner(envName)
  // The system python3 shim needs developer tools. Refuse a missing selection
  // before invoking the shim. Neither subprocess receives the caller's PATH.
  execFileSync('/usr/bin/xcode-select', ['-p'], stdio)
  const inspector = fileURLToPath(new URL('./air-daemon-authority.py', import.meta.url))
  const source = readStagedDaemonFile(inspector).bytes
  if (createHash('sha256').update(source).digest('hex') !== 'be1116700b6c55dfe51a6fdc4e2d5fd417fe93970b6caa689dd733897f233303') {
    throw new Error('Air native inspector differs from the reviewed source')
  }
  const inspect = () => {
    const pins = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B', '-S', '-'], {
      ...stdio, input: source, stdio: ['pipe', 'pipe', 'pipe'],
    }))
    if (!pins || Object.keys(pins).sort().join(',') !== 'helperSha256,scheduleSha256'
        || ![pins.helperSha256, pins.scheduleSha256].every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))) {
      throw new Error('Incomplete installed authority inspection')
    }
    return pins
  }
  const before = inspect()
  if (before.helperSha256 !== helperHash || before.scheduleSha256 !== scheduleHash) throw new Error('Installed authority differs from reviewed deployment pins')
  const helper = pathToFileURL(root + '/bin/teaching-window.mjs')
  helper.searchParams.set('sha256', helperHash)
  const receipt = previewAirTeachingWindow(await import(helper.href))
  const after = inspect()
  if (before.helperSha256 !== after.helperSha256 || before.scheduleSha256 !== after.scheduleSha256) {
    throw new Error('Air authority changed during inspection')
  }
  return 'Read-only inspection of com.tlda.fleet-daemon.testing: ' + receipt +
    '\nInstalled evaluator SHA-256 ' + after.helperSha256 + '\nInstalled schedule SHA-256 ' + after.scheduleSha256 +
    '\nInstallation and daemon readiness require separate evidence.'
}
