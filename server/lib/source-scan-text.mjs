import { open } from 'node:fs/promises'

// Dependency and column discovery must not allocate an unbounded source file
// in the server. This exceeds the largest conversation export in the captured
// failure while bounding both the read and any scanner's derived strings.
export const MAX_SOURCE_SCAN_BYTES = 32 * 1024 * 1024

export async function readSourceScanText(path) {
  const handle = await open(path, 'r')
  const tooLarge = size => Object.assign(new Error(
    `Cannot scan ${path}: source has ${size} bytes; limit is ${MAX_SOURCE_SCAN_BYTES} bytes`,
  ), { code: 'SOURCE_SCAN_TOO_LARGE' })
  try {
    const { size } = await handle.stat()
    if (size > MAX_SOURCE_SCAN_BYTES) throw tooLarge(size)
    const chunks = []
    let total = 0
    // Bound the actual read too: the file can grow after stat.
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      total += chunk.length
      if (total > MAX_SOURCE_SCAN_BYTES) throw tooLarge(total)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, total).toString('utf8')
  } finally {
    await handle.close()
  }
}
