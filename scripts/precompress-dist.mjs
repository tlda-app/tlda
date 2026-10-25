#!/usr/bin/env node
// Compress the built text assets once, at build time, so the server can send the
// bytes as they are. The bundle is the same several megabytes for every cold load,
// and compressing it per request costs the server seconds of CPU each time.
//
// Writes `<file>.gz` beside each text asset under dist/assets, leaving the original
// in place for a client that does not accept gzip. Run after `vite build`.
import { createReadStream, createWriteStream, readdirSync, statSync, unlinkSync, existsSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { join, resolve } from 'node:path'
import { createGzip, constants } from 'node:zlib'

export const COMPRESSIBLE = /\.(?:js|mjs|css|svg|json|map|html|txt|wasm)$/i
const MIN_BYTES = 1024

// `gzip` is injectable so a test can make the write fail partway.
export async function precompressDist(distDir, { gzip = () => createGzip({ level: constants.Z_BEST_COMPRESSION }) } = {}) {
  const assets = join(resolve(distDir), 'assets')
  if (!existsSync(assets)) return { files: 0, from: 0, to: 0 }
  let files = 0, from = 0, to = 0
  const walk = async dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { await walk(path); continue }
      if (/\.gz\.tmp-\d+$/.test(entry.name)) { unlinkSync(path); continue }
      if (entry.name.endsWith('.gz')) {
        if (!existsSync(path.slice(0, -3))) unlinkSync(path) // the original is gone; so is its copy
        continue
      }
      const size = statSync(path).size
      if (!COMPRESSIBLE.test(entry.name) || size < MIN_BYTES) continue
      const target = `${path}.gz`
      if (!existsSync(target) || statSync(target).mtimeMs < statSync(path).mtimeMs) {
        // Written beside its destination and renamed into place, so the name the server
        // looks for only ever holds a complete file: an interrupted write leaves a
        // temporary file, which is removed, never a short copy that looks fresh.
        const temporary = `${target}.tmp-${process.pid}`
        try {
          await pipeline(createReadStream(path), gzip(), createWriteStream(temporary))
          const fd = openSync(temporary, 'r')
          try { fsyncSync(fd) } finally { closeSync(fd) }
          renameSync(temporary, target)
        } catch (error) {
          try { unlinkSync(temporary) } catch { /* nothing was written */ }
          throw error
        }
      }
      files++; from += size; to += statSync(target).size
    }
  }
  await walk(assets)
  return { files, from, to }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { files, from, to } = await precompressDist(process.argv[2] || 'dist')
  console.log(`precompress-dist: ${files} files, ${(from / 1e6).toFixed(1)} MB -> ${(to / 1e6).toFixed(1)} MB gzip`)
}
