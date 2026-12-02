// The original position of a generated (line, column) in a version-3 source
// map: the last mapping on that line at or before the column. Enough to name
// the source file, line and function of a profiled frame; no dependency.

const B64 = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((c, i) => [c, i]))

function decodeLine(text, state) {
  // Each segment: [genCol, sourceIdx, origLine, origCol, nameIdx?], fields relative.
  const segments = []
  let genCol = 0
  for (const seg of text.split(',')) {
    if (!seg) continue
    const fields = []
    let value = 0, shift = 0
    for (const ch of seg) {
      const digit = B64.get(ch)
      if (digit === undefined) return segments
      value += (digit & 31) << shift
      if (digit & 32) { shift += 5; continue }
      fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
      value = 0; shift = 0
    }
    genCol += fields[0]
    if (fields.length >= 4) {
      state.source += fields[1]; state.line += fields[2]; state.col += fields[3]
      if (fields.length >= 5) state.name += fields[4]
      segments.push([genCol, state.source, state.line, state.col, fields.length >= 5 ? state.name : -1])
    }
  }
  return segments
}

/** @param {{sources: string[], names?: string[], mappings: string, sourceRoot?: string}} map */
export function createSourceMapLookup(map) {
  const lines = String(map.mappings || '').split(';')
  const decoded = new Array(lines.length)
  const state = { source: 0, line: 0, col: 0, name: 0 }
  // Fields carry across lines, so decode in order, lazily up to the line asked for.
  let next = 0
  function line(i) {
    while (next <= i && next < lines.length) { decoded[next] = decodeLine(lines[next], state); next++ }
    return decoded[i] || []
  }
  return {
    /** 1-based line, 0-based column, as Chrome reports them plus one on the line. */
    originalPositionFor(genLine, genCol) {
      const segs = line(genLine - 1)
      let hit = null
      for (const s of segs) { if (s[0] <= genCol) hit = s; else break }
      if (!hit) return null
      return { source: (map.sourceRoot || '') + map.sources[hit[1]], line: hit[2] + 1, column: hit[3], name: hit[4] >= 0 ? map.names?.[hit[4]] ?? null : null }
    },
  }
}
