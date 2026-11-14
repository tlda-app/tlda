#!/usr/bin/env node
// Measure rendered wraps for a concatenated gold corpus (.qmd joined from
// several lectures with `<!-- SOURCE: lectures/LectureN.qmd @ SHA -->`
// markers) against each lecture's rendered Reveal HTML, and write the
// `--measurements` JSON that `rater.py train|score` reads.
//
//   node cli/lib/slide-rater/measure-corpus.mjs \
//     --qmd corpus/train.qmd --first Lecture1 --html-dir <dir> --out <json> \
//     [--html-base <url the HTML files were fetched from>]
//
// <dir> holds LectureN.html for every lecture in the corpus. A slide is
// attributed to the lecture whose SOURCE segment holds its first source
// line; HTML slides are aligned to that lecture's slides by heading
// (alignHtmlSlidesToQmd). A slide whose rendered heading is not its source
// title (markup aside) is dropped and listed, never measured against the
// wrong slide.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkSlideGeometry, toRaterMeasurements } from '../slide-geometry-check.mjs'

const RATER_DIR = path.dirname(fileURLToPath(import.meta.url))

const LIST_SLIDES_PY = `
import json, re, sys
sys.path.insert(0, sys.argv[1])
import extractor
qmd, first = sys.argv[2], sys.argv[3]
raw = open(qmd, encoding="utf-8").read().splitlines()
seg, cur = [], first
for ln in raw:
    m = re.search(r"SOURCE: lectures/(\\S+)\\.qmd", ln)
    if m: cur = m.group(1)
    seg.append(cur)
pos, out = 0, []
for s in extractor.parse_qmd(qmd):
    head = next((l for l in s.source_lines if l.strip()), None)
    k = pos
    while head is not None and k < len(raw) and raw[k].rstrip() != head.rstrip():
        k += 1
    if head is None or k >= len(raw):
        raise SystemExit(f"slide {s.index}: first source line {head!r} not found in {qmd} after line {pos}")
    pos = k + 1
    out.append({"slideIndex": s.index + 1, "title": s.title, "lecture": seg[k]})
json.dump(out, sys.stdout)
`

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '')
    opts[key] = argv[i + 1]
    i += 1
  }
  for (const k of ['qmd', 'first', 'html-dir', 'out']) {
    if (!opts[k]) throw new Error(`measure-corpus: --${k} is required (got ${JSON.stringify(argv)})`)
  }
  return opts
}

function normTitle(s) {
  return String(s || '')
    .replace(/\^\[[^\]]*\]/g, '')
    .replace(/\[([^\]]*)\]\{[^}]*\}/g, '$1')
    .replace(/\$[^$]*\$/g, '')
    .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&le;/g, '≤').replace(/&ge;/g, '≥')
    .toLowerCase()
    .replace(/[^a-z0-9≤≥<>]/g, '')
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export async function measureCorpus(opts) {
  const qmd = path.resolve(opts.qmd)
  const slides = JSON.parse(execFileSync('python3', ['-I', '-c', LIST_SLIDES_PY, RATER_DIR, qmd, opts.first], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  }))
  const lectures = [...new Set(slides.map(s => s.lecture))]
  const out = {
    corpus: path.basename(qmd),
    corpusSha256: sha256(qmd),
    observedAt: new Date().toISOString(),
    collector: 'cli/lib/slide-geometry-check.mjs checkSlideGeometry -> toRaterMeasurements',
    lectures: [],
    dropped_title_mismatch: [],
    slides: [],
  }
  for (const lecture of lectures) {
    const html = path.join(path.resolve(opts['html-dir']), `${lecture}.html`)
    if (!fs.existsSync(html)) {
      throw new Error(`measure-corpus: ${lecture} has ${slides.filter(s => s.lecture === lecture).length} slides in ${qmd} but ${html} does not exist`)
    }
    const subset = slides.filter(s => s.lecture === lecture)
    const geo = await checkSlideGeometry(html, { timeoutMs: 180000 })
    const measured = toRaterMeasurements(geo, subset).slides
    const kept = []
    for (const m of measured) {
      const title = subset.find(s => s.slideIndex === m.slide_index + 1)?.title ?? null
      const heading = m.blocks.find(b => b.tag === 'h1' || b.tag === 'h2')?.text ?? ''
      const a = normTitle(heading.replace(/\s*\d+$/, ''))
      const b = normTitle(title)
      if (a === b || (a && b && (a.includes(b) || b.includes(a)))) {
        kept.push({ slide_index: m.slide_index, title, lecture, blocks: m.blocks })
      } else {
        out.dropped_title_mismatch.push({ slide_index: m.slide_index, lecture, source_title: title, rendered_heading: heading })
      }
    }
    out.slides.push(...kept)
    out.lectures.push({
      lecture,
      html: opts['html-base'] ? `${opts['html-base'].replace(/\/$/, '')}/${lecture}.html` : path.basename(html),
      htmlSha256: sha256(html),
      sourceSlides: subset.length,
      renderedSlides: geo.slides.length,
      measuredSlides: kept.length,
      wrappedBlocks: kept.reduce((n, s) => n + s.blocks.filter(b => b.reflowLines.length > 0).length, 0),
    })
  }
  fs.writeFileSync(path.resolve(opts.out), `${JSON.stringify(out, null, 1)}\n`)
  return out
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await measureCorpus(parseArgs(process.argv.slice(2)))
  console.table(result.lectures.map(({ html, htmlSha256, ...rest }) => rest))
  console.log(`${result.slides.length} slides measured, ${result.dropped_title_mismatch.length} dropped for title mismatch -> ${process.argv[process.argv.indexOf('--out') + 1]}`)
}
