// The orientation rule for a paper's sections, one implementation for every
// caller: the guidance repository's edit hook (dot-claude bin/tex-lint-hook.mjs)
// imports it from here, and the server runs it on each paper build so the
// findings appear in the document's build warnings. Moved from dot-claude on
// 2026-11-24, unchanged; what it checks belongs to the guidance agent.

// The orientation of a section (skills/orienting-a-section) sits at its head in
// an `orientation` environment. An edit to an appendix section or subsection
// with no orientation is told so, and so is an edit to a section whose
// orientation lacks one of its items.
const ORIENTATION_ITEMS = ['Reference', 'Differences', 'Idea', 'Intention']
const SECTION_LEVEL = { section: 1, subsection: 2, subsubsection: 3 }

export function lintSectionOrientation(rawText, filePath, { addedLines = null } = {}) {
  if (!filePath.endsWith('.tex')) return []
  const lines = rawText.split('\n')
  const units = []
  const stack = []
  const unitOfLine = new Array(lines.length).fill(null)
  let inPlan = null
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('%')) continue
    const heading = /^\\(section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\{(.*)/.exec(trimmed)
    if (heading) {
      const level = SECTION_LEVEL[heading[1]]
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop()
      const title = heading[2].replace(/\}\s*(\\label\{[^}]*\})?\s*$/, '').slice(0, 60)
      const unit = { level, line: i + 1, title, parent: stack[stack.length - 1] || null, plan: null, added: 0 }
      units.push(unit)
      stack.push(unit)
      continue
    }
    const unit = stack[stack.length - 1] || null
    unitOfLine[i] = unit
    const begin = /\\begin\{orientation\}(\[\s*done\b[^\]]*\])?/.exec(trimmed)
    if (begin && unit) {
      inPlan = { line: i + 1, done: Boolean(begin[1]), status: (begin[1] || '').replace(/^\[\s*|\s*\]$/g, ''), items: new Set(), touched: false }
      if (!unit.plan) unit.plan = inPlan
    }
    if (inPlan) {
      for (const m of trimmed.matchAll(/\\item\[([A-Za-z]+)\]/g)) inPlan.items.add(m[1])
      if (addedLines === null || addedLines.has(trimmed)) inPlan.touched = true
      if (/\\end\{orientation\}/.test(trimmed)) inPlan = null
      continue
    }
    if (!unit || !trimmed) continue
    if (addedLines !== null && !addedLines.has(trimmed)) continue
    unit.added++
  }

  // In an appendix every section and subsection has its own orientation. A
  // file named as an appendix is one throughout; in any other file, only the
  // sections after its `\appendix` are (a manuscript's body comes before it).
  const pathIsAppendix = /appendix|supplement/i.test(filePath)
  const appendixLine = lines.findIndex(line => /^\s*\\appendix\b/.test(line)) + 1
  const inAppendix = unit => pathIsAppendix || (appendixLine > 0 && unit.line > appendixLine)
  const isAppendix = units.some(inAppendix)
  const missingMessage = unit => `"${unit.title}" has no orientation at its head: \\begin{orientation} with Reference, Differences, Idea and Intention (skill orienting-a-section). If you cannot name the reference, ask him`
  const findings = []
  const checked = new Set()
  // An edit that adds text under an orientation marked done is told so: done
  // and untouched is a different state from done and then changed.
  const passed = new Set()
  const checkPassed = (unit, plan) => {
    if (addedLines === null || !plan.done || unit.added === 0 || passed.has(plan)) return
    passed.add(plan)
    findings.push({ line: plan.line, message: `this section's orientation is marked ${plan.status}, and this edit adds text under it after that. Tell him: a section marked done and then changed is not the section that was marked` })
  }
  const checkItems = plan => {
    if (plan.done || checked.has(plan)) return
    checked.add(plan)
    const missing = ORIENTATION_ITEMS.filter(name => !plan.items.has(name))
    if (missing.length) findings.push({ line: plan.line, message: `this orientation is missing ${missing.map(m => `\\item[${m}]`).join(', ')}` })
  }

  if (isAppendix) {
    const owed = new Set()
    for (const unit of units.filter(inAppendix)) {
      if (unit.plan && unit.plan.touched) checkItems(unit.plan)
      if (unit.added === 0) continue
      let nearest = true
      for (let u = unit; u; u = u.parent) {
        if (u.level > 2) continue
        if (u.plan) { checkItems(u.plan); if (nearest) checkPassed(unit, u.plan) }
        else owed.add(u)
        nearest = false
      }
    }
    for (const unit of units) if (owed.has(unit)) findings.push({ line: unit.line, message: missingMessage(unit) })
    const others = units.filter(u => inAppendix(u) && u.level <= 2 && !u.plan && !owed.has(u)).length
    if (owed.size && others) findings.push({ line: 1, message: `${others} other sections and subsections of this appendix have no orientation; every section and subsection of an appendix has one` })
  }

  // Outside an appendix no block is owed. One that is there is checked.
  for (const unit of units.filter(unit => !inAppendix(unit))) {
    let plan = null
    for (let u = unit; u && !plan; u = u.parent) plan = u.plan
    if (!plan) continue
    if (plan.touched || unit.added > 0) checkItems(plan)
    checkPassed(unit, plan)
  }
  return findings
}
