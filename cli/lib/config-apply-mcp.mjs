import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertManagedMcpEntry, managedMcpCommand } from '../../shared/managed-mcp.mjs'

const TOML_STRING = String.raw`(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')`

// Locate tables outside strings/comments/array values. This is a text edit,
// not a TOML reserialization: unrelated multiline strings must remain literal.
function tomlTables(text) {
  const tables = []
  let quote = null, depth = 0, lineStart = true
  for (let i = 0; i < text.length; i++) {
    if (!quote && !depth && lineStart) {
      const header = text.slice(i).match(/^[ \t]*\[\[?[^\r\n]+\]\]?[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/)
      if (header) { tables.push({ index: i, header: header[0] }); i += header[0].length - 1; lineStart = true; continue }
    }
    const char = text[i]
    lineStart = char === '\n'
    if (quote) {
      if (quote[0] === '"' && char === '\\') { i++; continue }
      if (text.startsWith(quote, i)) { i += quote.length - 1; quote = null }
    } else if (char === '#') {
      const end = text.indexOf('\n', i)
      if (end < 0) break
      i = end; lineStart = true
    } else if (char === '"' || char === "'") {
      quote = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char
      i += quote.length - 1
    } else if (char === '[' || char === '{') depth++
    else if (char === ']' || char === '}') depth--
  }
  return tables
}

// Manage the stdio command and startup requirement. Keep every other byte, including
// tool permissions, environment tables, comments and unrelated server settings.
export function reconcileCodexMcpText(text, mcp, location = 'Codex config') {
  const tables = tomlTables(text)
  const headers = tables.filter(row => /^[ \t]*\[mcp_servers\s*\.\s*(?:tlda|"tlda"|'tlda')\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/.test(row.header))
  if (headers.length > 1) throw new Error(`Refusing MCP apply: duplicate tlda table in ${location}.`)
  if (!headers.length) {
    if (/^[ \t]*(?:mcp_servers\s*=|(?:"?tlda"?)\s*=)/m.test(text)) throw new Error(`Refusing MCP apply: unsupported inline tlda table in ${location}; existing text is unchanged.`)
    return `${text}${text.endsWith('\n') || !text ? '' : '\n'}\n[mcp_servers.tlda]\ncommand = ${JSON.stringify(mcp.command)}\nargs = ${JSON.stringify(mcp.args)}\nrequired = true\n`
  }
  const header = headers[0]
  const start = header.index + header.header.length
  const end = tables[tables.indexOf(header) + 1]?.index ?? text.length
  let body = text.slice(start, end)
  if (body.includes('"""') || body.includes("'''")) throw new Error(`Refusing MCP apply: multiline string inside the tlda table in ${location}; existing text is unchanged.`)
  if (/^[ \t]*url[ \t]*=/m.test(body)) throw new Error(`Refusing MCP apply: ${location} declares a remote tlda URL, not a stdio command.`)
  // The startup turn logs in and reads its inbox; it must wait for tlda rather
  // than snapshot a tool catalog that omits the still-starting optional server.
  for (const [key, value] of [['command', mcp.command], ['args', mcp.args], ['required', true]]) {
    const assignment = new RegExp(`^[ \\t]*${key}[ \\t]*=`, 'gm')
    const count = [...body.matchAll(assignment)].length
    if (count > 1) throw new Error(`Refusing MCP apply: duplicate ${key} in ${location}.`)
    if (!count) { body += `${body.endsWith('\n') || !body ? '' : '\n'}${key} = ${JSON.stringify(value)}\n`; continue }
    const syntax = key === 'required' ? '(?:true|false)' : key === 'command' ? TOML_STRING : `\\[(?:\\s|#[^\\r\\n]*|${TOML_STRING}|,)*\\]`
    const field = new RegExp(`(^[ \\t]*${key}[ \\t]*=[ \\t]*)(${syntax})([ \\t]*(?:#[^\\r\\n]*)?)(?=\\r?$)`, 'm')
    const match = body.match(field)
    if (!match) throw new Error(`Refusing MCP apply: unsupported ${key} value in ${location}; existing text is unchanged.`)
    let replacement = JSON.stringify(value)
    if (key === 'args') {
      const script = [...match[2].matchAll(new RegExp(`#[^\\r\\n]*|${TOML_STRING}`, 'g'))].filter(row => !row[0].startsWith('#'))
      if (script.length !== 1) throw new Error(`Refusing MCP apply: ${location} has ${script.length} tlda arguments, expected one MCP script; existing text is unchanged.`)
      // Retain array whitespace and comments as well as its trailing comma.
      replacement = match[2].slice(0, script[0].index) + JSON.stringify(value[0]) + match[2].slice(script[0].index + script[0][0].length)
    }
    body = body.slice(0, match.index) + match[1] + replacement + match[3] + body.slice(match.index + match[0].length)
  }
  return text.slice(0, start) + (header.header.endsWith('\n') ? '' : '\n') + body + text.slice(end)
}

function portableMcp(entry) {
  return entry?.command === 'tlda' && isDeepStrictEqual(entry.args, ['mcp']) && !entry.url
    && (!entry.type || entry.type === 'stdio')
}

function managedProjectMcp(project, mcp, env) {
  if (!isAbsolute(project)) return null
  const file = join(project, '.mcp.json')
  if (!existsSync(file)) return null
  const entry = JSON.parse(readFileSync(file, 'utf8')).mcpServers?.tlda
  if (!entry) return null
  if (entry.type && entry.type !== 'stdio') return { file, reason: 'project tlda is not a stdio command' }
  if (portableMcp(entry)) {
    const context = { ...env, ...entry.env }
    // The resolver needs configuration context, never a fleet identity or credentials.
    const probeEnv = Object.fromEntries(['PATH', 'HOME', 'TLDA_CONFIG_DIR', 'TLDA_ENV', 'XDG_CONFIG_HOME'].filter(key => context[key] !== undefined).map(key => [key, context[key]]))
    const launcher = String(probeEnv.PATH || '').split(delimiter).map(dir => resolve(project, dir, 'tlda')).find(file => {
      try { accessSync(file, constants.X_OK); return true } catch { return false }
    })
    if (!launcher) return { file, reason: 'project launcher tlda is absent from PATH' }
    try {
      // Older launchers ignore --dry-run and start the MCP. Check help first.
      const help = execFileSync(launcher, ['mcp', '--help'], { cwd: project, env: probeEnv, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
      if (!help.startsWith('tlda mcp [--dry-run]\n')) return { file, reason: 'project launcher does not advertise read-only MCP resolution' }
      const resolved = JSON.parse(execFileSync(launcher, ['mcp', '--dry-run'], { cwd: project, env: probeEnv, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }))
      assertManagedMcpEntry(resolved, mcp, file)
    } catch (error) {
      return { file, reason: `project launcher cannot resolve the selected managed runtime (${error.code || error.message.split('\n')[0]})` }
    }
  } else {
    try { assertManagedMcpEntry(entry, mcp, file) }
    catch { return { file, reason: 'project command does not resolve to the selected managed runtime' } }
  }
  return { file, entry }
}

export function reconcileJsonMcpText(text, mcp, { create = false, entries = [], preservePortable = false, projectMcp = () => null } = {}) {
  const config = JSON.parse(text)
  const reconcileScope = (scope, create, path, retained = null) => {
    const servers = scope.mcpServers
    const deadFleet = servers?.fleet?.args?.some(arg => /(?:^|\/)mcp-server\/fleet\.mjs$/.test(arg))
    const duplicate = retained?.entry && Object.hasOwn(servers || {}, 'tlda')
    if (create || Object.hasOwn(servers || {}, 'tlda') || deadFleet) {
      if (servers?.tlda?.url) throw new Error(`Refusing MCP apply: ${path}mcpServers.tlda declares a remote URL, not a stdio command.`)
      if (duplicate) {
        const differing = [...new Set([...Object.keys(servers.tlda || {}), ...Object.keys(retained.entry)])].filter(key => {
          if (key === 'command' || key === 'args') return false
          if (key === 'type') return (servers.tlda?.type || 'stdio') !== (retained.entry.type || 'stdio')
          if (key === 'env') return !isDeepStrictEqual(servers.tlda?.env || {}, retained.entry.env || {})
          return !isDeepStrictEqual(servers.tlda?.[key], retained.entry[key])
        })
        if (differing.length) throw new Error(`Refusing MCP apply: ${path}mcpServers.tlda has settings absent or different in ${retained.file}: ${differing.join(', ')}; duplicate retained to preserve those settings.`)
        scope.mcpServers = { ...servers }
        delete scope.mcpServers.tlda
      } else {
        const command = preservePortable && portableMcp(servers?.tlda) ? {} : mcp
        scope.mcpServers = { ...servers, tlda: { ...(servers?.tlda || { type: 'stdio' }), ...command } }
      }
      if (deadFleet) delete scope.mcpServers.fleet
    }
    for (const name of new Set([...Object.keys(servers || {}), ...Object.keys(scope.mcpServers || {})])) {
      const entry = `${path}mcpServers[${JSON.stringify(name)}]`
      if (name === 'fleet' && deadFleet) entries.push({ path: entry, action: 'remove', reason: 'deleted fleet script' })
      else if (name === 'tlda') entries.push({ path: entry, action: duplicate ? 'remove' : JSON.stringify(servers?.tlda) === JSON.stringify(scope.mcpServers.tlda) ? 'left' : 'update', reason: duplicate ? `duplicate; retained ${retained.file}#mcpServers["tlda"]` : retained?.reason ? `managed runtime; local retained: ${retained.reason} (${retained.file})` : 'managed runtime' })
      else entries.push({ path: entry, action: 'left', reason: 'unrelated MCP' })
    }
  }
  reconcileScope(config, create, '')
  for (const [project, scope] of Object.entries(config.projects || {})) {
    const retained = Object.hasOwn(scope.mcpServers || {}, 'tlda') ? projectMcp(project) : null
    reconcileScope(scope, false, `projects[${JSON.stringify(project)}].`, retained)
  }
  return JSON.stringify(config) === JSON.stringify(JSON.parse(text)) ? text : `${JSON.stringify(config, null, 2)}\n`
}

export function planMcpConfigApply({ envName, home = homedir(), env = process.env, cwd = process.cwd(), agentConfigDir = null, mcp = managedMcpCommand({ envName }) } = {}) {
  const codex = [join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'), join(home, '.codex', 'config.toml')]
  if (agentConfigDir) codex.push(join(agentConfigDir, 'codex', 'config.toml'))
  const lanes = join(home, '.tlda', 'configs')
  if (existsSync(lanes)) {
    for (const lane of readdirSync(lanes)) {
      const root = join(lanes, lane, 'codex')
      if (existsSync(root)) codex.push(join(root, 'config.toml'))
    }
  }
  const json = [join(cwd, '.mcp.json'), join(home, '.claude', '.mcp.json'), join(home, '.claude.json'), join(home, '.gemini', 'config', 'mcp_config.json')]
  if (env.CLAUDE_CONFIG_DIR) json.push(join(env.CLAUDE_CONFIG_DIR, '.mcp.json'), join(env.CLAUDE_CONFIG_DIR, '.claude.json'))
  const seen = new Set(), plan = []
  for (const [kind, paths] of [['codex', codex], ['json', json]]) {
    for (const requested of paths) {
      if (kind === 'json' && !existsSync(requested)) continue
      let file
      if (existsSync(requested)) file = realpathSync(requested)
      else {
        try { if (lstatSync(requested).isSymbolicLink()) throw new Error(`Refusing MCP apply: broken config symlink ${requested}.`) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        file = existsSync(dirname(requested)) ? join(realpathSync(dirname(requested)), 'config.toml') : resolve(requested)
      }
      if (seen.has(file)) continue
      seen.add(file)
      const before = existsSync(file) ? readFileSync(file, 'utf8') : null
      let after
      const entries = []
      try {
        after = kind === 'codex' ? reconcileCodexMcpText(before || '', mcp, file)
          : reconcileJsonMcpText(before, mcp, { create: requested === join(cwd, '.mcp.json'), entries,
            preservePortable: basename(requested) === '.mcp.json',
            projectMcp: basename(requested) === '.claude.json' ? project => managedProjectMcp(project, mcp, { ...env, HOME: env.HOME || home, TLDA_ENV: envName || env.TLDA_ENV }) : undefined })
      } catch (error) { throw new Error(`MCP configuration ${file}: ${error.message}`) }
      if (kind === 'codex') entries.push({ path: 'mcp_servers.tlda', action: before === after ? 'left' : 'update', reason: 'managed runtime; required at startup' })
      plan.push({ file, before, after, entries, mode: before === null ? 0o600 : statSync(file).mode & 0o777 })
    }
  }
  return { mcp, files: plan }
}

function install(row, text) {
  const current = existsSync(row.file) ? readFileSync(row.file, 'utf8') : null
  if (current !== (text === row.after ? row.before : row.after)) throw new Error(`MCP configuration changed concurrently: ${row.file}; refusing overwrite.`)
  if (text === null) { unlinkSync(row.file); return }
  mkdirSync(dirname(row.file), { recursive: true })
  const tmp = `${row.file}.apply-${process.pid}`
  try {
    writeFileSync(tmp, text, { mode: row.mode, flag: 'wx' })
    renameSync(tmp, row.file)
  } finally { if (existsSync(tmp)) unlinkSync(tmp) }
  if (readFileSync(row.file, 'utf8') !== text) throw new Error(`MCP configuration readback differs after writing ${row.file}.`)
}

export function applyMcpConfigPlan(plan, { dryRun = false, log = console.log } = {}) {
  const changed = plan.files.filter(row => row.before !== row.after)
  log(`MCP runtime: ${plan.mcp.command} ${plan.mcp.args[0]}`)
  for (const row of plan.files) {
    for (const entry of row.entries) {
      const action = entry.action === 'left' ? 'left' : `${dryRun ? 'would ' : ''}${entry.action}`
      log(`MCP ${action}: ${row.file}#${entry.path} (${entry.reason})`)
    }
    if (!row.entries.length) log(`MCP left: ${row.file} (no MCP entries)`)
  }
  if (dryRun) { log('Dry run: MCP configuration files and processes unchanged.'); return }
  const installed = []
  try {
    for (const row of changed) { install(row, row.after); installed.push(row) }
  } catch (error) {
    const failures = []
    for (const row of installed.reverse()) {
      try { install(row, row.before) } catch (rollback) { failures.push(rollback.message) }
    }
    throw new Error(`${error.message}${failures.length ? `; rollback failed: ${failures.join('; ')}` : '; prior MCP configuration restored'}`)
  }
  log(`MCP configuration reconciled: ${changed.length} file(s). Running sessions are unchanged.`)
}
