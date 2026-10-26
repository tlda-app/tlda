#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [flag, value, ...extra] = process.argv.slice(2)
if (flag !== '--static-url' || !value || extra.length) throw new Error('usage: node bin/check-presentation-switch.mjs --static-url <native-preview-page>')
const url = new URL(value)
if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
  || [...url.searchParams.keys()].some(key => /token|secret|auth|handoff|^name$/i.test(key))) throw new Error('Use a native preview URL without identity credentials')
for (const args of [
  ['pw', 'goto', url.href],
  ['pw', 'run-code', '--filename', fileURLToPath(new URL('../tests/presentation-switch-click.pw.cjs', import.meta.url))],
]) {
  const result = spawnSync('tlda-dev', args, { encoding: 'utf8', timeout: 150000 })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  // run-code reports a thrown assertion as an Error section while exiting 0.
  if (result.error || result.status !== 0 || /^### Error\b/m.test(result.stdout || '')) process.exit(result.status || 1)
}
console.log('Real App → Static click round trip passed')
