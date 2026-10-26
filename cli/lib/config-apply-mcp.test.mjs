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
  assert.equal(after, expected)
  assert.equal(reconcileCodexMcpText(after, mcp), after)
  assert.equal(reconcileCodexMcpText('[mcp_servers.tlda]', mcp), `[mcp_servers.tlda]\ncommand = ${JSON.stringify(mcp.command)}\nargs = ${JSON.stringify(mcp.args)}\n`)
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
