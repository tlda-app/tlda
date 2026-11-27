// Loaded only by the disposable CLI test. Intercept the observer's Darwin
// inputs before it can consult any native utility or installed teaching file.
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export function installFixture() {
  const input = JSON.parse(readFileSync(resolve('observations.json'), 'utf8'))
  const observer = new URL('../../../cli/lib/air-daemon-authority.mjs', import.meta.url).href
  const data = source => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true })
  const roleConfig = { environments: { values: { testing: { fleetDaemon: input.daemon !== false } } }, machineId: input.machineId }
  const root = '/Library/Application Support/tlda/air-daemon/testing'
  const helper = new URL('file://' + root + '/bin/teaching-window.mjs').href + '?sha256=' + 'a'.repeat(64)

  registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL !== observer) return next(specifier, context)
    switch (specifier) {
      case 'node:process':
        return data('export default {platform:"darwin",getuid:()=>501,geteuid:()=>' + (input.euid ?? 501) + '}')
      case 'node:os':
        return data('export const userInfo=()=>({username:"skip",homedir:"/Users/skip"})')
      case '../../shared/config.mjs':
        return data('export {getActiveEnvName} from ' + JSON.stringify(new URL(specifier, observer).href) +
          '; export const CONFIG_DIR="/Users/skip/.config/tlda",getMachineId=()=>' + JSON.stringify(input.identity ?? 'air'))
      case '../../agent-launch/permission-ledger.mjs':
        return data(`export function readDaemonConfig(file) {
          if(file !== '/Users/skip/.config/tlda/daemon.yaml') throw Error('unexpected daemon config')
          return ${JSON.stringify(roleConfig)}
        }`)
      case 'node:child_process':
        return data(`
          import assert from 'node:assert/strict'
          let reads = 0
          export function execFileSync(command, args, options) {
            console.log('fixture: owner inspection call')
            assert.deepEqual(options.env, {PATH:'/usr/bin:/bin', LC_ALL:'C'})
            assert.equal(options.cwd, '/')
            if (command === '/bin/launchctl') {
              assert.deepEqual(args, ['managername'])
              return ${JSON.stringify(input.manager ?? 'Aqua')}
            }
            if (command === '/usr/bin/xcode-select') {
              assert.deepEqual(args, ['-p'])
              return '/fixture/developer-tools'
            }
            assert.equal(command, '/usr/bin/python3')
            assert.deepEqual(args.slice(0,-1), ['-I','-B','-S'])
            assert.equal(args.length, 4)
            assert.ok(args[3].endsWith('/cli/lib/air-daemon-authority.py'))
            console.log('fixture: reading installed metadata')
            if (${Boolean(input.partial)}) throw Error('fixture: installation incomplete')
            if (${Boolean(input.malformed)}) return '{}'
            reads++
            return JSON.stringify({helperSha256:'a'.repeat(64), scheduleSha256:
              (reads > 1 && ${Boolean(input.drift)} ? 'c' : 'b').repeat(64)})
          }`)
      case helper:
        return data(`
          import assert from 'node:assert/strict'
          console.log('fixture: opened pinned evaluator')
          export const TEACHING_GUARD_VERSION = ${input.version ?? 2}
          export function checkTeachingWindow(schedule, options, now, operation) {
            assert.equal(schedule, ${JSON.stringify(root + '/config/teaching-windows.json')})
            assert.deepEqual(options, {GIT_PUSH_OPTION_COUNT:'0'})
            assert.ok(now instanceof Date)
            assert.equal(operation, 'config-apply')
            if (${Boolean(input.protected)}) throw Error('fixture: protected teaching window')
            return 'fixture: ordinary-v2 receipt'
          }`)
    }
    if (specifier.startsWith('file:')) throw Error('unexpected installed file reference')
    return next(specifier, context)
  } })
}
