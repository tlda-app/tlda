// Loaded only in the forked test worker. Count actual bytes at the filesystem
// boundary and Git batch requests across the ordinary publication entry point.
const fs = require('node:fs')
const cp = require('node:child_process')
const counts = { dvi: 0, synctex: 0, bytes: 0, asset: 0, batches: [] }
const read = fs.readFileSync
fs.readFileSync = function (path, ...args) {
  const bytes = read.call(this, path, ...args)
  if (/\.(dvi|synctex\.gz)$/.test(path) && /\/server\/lib\/lean-reading(?:-refresh)?\.mjs:/.test(new Error().stack.split('\n')[2])) {
    counts[path.endsWith('.dvi') ? 'dvi' : 'synctex']++
    counts.bytes += Buffer.byteLength(bytes)
  }
  return bytes
}
const spawn = cp.spawn
cp.spawn = function (cmd, args, ...options) {
  const proc = spawn.call(this, cmd, args, ...options)
  if (cmd === 'git' && args.includes('cat-file') && args.includes('--batch')) {
    const end = proc.stdin.end
    proc.stdin.end = function (input, ...rest) {
      const paths = String(input || '').trim().split('\n')
      counts.asset += paths.filter(p => p.endsWith(':assets/unrelated.bin')).length
      counts.batches.push(paths)
      return end.call(this, input, ...rest)
    }
  }
  return proc
}
require('node:module').syncBuiltinESMExports()
process.on('exit', () => fs.writeFileSync(process.env.READER_IO_RECEIPT, JSON.stringify(counts)))
