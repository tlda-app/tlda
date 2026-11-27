// The header a source-backed Part's live window carries: where the text comes
// from, at which revision, and a link to the original. `workspace` is whether
// the reader passes the workspace's own admission (`requireRead`: an operator
// identity); the workspace route `/docs/<source>/app/<page>` refuses everyone
// else, so a classroom reader the Part admits is linked to the source's own
// served page `/docs/<source>/<page>` instead. This decides only which link is
// shown; who may read the window was decided before it was written.
export const escapeSourcePartText = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export function sourcePartOriginalHref({ source, page, workspace }) {
  const encodedPage = page.split('/').map(encodeURIComponent).join('/')
  return `/docs/${encodeURIComponent(source)}/${workspace ? 'app/' : ''}${encodedPage}`
}

export function sourcePartHeader(column, head, page, { workspace }) {
  const { project: source, path } = column.storage
  const original = sourcePartOriginalHref({ source, page, workspace })
  return `<div class="tlda-source-window" data-tlda-source-project="${escapeSourcePartText(source)}" data-tlda-source-path="${escapeSourcePartText(path)}" data-tlda-source-revision="${escapeSourcePartText(head)}" style="font:12px/1.4 -apple-system,sans-serif;color:#666;border-bottom:1px solid #ddd;padding:0 0 8px;margin:0 0 16px;display:flex;gap:12px;align-items:baseline">`
    + `<span>Live from <b>${escapeSourcePartText(source)}</b> · ${escapeSourcePartText(path)} · ${escapeSourcePartText(head.slice(0, 9))} · read-only</span>`
    + `<a class="tlda-open-original" href="${escapeSourcePartText(original)}" target="_top">Open original</a></div>`
}
