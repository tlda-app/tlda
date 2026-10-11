#!/usr/bin/env node
import { resolve } from 'node:path'
import { readTldaManifest } from '../server/lib/tlda-manifest.mjs'
import { createCourseDocumentManifest } from '../server/lib/course-document-manifest.mjs'
import { writeDocumentManifest } from '../server/lib/document-manifest.mjs'

const [siteDir, ...extra] = process.argv.slice(2)
if (!siteDir || extra.length) {
  throw new Error('usage: node bin/write-course-document-manifest.mjs <published-site-directory>')
}
const root = resolve(siteDir)
const rendered = readTldaManifest(root)
if (!rendered) throw new Error(`${root} has no tlda-manifest.json recording its ordered rendered pages; nothing written`)
const manifest = createCourseDocumentManifest(rendered.pageInfo, '')
writeDocumentManifest(root, manifest)
console.log(`Wrote document-manifest.json for ${manifest.pages.length} published course pages`)
