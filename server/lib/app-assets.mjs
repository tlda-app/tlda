import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'

// How the app's own built files reach a browser. The bundle is megabytes of
// JavaScript, so a cold first load is dominated by moving and running it.

// Content-hashed build output: /assets/<name>-<8 base64url characters>.<ext>.
export const HASHED_ASSET = /\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/

// Cache-Control for a file `express.static` is about to send. The shell is
// revalidated every time so a new build is picked up; a file whose name carries a
// hash of its contents never changes under that name, so the browser keeps it.
export function appAssetCacheControl(filePath) {
  if (filePath.endsWith('index.html')) return 'no-cache'
  if (HASHED_ASSET.test(filePath.replaceAll('\\', '/'))) return 'public, max-age=31536000, immutable'
  return null
}

// A copy is trusted only when it is whole: at least a gzip header and trailer long,
// and its trailer (the last four bytes, the uncompressed length modulo 2^32) agrees
// with the file it stands for. A build killed mid-write, or a disk that filled, leaves
// something that fails this, and the plain file is sent instead.
function copyIsWhole(copy, original) {
  const size = statSync(copy).size
  if (size < 20) return false
  const fd = openSync(copy, 'r')
  try {
    const trailer = Buffer.alloc(4)
    readSync(fd, trailer, 0, 4, size - 4)
    return trailer.readUInt32LE(0) === statSync(original).size % 2 ** 32
  } finally { closeSync(fd) }
}

// Send the gzip copy the build wrote (scripts/precompress-dist.mjs) to a client that
// accepts gzip. The bytes were compressed once, at build; compressing the bundle per
// request instead costs the server seconds of CPU on every cold load. Only the built
// assets are touched, never the API or a stream, and a file with no fresh copy falls
// through to `express.static` and is sent as it is.
export function precompressedAssets(distDir) {
  const assets = join(resolve(distDir), 'assets') + sep
  return (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.path.startsWith('/assets/')) return next()
    let original
    try { original = resolve(join(distDir, decodeURIComponent(req.path))) } catch { return next() }
    if (!original.startsWith(assets)) return next()
    const copy = `${original}.gz`
    if (!existsSync(original) || !existsSync(copy)) return next()
    // Whatever is sent for this path depends on what the client accepts, so a cache
    // must key on it for the plain answer as much as for the gzip one.
    res.vary('Accept-Encoding')
    if (!req.acceptsEncodings('gzip') || statSync(copy).mtimeMs < statSync(original).mtimeMs) return next()
    try { if (!copyIsWhole(copy, original)) return next() } catch { return next() }
    res.set('Content-Encoding', 'gzip')
    res.type(extname(original))
    const cacheControl = appAssetCacheControl(original)
    if (cacheControl) res.set('Cache-Control', cacheControl)
    return res.sendFile(copy, error => { if (error) next(error) })
  }
}
