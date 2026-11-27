#!/usr/bin/env node
// Write a Lean check record for a companion file: run real Lean on it and
// record, for each reading block that declares one theorem or lemma, what
// Lean reports about that endpoint. An author or agent runs this; the build
// never runs Lean. The record is evidence for the reader, never authority.
//
//   node scripts/lean-check.mjs checks/main/claims.lean [--lean PATH] [--revision SHA]
//
// The record lands beside the companion as `<companion>.lean-check.json`
// (shape: shared/lean-check-record.mjs). `--lean` names the Lean 4 binary
// (default: `lean` on PATH). `--revision` records the project source revision
// the companion was checked at.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseSymbolicBlocks, readingsInHeader } from '../shared/symbolic-reading.mjs'
import { leanCheckRecordPath, parseLeanCheckRecord } from '../shared/lean-check-record.mjs'

const run = promisify(execFile)

// A top-level theorem or lemma, after any attributes and modifiers.
const DECLARATION = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|nonrec)\s+)*(?:theorem|lemma)\s+([^\s:({[⦃]+)/

// Lean source with comments blanked to spaces, so a commented-out theorem is
// not a declaration and line numbers stay put.
function code(text) {
  let out = '', depth = 0
  for (let i = 0; i < text.length; i++) {
    const two = text.slice(i, i + 2)
    if (depth === 0 && two === '--') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++ }
      if (i < text.length) out += '\n'
      continue
    }
    if (two === '/-') { depth++; out += '  '; i++; continue }
    if (depth > 0 && two === '-/') { depth--; out += '  '; i++; continue }
    out += depth > 0 && text[i] !== '\n' ? ' ' : text[i]
  }
  return out
}

/**
 * The endpoint of each reading block: the one theorem or lemma it declares,
 * fully qualified by the namespaces open at that line. A block declaring none
 * or several has no endpoint and gets no status.
 */
export function companionEndpoints(content) {
  const lines = code(content).split('\n')
  const namespaceAt = []
  const stack = []
  for (const line of lines) {
    namespaceAt.push(stack.filter(Boolean).join('.'))
    const open = /^\s*namespace\s+(\S+)/.exec(line)
    const section = /^\s*(?:noncomputable\s+)?section\b/.exec(line)
    const end = /^\s*end\b/.exec(line)
    if (open) stack.push(open[1])
    else if (section) stack.push('')
    else if (end) stack.pop()
  }
  const endpoints = []
  for (const block of parseSymbolicBlocks(content).flatMap(readingsInHeader)) {
    const found = []
    for (let line = block.startLine; line <= block.endLine; line++) {
      const match = DECLARATION.exec(lines[line - 1]?.trimStart() || '')
      if (match && /^\S/.test(lines[line - 1])) found.push({ line, name: match[1] })
    }
    if (found.length !== 1) continue
    const { line, name } = found[0]
    const prefix = name.startsWith('_root_.') ? '' : namespaceAt[line - 1]
    endpoints.push({ label: block.label, startLine: block.startLine, endLine: block.endLine,
      name: (prefix ? `${prefix}.` : '') + name.replace(/^_root_\./, ''),
      ...(block.uses?.length ? { mappings: block.uses } : {}) })
  }
  return endpoints
}

/** The probe appended after the companion: Lean's type and axioms of each endpoint. */
export function probeLines(endpoints, companionLineCount) {
  const commands = []
  endpoints.forEach((endpoint, index) => {
    commands.push({ index, kind: 'statement', line: companionLineCount + 1 + commands.length, text: `#check @${endpoint.name}` })
    commands.push({ index, kind: 'axioms', line: companionLineCount + 1 + commands.length, text: `#print axioms ${endpoint.name}` })
  })
  return commands
}

const firstLine = text => String(text || '').split('\n')[0].trim()
const where = (file, message) => `${file}:${message.pos?.line}:${message.pos?.column}: error: ${firstLine(message.data)}`

/**
 * The axioms of `name` from its `#print axioms` reply, or `{ error }`. Only
 * Lean's two replies count (src/Lean/Elab/Print.lean, lean4 v4.36.0):
 * "'<name>' does not depend on any axioms" and
 * "'<name>' depends on axioms: [a, b]". Anything else -- no reply, a reply
 * about another name, an unrecognised text -- is an error, never zero axioms.
 */
export function axiomsFrom(name, message) {
  const text = String(message?.data ?? '').trim()
  if (!message || message.severity !== 'information') return { error: `${name}: no #print axioms reply` }
  const quoted = `'${name}'`
  if (text === `${quoted} does not depend on any axioms`) return { axioms: [] }
  const listed = text.startsWith(`${quoted} depends on axioms: [`) && /\[([^\]]*)\]$/.exec(text)
  if (listed) return { axioms: listed[1].split(',').map(axiom => axiom.trim()).filter(Boolean) }
  return { error: `${name}: unrecognised #print axioms reply: ${firstLine(text)}` }
}

/**
 * The record from Lean's `--json` messages for the companion plus its probe.
 * The companion's own errors fail the run; one inside a block fails that
 * endpoint; a probe that errors means the endpoint did not elaborate.
 */
export function checkRecord({ content, file, endpoints, messages, toolchain, revision = null, checkedAt = new Date().toISOString() }) {
  const lineCount = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length
  const probe = probeLines(endpoints, lineCount)
  const errors = messages.filter(m => m.severity === 'error')
  const companionErrors = errors.filter(m => (m.pos?.line || 0) <= lineCount)
  const record = {
    version: 1, toolchain, file, sha256: createHash('sha256').update(content).digest('hex'),
    ...(revision ? { revision } : {}), checkedAt, ok: companionErrors.length === 0,
    ...(companionErrors.length ? { error: where(file, companionErrors[0]) } : {}),
    endpoints: endpoints.map((endpoint, index) => {
      const own = companionErrors.find(m => m.pos.line >= endpoint.startLine && m.pos.line <= endpoint.endLine)
      const at = kind => probe.find(p => p.index === index && p.kind === kind).line
      const reply = kind => messages.find(m => m.pos?.line === at(kind) && m.severity !== 'error')
      const failed = errors.find(m => m.pos?.line === at('statement') || m.pos?.line === at('axioms'))
      const statement = reply('statement')?.data
      const axiomsReply = axiomsFrom(endpoint.name, reply('axioms'))
      const axioms = axiomsReply.axioms || []
      const error = own ? where(file, own)
        : failed ? `${endpoint.name} did not elaborate: ${firstLine(failed.data)}`
          : axiomsReply.error || null
      return {
        label: endpoint.label, name: endpoint.name,
        ...(statement && !error ? { statement: statement.replace(/^\s*\S+\s*:\s*/s, '').trim() } : {}),
        axioms, sorry: axioms.includes('sorryAx'),
        ...(error ? { error } : {}),
        // The author's `-- uses:` lines, carried as written: a mapping, never
        // evidence that Lean checked anything upstream.
        ...(endpoint.mappings ? { mappings: endpoint.mappings } : {}),
      }
    }),
  }
  const checked = parseLeanCheckRecord(JSON.stringify(record))
  if (checked.error) throw new Error(`lean-check produced an invalid record: ${checked.error}`)
  return record
}

/** Lean's own version line, as an elan toolchain name. */
export function toolchainName(versionOutput) {
  const version = /version\s+(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(versionOutput)?.[1]
  if (!version) throw new Error(`lean --version printed no version: ${firstLine(versionOutput)}`)
  return `leanprover/lean4:v${version}`
}

async function main(argv) {
  const option = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null }
  const file = argv.find((arg, i) => !arg.startsWith('--') && !['--lean', '--revision'].includes(argv[i - 1]))
  if (!file) throw new Error('usage: lean-check.mjs <companion.lean> [--lean PATH] [--revision SHA]')
  const lean = option('--lean') || 'lean'
  const content = readFileSync(file, 'utf8')
  const endpoints = companionEndpoints(content)
  const toolchain = toolchainName((await run(lean, ['--version'])).stdout)
  const dir = mkdtempSync(join(tmpdir(), 'lean-check-'))
  try {
    const probe = probeLines(endpoints, content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length)
    const probed = join(dir, basename(file))
    writeFileSync(probed, (content.endsWith('\n') ? content : content + '\n') + probe.map(p => p.text).join('\n') + '\n')
    // Lean exits nonzero when the file has errors; its messages are the result.
    const result = await run(lean, ['--json', probed], { maxBuffer: 64 * 1024 * 1024 }).catch(error => error)
    if (typeof result.stdout !== 'string') throw result
    const messages = result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    if (!messages.length && result.code) throw new Error(`lean exited ${result.code} with no messages: ${firstLine(result.stderr)}`)
    const record = checkRecord({ content, file, endpoints, messages, toolchain, revision: option('--revision') })
    writeFileSync(leanCheckRecordPath(file), JSON.stringify(record, null, 2) + '\n')
    for (const endpoint of record.endpoints) {
      console.log(`${endpoint.label}  ${endpoint.name}  ${endpoint.error ? 'error: ' + endpoint.error : `axioms: [${endpoint.axioms.join(', ')}]`}`)
    }
    console.log(`wrote ${leanCheckRecordPath(file)} (${toolchain}, ok: ${record.ok})`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1) })
}
