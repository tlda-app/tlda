import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readDaemonConfig } from '../../agent-launch/permission-ledger.mjs'
import { CONFIG_DIR, getActiveEnvName, getMachineId } from '../../shared/config.mjs'
import { fleetDaemonEnvironmentNames } from '../../shared/daemon-config-schema.mjs'
import { assertOwnerCapableLaunchdManager } from './config-apply-transition.mjs'

const root = '/Library/Application Support/tlda/air-daemon/testing'
const configDir = '/Users/skip/.config/tlda'
const stdio = { encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }

function checkAirRole(config) {
  // The standard machine identity can be supplied by the owner's environment.
  // A contradictory stored identity refuses. Neither supplies teaching inputs.
  if (getMachineId() !== 'air' || (config.machineId !== undefined && config.machineId !== 'air')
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

// Ordinary config apply stops here for this selector. Preflight only reads the
// installed inputs. Its output cannot authorize installation or activate a job.
export async function applyAirDaemonAuthority(args) {
  const dryRun = args.includes('--dry-run')
  const selection = args.filter(arg => arg !== '--dry-run')
  if (selection.length !== 2 || selection[0] !== '--only' || selection[1] !== 'air-daemon-authority'
      || args.length !== (dryRun ? 3 : 2)) {
    throw new Error('Air authority accepts only --only air-daemon-authority and optional --dry-run')
  }
  if (!dryRun) throw new Error('Air authority installation requires the deployment-owned attended installer, which is not connected')
  return inspectAirDaemonAuthority(getActiveEnvName())
}

export async function inspectAirDaemonAuthority(envName) {
  if (envName !== 'testing') throw new Error('This selector inspects only the Air testing daemon')
  if (process.platform !== 'darwin' || process.getuid() !== 501 || process.geteuid() !== 501 || userInfo().username !== 'skip') {
    throw new Error('Air authority inspection requires the unprivileged Darwin owner Skip (UID 501)')
  }
  if (CONFIG_DIR !== configDir || userInfo().homedir !== '/Users/skip') throw new Error('Air authority requires the fixed owner configuration')
  checkAirRole(readDaemonConfig(configDir + '/daemon.yaml'))
  assertOwnerCapableLaunchdManager(execFileSync('/bin/launchctl', ['managername'], stdio))
  // The system python3 shim needs developer tools. Refuse a missing selection
  // before invoking the shim. Neither subprocess receives the caller's PATH.
  execFileSync('/usr/bin/xcode-select', ['-p'], stdio)
  const inspector = fileURLToPath(new URL('./air-daemon-authority.py', import.meta.url))
  const inspect = () => {
    const pins = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B', '-S', inspector], stdio))
    if (!pins || Object.keys(pins).sort().join(',') !== 'helperSha256,scheduleSha256'
        || ![pins.helperSha256, pins.scheduleSha256].every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))) {
      throw new Error('Incomplete installed authority inspection')
    }
    return pins
  }
  const before = inspect()
  const helper = pathToFileURL(root + '/bin/teaching-window.mjs')
  helper.searchParams.set('sha256', before.helperSha256)
  const receipt = previewAirTeachingWindow(await import(helper.href))
  const after = inspect()
  if (before.helperSha256 !== after.helperSha256 || before.scheduleSha256 !== after.scheduleSha256) {
    throw new Error('Air authority changed during inspection')
  }
  return 'Read-only inspection of com.tlda.fleet-daemon.testing: ' + receipt +
    '\nInstalled evaluator SHA-256 ' + after.helperSha256 + '\nInstalled schedule SHA-256 ' + after.scheduleSha256 +
    '\nInstallation and daemon readiness require separate evidence.'
}
