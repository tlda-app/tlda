import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { readTexOutlineFile } from '../../shared/tex-outline-file.mjs'

export const outlineUsage = [
  'tlda outline open PROJECT --file PATH.tex [--section LABEL|TITLE|INDEX] [--depth 1..5] [--lock moves|none] [--out DRAFT.md]',
  'tlda outline preview DRAFT.md [--allow-locked-edit]',
  'tlda outline commit DRAFT.md [--allow-locked-edit]',
  'Open prints Markdown unless --out names a new file. Preview and commit print the structural changes and exact text edits.',
  'Move tagged lines with their children. Remove .locked to change a line. A .lead bullet is the first sentence; add a plain parent above it and indent it to give the paragraph a % outline: handle.',
  'A [^fN] reference keeps a footnote at its place in a sentence. Indented | lines continue multiline TeX.',
  'At depth 5, split sentences show their clauses as nested bullets. Edit the full sentence or the clauses in a single draft.',
].join('\n')

// Both local clients use the same materialized file and server transaction.
export async function requestTexOutline({ action, project, file, section, depth, lock, draft, markdown, allowLockedEdit, editedBy }, api) {
  const endpoint = p => '/api/projects/' + encodeURIComponent(p) + '/tex-outline'
  if (action === 'open') {
    if (!project || !file) throw new Error('Opening a TeX outline requires project and file')
    const query = new URLSearchParams({ file })
    for (const [key, value] of Object.entries({ section, depth, lock })) if (value != null) query.set(key, value)
    return (await api('GET', endpoint(project) + '?' + query)).markdown
  }
  if (!['preview', 'commit'].includes(action)) throw new Error(outlineUsage)
  if ((draft == null) === (markdown == null)) throw new Error(action + ' requires one local draft path or its Markdown content')
  const content = draft == null ? markdown : await readFile(draft, 'utf8')
  const { meta } = readTexOutlineFile(content)
  if (project && project !== meta.project) throw new Error('Draft belongs to ' + meta.project + ', request names ' + project)
  try {
    return await api('POST', endpoint(meta.project) + '/' + action, { markdown: content, allowLockedEdit, editedBy })
  } catch (error) {
    if (error.body && typeof error.body === 'object') return { ...error.body, ok: false, httpStatus: error.status }
    throw error
  }
}

export async function runOutlineCli(args, api) {
  const { positionals: [action, operand, ...extra], values } = parseArgs({ args, allowPositionals: true, options: {
    file: { type: 'string' }, section: { type: 'string' }, depth: { type: 'string' }, lock: { type: 'string' },
    out: { type: 'string' }, 'allow-locked-edit': { type: 'boolean' }, server: { type: 'string' }, token: { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) { console.log(outlineUsage); return }
  if (!operand || extra.length) throw new Error(outlineUsage)
  if (action !== 'open' && ['file', 'section', 'depth', 'lock', 'out'].some(k => k in values)) throw new Error(outlineUsage)
  const result = await requestTexOutline({ ...values, action, project: action === 'open' ? operand : undefined,
    draft: action === 'open' ? undefined : operand, allowLockedEdit: values['allow-locked-edit'], editedBy: process.env.FLEET_ID }, api)
  if (action === 'open') {
    if (!values.out) process.stdout.write(result)
    else { await writeFile(values.out, result, { flag: 'wx', mode: 0o600 }); console.log(values.out) }
  } else {
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok) process.exitCode = 1
  }
}
