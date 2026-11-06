#!/usr/bin/env node
// Enforces two user-mandated invariants that regressed previously:
// 1. Slide Unclipping Invariant (Skip, 2026-11-05):
//    - server/lib/html-injector.mjs must keep .scroll-page and .scroll-page-content
//      overflow:visible!important;max-height:none!important;contain:none!important
//    - src/shapes/HtmlPageShape.tsx must keep the + 4000 transparent bleed on
//      deck iframe containers so overflowing slides never clip at the slide rect.
// 2. CLI-only Book Item Lifecycle (Skip, 2026-11-05):
//    - src/App.tsx and src/ProjectNameControls.tsx must not expose Complete / Edit
//      book-item lifecycle buttons in the browser UI (managed via `tlda book`).

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function checkSlideUnclippingAndBookUi(root = ROOT) {
  const errors = []

  const injectorPath = path.join(root, 'server/lib/html-injector.mjs')
  const injectorSrc = fs.readFileSync(injectorPath, 'utf8')
  if (!injectorSrc.includes('DO NOT CHANGE — SLIDE UNCLIPPING INVARIANT')) {
    errors.push('server/lib/html-injector.mjs: missing SLIDE UNCLIPPING INVARIANT comment')
  }
  if (!injectorSrc.includes('.reveal-viewport.reveal-scroll .scroll-page-content{height:100%!important;overflow:visible!important;max-height:none!important;contain:none!important}')) {
    errors.push('server/lib/html-injector.mjs: .scroll-page-content must keep overflow:visible!important;max-height:none!important;contain:none!important')
  }
  if (!injectorSrc.includes('.reveal-viewport.reveal-scroll .scroll-page{position:absolute!important;margin:0!important;overflow:visible!important;max-height:none!important;contain:none!important}')) {
    errors.push('server/lib/html-injector.mjs: .scroll-page must keep overflow:visible!important;max-height:none!important;contain:none!important')
  }

  const shapePath = path.join(root, 'src/shapes/HtmlPageShape.tsx')
  const shapeSrc = fs.readFileSync(shapePath, 'utf8')
  if (!shapeSrc.includes('DO NOT CHANGE — SLIDE UNCLIPPING INVARIANT')) {
    errors.push('src/shapes/HtmlPageShape.tsx: missing SLIDE UNCLIPPING INVARIANT comment')
  }
  if (!shapeSrc.includes("width: isDeckShape ? shape.props.w + 4000 : '100%'") ||
      !shapeSrc.includes("height: isDeckShape ? shape.props.h + 4000 : '100%'")) {
    errors.push('src/shapes/HtmlPageShape.tsx: deck iframe wrapper must preserve + 4000 bleed on width and height')
  }

  for (const rel of ['src/App.tsx', 'src/ProjectNameControls.tsx']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    if (src.includes('Complete book item') || src.includes('completeBook: true')) {
      errors.push(`${rel}: book item lifecycle (Complete / Edit) belongs in the CLI (tlda book), not browser UI buttons`)
    }
  }

  return errors
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkSlideUnclippingAndBookUi()
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  } else {
    console.log('slide-unclipping-and-book-ui-guard: slide unclipping and CLI-only book lifecycle invariants verified')
  }
}
