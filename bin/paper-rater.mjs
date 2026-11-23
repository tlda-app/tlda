#!/usr/bin/env node
/**
 * Paper rater CLI: a report card for a LaTeX paper's source.
 *
 * Usage:
 *   node bin/paper-rater.mjs [options] <file.tex> [...]
 *
 * Options:
 *   --repo <dir>         git checkout the files live in (default: cwd)
 *   --since <rev>        previous source revision; findings are limited to the
 *                        units that changed since it (files read with git show)
 *   --rev <rev>          rate this revision instead of the working tree
 *   --exceptions <json>  recorded exceptions: [{"unit", "rule", "reason"}]
 *   --locks <json>       passed/locked text: [{"unit", "hash"?, "by"?, "at"?}]
 *   --lock-out <json>    write locks for every unit of the rated revision
 *   --log <file.log>     LaTeX log of the build: undefined references, overfull boxes
 *   --config <json>      options: knownSymbols, empiricalOperators,
 *                        populationOperators, unitIndexSymbols, unitIndexedSymbols,
 *                        disabledRules
 *   --units              list the typed units instead of rating
 *   --json               machine-readable output
 *
 * Exit status: 0 no forbidden findings, 1 forbidden findings, 2 usage or input error.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

import { rateDocument, splitUnits, formatReportCard, RULES } from '../shared/paper-rater.mjs'

function usage(message) {
  if (message) console.error(`paper-rater: ${message}`)
  console.error('usage: node bin/paper-rater.mjs [--repo DIR] [--since REV] [--rev REV] [--exceptions F] [--locks F] [--lock-out F] [--log F] [--config F] [--units] [--json] FILE.tex ...')
  process.exit(2)
}

const args = process.argv.slice(2)
const opts = { files: [] }
const VALUE = new Set(['--repo', '--since', '--rev', '--exceptions', '--locks', '--lock-out', '--log', '--config'])
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '-h' || a === '--help') usage()
  if (VALUE.has(a)) {
    if (i + 1 >= args.length) usage(`${a} needs a value`)
    opts[a.slice(2)] = args[++i]
  } else if (a === '--json' || a === '--units') opts[a.slice(2)] = true
  else if (a.startsWith('--')) usage(`unknown option ${a}`)
  else opts.files.push(a)
}
if (!opts.files.length) usage('no .tex files given')

const repo = path.resolve(opts.repo || process.cwd())
const rel = (f) => path.relative(repo, path.resolve(f)).split(path.sep).join('/')

function gitShow(rev, file) {
  try {
    return execFileSync('git', ['-C', repo, 'show', `${rev}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 })
  } catch (err) {
    const stderr = String(err.stderr || '').trim()
    // A file absent at the previous revision is new: all its units changed.
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return null
    console.error(`paper-rater: git -C ${repo} show ${rev}:${file} failed: ${stderr || err.message}`)
    process.exit(2)
  }
}

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`paper-rater: cannot read ${what} ${file}: ${err.message}`)
    process.exit(2)
  }
}

const files = opts.files.map((f) => {
  const file = rel(f)
  if (opts.rev) {
    const text = gitShow(opts.rev, file)
    if (text == null) { console.error(`paper-rater: ${file} does not exist at ${opts.rev}`); process.exit(2) }
    return { file, text }
  }
  try {
    return { file, text: readFileSync(path.resolve(repo, file), 'utf8') }
  } catch (err) {
    console.error(`paper-rater: cannot read ${file}: ${err.message}`)
    process.exit(2)
  }
})

if (opts.units) {
  const units = files.flatMap(f => splitUnits(f.text, { file: f.file }))
  if (opts.json) console.log(JSON.stringify(units.map(({ text, ...u }) => u), null, 2))
  else for (const u of units) console.log(`${u.file}:${u.startLine}-${u.endLine}\t${u.type}${u.parent ? ' (in ' + u.parent + ')' : ''}\t${u.id}\t${u.hash}`)
  process.exit(0)
}

const previous = opts.since
  ? files.map(f => ({ file: f.file, text: gitShow(opts.since, f.file) })).filter(f => f.text != null)
  : undefined

let result
try {
  result = rateDocument({
    files,
    previous,
    exceptions: opts.exceptions ? readJson(opts.exceptions, 'exceptions') : [],
    locks: opts.locks ? readJson(opts.locks, 'locks') : [],
    buildLog: opts.log ? readFileSync(opts.log, 'utf8') : undefined,
    options: opts.config ? readJson(opts.config, 'config') : {},
  })
} catch (err) {
  console.error(`paper-rater: ${err.message}`)
  process.exit(2)
}

if (opts['lock-out']) {
  const locks = result.unitList.filter(u => !u.parent).map(u => ({ unit: u.id, hash: u.hash, at: opts.rev || 'working tree' }))
  writeFileSync(opts['lock-out'], JSON.stringify(locks, null, 2) + '\n')
}

const revision = { current: opts.rev || 'working tree', previous: opts.since || null }
if (opts.json) {
  const { unitList, ...rest } = result
  console.log(JSON.stringify({ revision, rules: RULES.map(r => ({ id: r.id, severity: r.severity, types: r.types, source: r.source })), ...rest }, null, 2))
} else {
  console.log(formatReportCard(result, { title: `Paper rater ${revision.current}${revision.previous ? ` since ${revision.previous}` : ''}` }))
}
process.exit(result.forbidden.length ? 1 : 0)
