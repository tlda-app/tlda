// A rendered page's title, from the page itself: the rule the tlda Quarto
// extension's manifest script applies at render time
// (`extensions/tlda/_extensions/tlda/tlda-manifest.ts`), for the publisher when
// it writes the book manifest on a post. The extension is vendored into course
// repositories and runs under Quarto's Deno, so it cannot import this file;
// `server/lib/tlda-manifest-titles.test.mjs` renders a real book and requires
// the two to agree on every page.

function textContent(html) {
  return html
    .replace(/<span[^>]*\bheader-section-number\b[^>]*>[\s\S]*?<\/span>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The page's own title block, never navigation: a book's sidebar lists every
 * chapter in a `chapter-title` span, so a page whose own heading has none (the
 * index, a part page) would otherwise take the first chapter's title. The class
 * must be exactly `title`, not e.g. `quarto-secondary-nav-title`. Inside the
 * title block, the `chapter-title` span drops the chapter number. Then the
 * `<title>` tag, then the file stem.
 */
export function pageTitle(html, file) {
  const titleBlock = html.match(/<h1\b[^>]*\bclass=["'](?:[^"']*\s)?title(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const heading = titleBlock
    ?.match(/<span[^>]*\bclass=["'][^"']*\bchapter-title\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]
    || titleBlock;
  const documentTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return textContent(heading || documentTitle || String(file).replace(/\.html$/i, ""));
}
