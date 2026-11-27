// Disposable inputs to the real CLI. Only fixture files and the simulated
// supervisor are writable. No deployment module or Darwin operation is run.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'

const userHome = '/Users/skip'
const config = userHome + '/.config/tlda'
const runtime = userHome + '/work/deploy/testing-current'
const root = '/Library/Application Support/tlda/air-daemon/testing'
const installer = userHome + '/work/deploy/_utils/provision-air-teaching-authority.mjs'
const installerHash = '3b833da6148d310d5618018a7aca5fa60eebef21374c9bd385b2f1947115be84'
const helperHash = '6dd9be4a51422719fe42e3c3a2ac36707ea07d90f93bba0752ceb88fd56dad77'
const scheduleHash = 'a4f1bc37d46213c76b20d9e0cd2d603076d9ef9fdb569df249ec43b3c2a9efce'
const origin = 'b6519fda3df0b7d029d4cec9730ecd1f9db00e5f'
const label = 'com.tlda.fleet-daemon.testing'
const receipt = 'fixture: ordinary-v2 receipt'
const specs = [
  ['bin/teaching-window.mjs', '644', helperHash],
  ['config/teaching-windows.json', '600', scheduleHash],
  ['config/deploy.json', '644', createHash('sha256').update('fixture-deploy').digest('hex')],
]
function local(path) {
  if (typeof path !== 'string') return path
  if (path === fileURLToPath(new URL('../../../cli/lib/air-daemon-authority.py', import.meta.url))) return path
  for (const [prefix, folder] of [[config,'config'], [userHome + '/Library','Library'], [runtime,'runtime']]) {
    if (path === prefix || path.startsWith(prefix + '/')) return join(process.cwd(), folder, path.slice(prefix.length))
  }
  if (path.startsWith('/Users/') || path.startsWith('/Library/')) throw Error('unexpected fixture path ' + path)
  return path
}

export function installFixture() {
  const input = JSON.parse(fs.readFileSync(resolve('observations.json'), 'utf8'))
  const project = new URL('../../../', import.meta.url)
  const cli = new URL('cli/tlda.mjs', project).href
  const authority = new URL('cli/lib/air-daemon-authority.mjs', project).href
  const transaction = new URL('cli/lib/air-staged-daemon.mjs', project).href
  const staged = new URL('cli/lib/config-apply-staged-daemon.mjs', project).href
  const helper = new URL('file://' + root + '/bin/teaching-window.mjs').href + '?sha256=' + helperHash
  const data = source => ({url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true})
  const plist = join(process.cwd(), 'Library/LaunchAgents', label + '.plist')
  let loaded = fs.readFileSync(plist, 'utf8')
  let pid = input.existingPid ?? 7001, reads = 0, serviceStopped = false, modernStarted = false
  const log = join(process.cwd(), 'config/fleet-daemon.testing.log')
  const files = specs.map(([path,mode,sha256]) => ({path, mode, sha256,
    bytes: Buffer.byteLength(path.endsWith('deploy.json') ? 'fixture-deploy' : 'fixture-' + path),
    ...(mode === '600' ? {acl:'user:skip allow read'} : {})}))
  const installed = {sourceCommit:'af23938ba27c0b7d7c76e800989ffe8f34786134', evaluatorOrigin:origin, root,
    teachingReceipt:receipt, files}
  function role() {
    const stored = parse(fs.readFileSync(join(process.cwd(), 'config/daemon.yaml'), 'utf8'))
    return {...stored, machineId: input.machineId === null ? undefined : input.machineId ?? stored.machineId,
      environments:{values:{testing:{fleetDaemon:input.daemon !== false}}}}
  }
  function printLoaded() {
    if (!loaded && serviceStopped && input.independentStart && fs.readFileSync(plist, 'utf8').includes(runtime)) {
      loaded=fs.readFileSync(plist,'utf8');pid=9001
      console.log('fixture: independent start')
    }
    if (!loaded) throw Error('Could not find service')
    const strings = section => [...section.matchAll(/<string>(.*?)<\/string>/gs)].map(m => m[1].replaceAll('&quot;','"'))
    const args = strings(loaded.match(/<array>(.*?)<\/array>/s)?.[1] || '')
    const cwd = loaded.match(/WorkingDirectory<\/key>\s*<string>(.*?)</s)?.[1]
    const env = loaded.match(/EnvironmentVariables<\/key>\s*<dict>(.*?)<\/dict>/s)?.[1] || ''
    const vars = [...env.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/gs)].map(m=>m[1]+' => '+m[2])
    return 'state = running\npid = '+pid+'\narguments = {\n'+args.join('\n')+
      '\n}\nworking directory = '+cwd+'\nenvironment = {\n'+vars.join('\n')+'\n}'
  }
  process.getuid = () => 501
  process.kill = (id, signal) => {
    assert.equal(signal, 0)
    if (loaded && pid === id) return true
    throw Object.assign(Error('fixture PID absent'),{code:'ESRCH'})
  }
  function simulate(command, args, options) {
    if (command === '/bin/ls') return input.fileAcl || input.aclAfterStart && modernStarted && args[1].endsWith('/swap')
      ? 'file\n 0: user:owner deny read\n' : 'file\n'
    if (command === '/bin/launchctl' && args[0] === 'managername') return input.manager ?? 'Aqua'
    if (command === '/usr/bin/xcode-select') return '/fixture/developer-tools'
    if (command === '/usr/bin/python3') {
      if (args[3] === '-c') {
        assert.match(args[4], /renamex_np/)
        const [a,b] = args.slice(5).map(local)
        fs.renameSync(a, b+'.exchange')
        fs.renameSync(b, a)
        fs.renameSync(b+'.exchange', b)
        return ''
      }
      assert.deepEqual(args, ['-I','-B','-S','-'])
      assert.equal(createHash('sha256').update(options.input).digest('hex'),'be1116700b6c55dfe51a6fdc4e2d5fd417fe93970b6caa689dd733897f233303')
      assert.deepEqual(options.env, {PATH:'/usr/bin:/bin',LC_ALL:'C'})
      console.log('fixture: reading installed metadata')
      if (input.partial || (input.needsInstall && !fs.existsSync('mock-installed'))) throw Error('fixture: installation incomplete')
      if (input.malformed) return '{}'
      return JSON.stringify({helperSha256:helperHash,scheduleSha256:++reads>1 && input.drift ? 'c'.repeat(64) : scheduleHash})
    }
    if (command === '/usr/bin/plutil') {
      assert.deepEqual(args, ['-lint','-']); assert.match(options.input.toString(), /com.tlda.fleet-daemon.testing/)
      return 'OK'
    }
    if (command === 'ps') return 'node --import tsx '+runtime+'/bin/fleet-daemon.mjs'
    if (command === 'lsof') return 'n'+local(runtime)
    assert.equal(command, 'launchctl')
    const [verb, target] = args
    assert.equal(target, verb === 'bootstrap' ? 'gui/501' : 'gui/501/'+label)
    if (verb === 'print') return printLoaded()
    console.log('fixture: supervisor ' + verb)
    if (verb === 'bootout') {loaded=null;serviceStopped=true;return ''}
    if (verb === 'bootstrap') {
      assert.equal(local(args[2]), plist)
      loaded=fs.readFileSync(plist,'utf8'); pid=input.delayedPid ? null : pid+1
      if (input.oldFails && !loaded.includes(runtime)) {loaded=null; throw Error('fixture: previous bootstrap refused')}
      return ''
    }
    assert.equal(verb,'kickstart')
    const modern = loaded.includes(runtime)
    if (!pid) pid=7002
    if (modern) {modernStarted=true;if(input.replacedPid)pid=9002}
    if (input.concurrent && modern) fs.appendFileSync(local(config+'/daemon.yaml'), '# owner edit\n')
    fs.appendFileSync(log, 'fleet-daemon starting pid='+pid+'\n'+(modern && !input.noWelcome ? 'welcome-received\nconnected work received: 3 projects\n' : 'legacy endpoint HTTP 410\n'))
    return ''
  }
  const fixture = {
    role, local, simulate,
    async importPinnedModule(path, hash) {
      assert.equal(path, installer); assert.equal(hash, installerHash)
      if (input.untrusted) throw Error('fixture: deployment installer digest mismatch')
      return {
        async prepareAirTeachingAuthority(...args) {
          assert.equal(args.length,0); console.log('fixture: prepare only')
          return {admitted:!input.protected, teachingReceipt:input.protected ? 'fixture: protected teaching window' : receipt}
        },
        async applyAirTeachingAuthority(...args) {
          assert.equal(args.length,0); console.log('fixture: apply only')
          if (input.installerError || input.protected) throw Error('fixture: installer refused')
          if (input.needsInstall) fs.writeFileSync('mock-installed','synthetic receipt')
          return { ...installed, status: input.already ? 'authority already installed and inspected; unchanged' : 'authority installed and inspected; daemon unchanged',
            ...(input.noFiles ? {files:[]} : {}) }
        },
      }
    },
    readInstalled(path) {
      const entry = files.find(row=> root+'/'+row.path === path)
      assert.ok(entry)
      return {bytes:Buffer.from(entry.path === 'config/deploy.json' ? (input.wrongBytes ? 'fixture-change' : 'fixture-deploy') : 'fixture-'+entry.path), mode:parseInt(entry.mode,8)}
    },
    fixtureHash(algorithm) {
      return {update(bytes) {
        const spec = specs.slice(0,2).find(row => bytes.toString() === 'fixture-'+row[0])
        return spec ? {digest:()=>spec[2]} : createHash(algorithm).update(bytes)
      }}
    },
    checkTeachingWindow(schedule, options, now, operation) {
      console.log('fixture: evaluated installed v2 authority')
      assert.equal(schedule, root+'/config/teaching-windows.json'); assert.deepEqual(options,{GIT_PUSH_OPTION_COUNT:'0'})
      assert.ok(now instanceof Date); assert.equal(operation,'config-apply')
      if (input.protected || input.protectedAfterStop && serviceStopped) throw Error('fixture: protected teaching window')
      return receipt
    },
  }
  globalThis.airFixture=fixture
  registerHooks({resolve(specifier, context, next) {
    const parent = context.parentURL
    if (![cli, authority, staged, transaction].includes(parent)) return next(specifier, context)
    if (specifier === 'fs' || specifier === 'node:fs') {
      const names = ['openSync','mkdirSync','rmdirSync','unlinkSync','readFileSync','statSync','lstatSync','existsSync','realpathSync']
      return data('export * from "node:fs";import * as fs from "node:fs";'+names.map(n=>
        n === 'lstatSync' && parent === transaction
          ? 'export const lstatSync=p=>{const s=fs.lstatSync(globalThis.airFixture.local(p));s.uid='+JSON.stringify(input.fileUid??501)+';s.gid='+JSON.stringify(process.getgid())+';s.nlink='+JSON.stringify(input.fileLinks??1)+';return s}'
          : n === 'realpathSync' && parent === transaction
          ? 'export const realpathSync=p=>fs.realpathSync(globalThis.airFixture.local(p))===globalThis.airFixture.local(p) ? p : fs.realpathSync(globalThis.airFixture.local(p))'
          : 'export const '+n+'=(p,...args)=>fs.'+n+'(globalThis.airFixture.local(p),...args)').join(';'))
    }
    if (['node:child_process','child_process'].includes(specifier)) return data('export * from "node:child_process";export const execFileSync=globalThis.airFixture.simulate')
    if (specifier === 'os' || specifier === 'node:os') return data('export * from "node:os";export const homedir=()=>"/Users/skip",userInfo=()=>({username:"skip",homedir:"/Users/skip"})')
    if (specifier.endsWith('/shared/config.mjs')) return data('export * from '+JSON.stringify(new URL(specifier,parent).href)+';export const CONFIG_DIR='+JSON.stringify(config)+',getMachineId=()=>'+JSON.stringify(input.identity ?? 'air'))
    if (parent === cli && specifier.endsWith('/daemon-supervision-transition.mjs')) return data('export * from '+JSON.stringify(new URL(specifier,parent).href)+';export const DEFAULT_SUPERVISED_START_TIMEOUT_MS=5')
    if (parent === authority) {
      if (specifier === 'node:process') return data('export default {platform:"darwin",getuid:()=>501,geteuid:()=>'+(input.euid??501)+'}')
      if (specifier === 'node:crypto') return data('export const createHash=globalThis.airFixture.fixtureHash')
      if (specifier.endsWith('/permission-ledger.mjs')) return data('export const readDaemonConfig=globalThis.airFixture.role')
      if (specifier === './pinned-module.mjs') return data('export const importPinnedModule=globalThis.airFixture.importPinnedModule')
      if (specifier === './config-apply-staged-daemon.mjs') return data('import {readStagedDaemonFile as read} from '+JSON.stringify(staged)+';export const readStagedDaemonFile=p=>p.startsWith("/Library/") ? globalThis.airFixture.readInstalled(p) : read(p)')
      if (specifier === helper) return data('export const TEACHING_GUARD_VERSION='+(input.version??2)+',checkTeachingWindow=globalThis.airFixture.checkTeachingWindow')
    }
    return next(specifier,context)
  }})
}
