import { parse, stringify } from 'yaml'

const format = 'tlda-tex-outline-v1'

export function validateTexPath(file) {
  if (typeof file !== 'string' || !/\.tex$/i.test(file) || file.includes('\\') || file.split('/').some(p => !p || p === '..' || p === '.')) throw new Error('Expected a project-relative TeX file')
}

export function formatTexOutlineFile(metadata, markdown) {
  return '---\n' + stringify({ format, ...metadata }) + '---\n' + markdown
}

export function readTexOutlineFile(text) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!header) throw new Error('Missing TeX outline frontmatter')
  const meta = parse(header[1])
  if (meta?.format !== format) throw new Error('Expected outline format ' + format)
  if (typeof meta.project !== 'string' || !meta.project) throw new Error('Missing outline project')
  validateTexPath(meta.file)
  if (typeof meta.expectedRevision !== 'string' || !/^[a-f0-9]{40}$/i.test(meta.expectedRevision)) throw new Error('Expected the 40-character source revision from outline open')
  if (meta.section !== null && typeof meta.section !== 'string') throw new Error('Expected a section selector or null')
  if (!Number.isInteger(meta.depth) || meta.depth < 1 || meta.depth > 4) throw new Error('Expected depth 1 through 4')
  if (!['none', 'moves'].includes(meta.lock)) throw new Error('Expected lock moves or none')
  return { meta, markdown: text.slice(header[0].length) }
}
