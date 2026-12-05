import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchMintProcess } from '../agent-launch/index.mjs'
import { nicedAgentCommand, spawnTmux } from '../agent-launch/tmux.mjs'
import { wrapSandboxCmd } from '../agent-launch/fence.mjs'

const marker = 'harmless-launch-argv-control'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-launch-argv-'))
const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN
const socket = `tlda-argv-control-${process.pid}`
const sq = value => `'${String(value).replace(/'/g, `'\\''`)}'`
// The selected credential is the account's token (the account switch wins over a
// token the launcher's shell exports), so the marker is the account's, and the
// inherited variable holds something else. Declared here so the launch never
// reads this machine's real switch or tokens.
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'inherited-shell-token'
const tokenFile = path.join(dir, 'account-token')
fs.writeFileSync(tokenFile, `${marker}\n`, { mode: 0o600 })
const accounts = { claude: { default: 'only', values: { only: { configRoot: path.join(dir, 'accounts'), token: tokenFile } } } }
try {
  const executable = path.join(dir, 'claude')
  fs.writeFileSync(executable, `#!${process.execPath}
const {execFileSync}=require('node:child_process');
const fs=require('node:fs');
const marker=${JSON.stringify(marker)};
const ps=execFileSync('ps',['-eo','pid,ppid,args'],{encoding:'utf8'});
const rows=new Map(ps.split('\\n').map(line=>line.trim().match(/^(\\d+)\\s+(\\d+)\\s+(.+)$/)).filter(Boolean).map(m=>[Number(m[1]),{parent:Number(m[2]),args:m[3]}]));
let pid=process.pid, exposed=false, ancestors=0;
while(rows.has(pid)){const row=rows.get(pid);exposed ||= row.args.includes(marker);pid=row.parent;ancestors++;}
fs.writeFileSync(process.env.CONTROL_RESULT,JSON.stringify({received:process.env.CLAUDE_CODE_OAUTH_TOKEN===marker,exposed,ancestors,cwd:process.cwd(),args:process.argv.slice(2)}));
if(process.env.CONTROL_STAY==='1') setInterval(()=>{},1000);
`, { mode: 0o700 })

  const exposedFile = path.join(dir, 'known-exposed.json')
  execFileSync('/bin/zsh', ['-c', `CLAUDE_CODE_OAUTH_TOKEN=${sq(marker)} CONTROL_RESULT=${sq(exposedFile)} ${sq(executable)}; :`])
  const exposed = JSON.parse(fs.readFileSync(exposedFile, 'utf8'))
  assert.equal(exposed.exposed, true, 'the process-argument detector must catch a deliberately exposed harmless marker')
  assert.ok(exposed.ancestors >= 2, 'the detector must actually parse the harness and its parent')

  let lastParams
  for (const fenced of [false, true]) {
    const resultFile = path.join(dir, `result-${fenced}.json`)
    let scriptPath = null
    const params = {
      mintId: 'mint-argv-control', fleetId: 'fleet:argv-control', name: 'argv-control',
      kind: 'claude', requestedKind: 'claude',
      modelSpec: { alias: 'test-claude', id: 'test-claude', harness: 'claude', provider: 'test',
        harnessOptions: { env: { PATH: `${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin`, CONTROL_RESULT: resultFile, CONTROL_STAY: '1' } } },
      cwd: dir, exactTmuxSession: true, tmuxSession: 'fleet-argv-control',
      permissionGrant: { profile: 'test' },
      permissionSet: { name: 'test', operations: {
        read: { allow: ['cwd'], deny: [] }, write: { allow: ['cwd'], deny: [] }, spawn: { allow: [], deny: [] },
      } },
      acknowledgeNoSecurity: true, config: { accounts }, activeEnvName: 'testing', machineId: 'testbox',
      recordPreSpawnSession: async () => {},
      _deps: { resolveApi: () => 'https://example.invalid', resolveDnsAlias: async () => null,
        spawnTmux: async (_session, cwd, command, options) => {
          assert.equal(options.crashLogPath, undefined, 'normal mint keeps main\'s direct launch route; diagnostics must not opt it into a shell')
          assert.ok(!command.includes(marker), 'the launcher must not pass credential values in the command argument')
          scriptPath = command.match(/source '([^']+)'/)?.[1]
          assert.ok(scriptPath, 'the command references its private source script')
          assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o600)
          let cmd = command
          if (fenced) cmd = wrapSandboxCmd(cmd, {
            harness: 'claude', workspace: cwd, permission_grant: { profile: 'test' },
            runner: { command: '/bin/zsh', args: ['-lc', '{cmd}'] },
          }, { enforce: true })
          assert.ok(!nicedAgentCommand(cmd).includes(marker), 'outer and nested shell arguments must omit the marker')
          await spawnTmux(`argv-control-${fenced}`, cwd, cmd, { autoDismiss: false, tmuxSocket: socket, sendKeys: fenced })
          const deadline = Date.now() + 10_000
          while (!fs.existsSync(resultFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
          assert.ok(fs.existsSync(resultFile), 'the real tmux-launched harness must produce its result')
          return true
        },
      },
    }
    lastParams = params
    await launchMintProcess(params)
    const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
    assert.equal(result.received, true, 'the selected credential still reaches the harness environment')
    assert.equal(result.exposed, false, 'no harness ancestor may expose the marker in argv')
    assert.equal(result.cwd, fs.realpathSync(dir))
    assert.ok(result.args.includes('--model'))
    assert.ok(result.args.includes('test-claude'))
    assert.ok(result.args.includes('--session-id'))
    assert.equal(fs.existsSync(scriptPath), false, 'the consumed command script must remove itself')
  }

  for (const throws of [false, true]) {
    let failedScript
    lastParams._deps.spawnTmux = async (_session, _cwd, command) => {
      failedScript = command.match(/source '([^']+)'/)?.[1]
      assert.ok(fs.existsSync(failedScript))
      if (throws) throw new Error('deliberate launch refusal')
      return false
    }
    await assert.rejects(launchMintProcess(lastParams), /already has a live pane .*; a launch never replaces a live pane|deliberate launch refusal/)
    assert.equal(fs.existsSync(failedScript), false, 'a declined or throwing launch must remove its unconsumed script')
  }
  console.log('ok: selected Claude credential reaches the harness without entering shell argv, fenced and unfenced')
} finally {
  try {
    execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    // The red control can fail before this disposable server has been created.
    if (!/no server running|No such file or directory/.test(String(error.stderr || ''))) throw error
  }
  if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous
  fs.rmSync(dir, { recursive: true, force: true })
}
