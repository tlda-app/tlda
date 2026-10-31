/**
 * Links in the read-only Markdown preview open in a new tab.
 *
 * That preview is rendered with `srcDoc` under a sandbox that forbids
 * navigating the frame itself, and the document carries no scripts to redirect
 * a click, so the target has to come from the markup: a `<base target>` rather
 * than a rewrite of every href.
 *
 * `renderMarkdownColumnHtml` on the server is shared with task documents and
 * chat rendering, so this is applied here, for this preview only, rather than
 * in the renderer where it would change every consumer.
 *
 * PARSED, NOT MATCHED. Three successive regex versions of this were wrong in
 * three different ways, each leaving the navigation broken while looking
 * repaired, and each found by pic-route-reviewer (10016037, 10016291): a
 * `<base>` inside an HTML comment counted as an element; a real
 * `<base href="...">` with no target was left alone, which is exactly the
 * document whose links cannot be followed; a literal base tag inside CSS text
 * counted as an element; and `data-target` counted as a target. The lesson is
 * not a fourth exception. The browser is about to parse this string, so this
 * asks the same parser which elements and attributes are really there.
 */

function documentParser(): DOMParser {
  // `globalThis` so a test can supply the same parser under Node, where there
  // is no DOM. There is no non-parsing path: a build without a parser would be
  // the regex again, by another name.
  const Parser = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser
  if (!Parser) throw new Error('previewHtmlOpeningLinksInNewTabs requires a DOM parser')
  return new Parser()
}

export function previewHtmlOpeningLinksInNewTabs(html: string): string {
  const doc = documentParser().parseFromString(html, 'text/html')

  const base = doc.querySelector('base')
  if (base) {
    // `getAttribute`, so `data-target` is what it is: a different attribute.
    // An empty target is no target -- it would navigate the frame.
    if (!base.getAttribute('target')) base.setAttribute('target', '_blank')
  } else {
    const added = doc.createElement('base')
    added.setAttribute('target', '_blank')
    // First in the head, so a relative href the author set still resolves the
    // way the document expects.
    doc.head.prepend(added)
  }

  // The doctype the document arrived with, since serializing the element tree
  // drops it and a preview rendered in quirks mode is a different page.
  const doctype = doc.doctype
    ? `<!DOCTYPE ${doc.doctype.name}${doc.doctype.publicId ? ` PUBLIC "${doc.doctype.publicId}"` : ''}${doc.doctype.systemId ? ` "${doc.doctype.systemId}"` : ''}>\n`
    : ''
  return `${doctype}${doc.documentElement.outerHTML}`
}
