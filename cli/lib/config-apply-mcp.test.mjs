import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applyMcpConfigPlan, planMcpConfigApply, reconcileCodexMcpText, reconcileJsonMcpText } from './config-apply-mcp.mjs'

const mcp = { command: '/opt/example/node', args: ['/opt/example/release/mcp-server/index.mjs'] }
const source = `# operator settings\nmodel = "example"\n\n[mcp_servers.tlda]\ncommand = "node" # executable\nargs = [\n  # "keep this comment"\n  '/opt/example/source/mcp-server/index.mjs',\n]\ntool_timeout_sec = 30\n\n[mcp_servers.tlda.env]\nCUSTOM = "retain"\n\n[mcp_servers.other]\ncommand = "other"\nargs = ["stay"]\n`

test('Codex reconciliation repairs source paths while preserving other text and comments', () => {
  const after = reconcileCodexMcpText(source, mcp)
  const expected = source.replace('command = "node"', `command = ${JSON.stringify(mcp.command)}`)
    .replace("'/opt/example/source/mcp-server/index.mjs'", JSON.stringify(mcp.args[0]))
    .replace('[mcp_servers.tlda.env]', 'required = true\n[mcp_servers.tlda.env]')
  assert.equal(after, expected)
  assert.equal(reconcileCodexMcpText(after, mcp), after)
  assert.equal(reconcileCodexMcpText('[mcp_servers.tlda]', mcp), `[mcp_servers.tlda]\ncommand = ${JSON.stringify(mcp.command)}\nargs = ${JSON.stringify(mcp.args)}\nrequired = true\n`)
})

test('Codex waits for tlda startup while retaining other servers and startup settings', () => {
  const before = source.replace('tool_timeout_sec = 30', 'required = false # await the fleet tools\nstartup_timeout_sec = 20\ntool_timeout_sec = 30')
    .replace('[mcp_servers.other]', '[mcp_servers.other]\nrequired = false')
  const after = reconcileCodexMcpText(before, mcp)
  assert.match(after, /required = true # await the fleet tools\nstartup_timeout_sec = 20\ntool_timeout_sec = 30/)
  assert.match(after, /\[mcp_servers.other\]\nrequired = false/)
  assert.equal(reconcileCodexMcpText(after, mcp), after)
  assert.throws(() => reconcileCodexMcpText('[mcp_servers.tlda]\nrequired = "false"\n', mcp), /unsupported required/)
})

test('table-shaped text inside instructions is not a configuration table', () => {
  const instructions = `developer_instructions = """\n[mcp_servers.tlda]\ncommand = "keep"\nargs = ["keep"]\n"""\n`
  const after = reconcileCodexMcpText(instructions, mcp)
  assert.ok(after.startsWith(instructions))
  assert.match(after.slice(instructions.length), /\[mcp_servers.tlda\]/)
})

test('unsupported stdio arguments refuse without rewriting operator configuration', () => {
  assert.throws(() => reconcileCodexMcpText('[mcp_servers.tlda]\nargs = ["--eval", "code"]\n', mcp, '/opt/example/config.toml'), /2 tlda arguments/)
})

test('JSON reconciliation removes the deleted fleet script and retains user settings', () => {
  const before = { custom: { keep: true }, mcpServers: { tlda: { command: 'node', args: ['/source/mcp-server/index.mjs'], env: { CUSTOM: 'keep' }, timeout: 30 }, fleet: { args: ['/source/mcp-server/fleet.mjs'] }, other: { command: 'keep' } } }
  const after = JSON.parse(reconcileJsonMcpText(JSON.stringify(before), mcp))
  assert.deepEqual(after, { custom: before.custom, mcpServers: { tlda: { ...before.mcpServers.tlda, ...mcp }, other: before.mcpServers.other } })
})

test('JSON reconciliation repairs every Claude project scope and retains unrelated values', () => {
  const projectDir = '/opt/example/project'
  const local = { command: 'node', args: ['/opt/example/source/mcp-server/index.mjs'], env: { CUSTOM: 'keep' } }
  const before = { mcpServers: {}, custom: 'keep', projects: {
    [projectDir]: { trust: true, mcpServers: { tlda: local, fleet: { args: ['/source/mcp-server/fleet.mjs'] }, other: { command: 'keep' } } },
    '/opt/example/other-project': { mcpServers: { tlda: local }, custom: true },
    '/opt/example/clean-project': { mcpServers: { tlda: { ...local, ...mcp } }, custom: true },
    '/opt/example/unrelated-project': { mcpServers: { other: { command: 'keep' } }, custom: true },
  } }
  const entries = []
  const after = JSON.parse(reconcileJsonMcpText(JSON.stringify(before), mcp, { entries }))
  assert.deepEqual(after, { ...before, projects: { ...before.projects, [projectDir]: {
    trust: true, mcpServers: { tlda: { ...local, ...mcp }, other: { command: 'keep' } },
  }, '/opt/example/other-project': { mcpServers: { tlda: { ...local, ...mcp } }, custom: true } } })
  assert.ok(entries.some(entry => entry.path === 'projects["/opt/example/other-project"].mcpServers["tlda"]' && entry.action === 'update'))
  assert.ok(entries.some(entry => entry.path === 'projects["/opt/example/clean-project"].mcpServers["tlda"]' && entry.action === 'left'))
  assert.ok(entries.some(entry => entry.path === 'projects["/opt/example/project"].mcpServers["fleet"]' && entry.action === 'remove'))
  assert.ok(entries.some(entry => entry.path === 'projects["/opt/example/unrelated-project"].mcpServers["other"]' && entry.action === 'left'))
})

test('home and neutral-directory plans reconcile and report all project entries identically', t => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-mcp-cwd-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const neutral = join(home, 'neutral'); mkdirSync(neutral)
  const file = join(realpathSync(home), '.claude.json')
  const before = JSON.stringify({ projects: {
    '/opt/example/project': { mcpServers: { tlda: { command: 'node', args: ['/source/mcp-server/index.mjs'] } }, keep: true },
    '/opt/example/unrelated': { keep: true },
  } })
  writeFileSync(file, before)
  const fromHome = planMcpConfigApply({ home, cwd: home, env: {}, mcp })
  const fromNeutral = planMcpConfigApply({ home, cwd: neutral, env: {}, mcp })
  assert.deepEqual(fromHome, fromNeutral)
  const dry = [], applied = [], clean = []
  applyMcpConfigPlan(fromHome, { dryRun: true, log: line => dry.push(line) })
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.ok(dry.includes(`MCP would update: ${file}#projects["/opt/example/project"].mcpServers["tlda"] (managed runtime)`))
  applyMcpConfigPlan(fromNeutral, { log: line => applied.push(line) })
  assert.ok(applied.includes(`MCP update: ${file}#projects["/opt/example/project"].mcpServers["tlda"] (managed runtime)`))
  const after = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(after.projects['/opt/example/unrelated'], { keep: true })
  applyMcpConfigPlan(planMcpConfigApply({ home, cwd: neutral, env: {}, mcp }), { dryRun: true, log: line => clean.push(line) })
  assert.ok(clean.includes(`MCP left: ${file}#projects["/opt/example/project"].mcpServers["tlda"] (managed runtime)`))
})

test('apply deduplicates real configs, preserves symlinks, supports dry run and guards concurrent edits', t => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-mcp-apply-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, '.codex'))
  const canonical = join(home, '.codex', 'config.toml')
  writeFileSync(canonical, source)
  for (const lane of ['one', 'two']) {
    const root = join(home, '.tlda', 'configs', lane, 'codex')
    mkdirSync(root, { recursive: true }); symlinkSync(canonical, join(root, 'config.toml'))
  }
  const plan = planMcpConfigApply({ home, cwd: home, env: {}, mcp })
  assert.equal(plan.files.length, 1)
  applyMcpConfigPlan(plan, { dryRun: true, log() {} })
  assert.equal(readFileSync(canonical, 'utf8'), source)
  applyMcpConfigPlan(plan, { log() {} })
  assert.equal(readFileSync(canonical, 'utf8'), reconcileCodexMcpText(source, mcp))
  assert.ok(lstatSync(join(home, '.tlda', 'configs', 'one', 'codex', 'config.toml')).isSymbolicLink())
  const stale = planMcpConfigApply({ home, cwd: home, env: {}, mcp: { ...mcp, args: ['/opt/example/new/mcp-server/index.mjs'] } })
  writeFileSync(canonical, 'changed by operator\n')
  assert.throws(() => applyMcpConfigPlan(stale, { log() {} }), /changed concurrently/)
  assert.equal(readFileSync(canonical, 'utf8'), 'changed by operator\n')
})

test('apply removes only redundant Claude local entries and preserves the project declaration across repeated applies', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-mcp-scopes-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const project = join(home, 'project'), neutral = join(home, 'neutral')
  mkdirSync(project); mkdirSync(neutral)
  const projectFile = join(project, '.mcp.json')
  const declaration = JSON.stringify({ mcpServers: { tlda: { type: 'stdio', ...mcp } } })
  writeFileSync(projectFile, declaration)
  const settings = join(home, '.claude.json')
  const before = { setting: 'keep', projects: {
    [project]: { trust: true, mcpServers: { tlda: { type: 'stdio', ...mcp, env: {} }, other: { command: 'keep' } } },
    [neutral]: { trust: true, mcpServers: { tlda: mcp } },
    '/opt/example/unrelated': { trust: true },
  } }
  writeFileSync(settings, JSON.stringify(before))
  mkdirSync(join(home, '.claude'))
  symlinkSync(settings, join(home, '.claude', '.claude.json'))
  const env = { CLAUDE_CONFIG_DIR: join(home, '.claude') }
  const plans = [home, project, neutral].map(cwd => planMcpConfigApply({ home, cwd, env, mcp }))
  const rows = plans.map(plan => plan.files.find(row => row.file === settings))
  assert.deepEqual(rows[0], rows[1]); assert.deepEqual(rows[0], rows[2])
  assert.ok(rows[0].entries.some(entry => entry.action === 'remove' && entry.path === `projects[${JSON.stringify(project)}].mcpServers["tlda"]` && entry.reason.includes(projectFile)))
  const expected = structuredClone(before); delete expected.projects[project].mcpServers.tlda
  applyMcpConfigPlan(plans[0], { log() {} })
  assert.deepEqual(JSON.parse(readFileSync(settings)), expected)
  assert.equal(readFileSync(projectFile, 'utf8'), declaration)
  assert.ok(lstatSync(join(home, '.claude', '.claude.json')).isSymbolicLink())
  applyMcpConfigPlan(planMcpConfigApply({ home, cwd: project, env, mcp }), { log() {} })
  assert.deepEqual(JSON.parse(readFileSync(settings)), expected)
  assert.equal(readFileSync(projectFile, 'utf8'), declaration)
  const portable = JSON.stringify({ mcpServers: { tlda: { type: 'stdio', command: 'tlda', args: ['mcp'] } } })
  writeFileSync(projectFile, portable)
  assert.equal(planMcpConfigApply({ home, cwd: project, env, mcp }).files.find(row => row.file === projectFile).after, portable)
})

test('unusable project declarations keep the local managed entry and report why; private settings refuse deletion', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-mcp-unusable-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const project = join(home, 'project'); mkdirSync(project)
  const projectFile = join(project, '.mcp.json'), settings = join(home, '.claude.json')
  const before = { projects: { [project]: { mcpServers: { tlda: mcp } } } }
  writeFileSync(settings, JSON.stringify(before))
  for (const declaration of [{ command: 'tlda', args: ['mcp'] }, { command: mcp.command, args: ['/source/mcp-server/index.mjs'] }]) {
    writeFileSync(projectFile, JSON.stringify({ mcpServers: { tlda: declaration } }))
    const plan = planMcpConfigApply({ home, cwd: home, env: { PATH: join(home, 'absent') }, mcp })
    const row = plan.files.find(row => row.file === settings)
    assert.deepEqual(JSON.parse(row.after), before)
    assert.ok(row.entries.some(entry => entry.action === 'left' && entry.reason.includes('local retained: project')))
  }
  writeFileSync(projectFile, JSON.stringify({ mcpServers: { tlda: mcp } }))
  before.projects[project].mcpServers.tlda = { ...mcp, env: { PRIVATE_SETTING: 'do-not-publish' } }
  writeFileSync(settings, JSON.stringify(before))
  assert.throws(() => planMcpConfigApply({ home, cwd: home, env: {}, mcp }), error => error.message.includes('env') && error.message.includes('duplicate retained') && !error.message.includes('do-not-publish'))
  assert.deepEqual(JSON.parse(readFileSync(settings)), before)
})

test('launcher validation checks help before dry-run, excludes session credentials, and refuses mismatched resolution', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-mcp-probe-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const project = join(home, 'project'), bin = join(home, 'bin')
  mkdirSync(project); mkdirSync(bin)
  writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { tlda: { command: 'tlda', args: ['mcp'] } } }))
  const settings = join(home, '.claude.json')
  writeFileSync(settings, JSON.stringify({ projects: { [project]: { mcpServers: { tlda: mcp } } } }))
  const calls = join(home, 'calls'), credentials = join(home, 'credentials'), launcher = join(bin, 'tlda')
  const env = { PATH: bin, FLEET_ID: 'must-not-inherit', TMUX: 'must-not-inherit', ANTHROPIC_API_KEY: 'must-not-inherit' }
  const script = help => `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nprintf '%s|%s|%s\\n' "\${FLEET_ID-unset}" "\${TMUX-unset}" "\${ANTHROPIC_API_KEY-unset}" >> '${credentials}'\nif [ "$2" = '--help' ]; then printf '%s\\n' '${help}'; else printf '%s\\n' '${JSON.stringify({ command: mcp.command, args: ['/source/mcp-server/index.mjs'] })}'; fi\n`
  writeFileSync(launcher, script('tlda mcp'), { mode: 0o755 })
  const unsupported = planMcpConfigApply({ home, cwd: home, env, mcp }).files.find(row => row.file === settings)
  assert.equal(readFileSync(calls, 'utf8'), 'mcp --help\n')
  assert.match(unsupported.entries[0].reason, /does not advertise read-only/)
  assert.equal(unsupported.entries[0].action, 'left')
  assert.equal(readFileSync(credentials, 'utf8'), 'unset|unset|unset\n')
  writeFileSync(calls, ''); writeFileSync(credentials, '')
  writeFileSync(launcher, script('tlda mcp [--dry-run]'))
  const mismatched = planMcpConfigApply({ home, cwd: home, env, mcp }).files.find(row => row.file === settings)
  assert.match(mismatched.entries[0].reason, /cannot resolve the selected managed runtime/)
  assert.equal(mismatched.entries[0].action, 'left')
  assert.equal(readFileSync(calls, 'utf8'), 'mcp --help\nmcp --dry-run\n')
  assert.equal(readFileSync(credentials, 'utf8'), 'unset|unset|unset\nunset|unset|unset\n')
})

test('project-only MCP settings refuse duplicate removal without changing either file', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-mcp-project-settings-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const project = join(home, 'project'); mkdirSync(project)
  const projectFile = join(project, '.mcp.json'), settings = join(home, '.claude.json')
  for (const [local, extra, field] of [
    [{ type: 'stdio', ...mcp }, { env: { PROJECT_ONLY: 'private-project-value' } }, 'env'],
    [{ type: 'stdio', ...mcp, env: {} }, { timeout: 30 }, 'timeout'],
  ]) {
    const localText = JSON.stringify({ projects: { [project]: { trust: true, mcpServers: { tlda: local, other: { command: 'keep' } } } } })
    const projectText = JSON.stringify({ mcpServers: { tlda: { type: 'stdio', ...mcp, ...extra } } })
    writeFileSync(settings, localText); writeFileSync(projectFile, projectText)
    assert.throws(() => planMcpConfigApply({ home, cwd: home, env: {}, mcp }), error => error.message.includes(`: ${field}; duplicate retained`)
      && !error.message.includes('private-project-value') && !error.message.includes('timeout: 30'))
    assert.equal(readFileSync(settings, 'utf8'), localText)
    assert.equal(readFileSync(projectFile, 'utf8'), projectText)
  }
})
