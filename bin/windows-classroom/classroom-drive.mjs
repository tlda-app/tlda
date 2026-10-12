// Windows classroom acceptance through the actual browser and Positron controls.
// REHEARSAL_JSON is the reviewed inactive-course input tuple, never a fixture ZIP.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { unzipSync, strFromU8 } from 'fflate'

const config = JSON.parse(process.env.REHEARSAL_JSON || '{}')
assert.equal(config.inactiveTesting, true, 'reviewed inactive-testing inputs are required')
const origin = new URL(config.classroomOrigin)
assert.equal(origin.protocol, 'https:')
assert.equal(origin.href, origin.origin + '/')
assert.equal(origin.username + origin.password, '')
for (const key of ['registrationUrl', 'homeworkUrl']) {
  const url = new URL(config[key])
  assert.equal(url.origin, origin.origin, `${key} must use the classroom origin`)
  assert.equal(url.username + url.password, '')
  assert.equal(url.searchParams.has('classroomToken'), false)
  assert.equal(url.searchParams.has('name'), false)
  assert.equal(url.searchParams.get('course'), config.courseId)
}
assert.equal(new URL(config.registrationUrl).searchParams.get('workspace'), 'classroom-register')
for (const key of ['zipSha256', 'memberSha256']) assert.match(config[key], /^[a-f0-9]{64}$/)
assert.match(config.issuedTuple.templateVersion, /^[a-f0-9]{40}$/)
assert.match(config.issuedTuple.templateBuildTree, /^[a-f0-9]{40}$/)
assert.equal(config.issuedTuple.templateSha256, config.memberSha256)
assert.equal(config.issuedTuple.templateFile, config.memberPath)
assert.match(config.issuedTuple.templateSourceEnvironment, /^[A-Za-z0-9._-]+$/)
for (const key of ['templateDocKey', 'templateVersion', 'templateBuildTree', 'templateFile', 'templateSourceFile', 'templateSourceEnvironment', 'templateArchiveFile', 'templateSha256']) assert.ok(config.issuedTuple[key], `missing issued ${key}`)
assert.ok(config.courseId && config.assignmentId)
assert.ok(config.memberPath.endsWith('.qmd'))
assert.ok(typeof config.renderedText === 'string' && config.renderedText.length >= 10, 'a real rendered homework heading is required')
const extensionUrl = new URL(config.extensionUrl)
assert.equal(extensionUrl.protocol, 'https:')
assert.equal(extensionUrl.username + extensionUrl.password, '')
assert.match(config.extensionSha256, /^[a-f0-9]{64}$/)
assert.ok(config.extensionVersion)
assert.match(config.answerId, /^ans-[A-Za-z0-9_-]+$/)
assert.ok(typeof config.answerText === 'string' && /^[A-Za-z0-9 ,.!?'-]{10,200}$/.test(config.answerText), 'one bounded plain-text test-student answer is required')

if (process.argv.includes('--check-input')) {
  console.log('Reviewed input structure is valid; no browser, IDE, download or submission was exercised.')
  process.exit(0)
}
assert.equal(process.platform, 'win32', 'The classroom IDE acceptance requires an actual Windows desktop')

const evidence = path.resolve('classroom-evidence')
fs.mkdirSync(evidence, { recursive: true })
const record = { steps: [], input: config, accepted: false }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const drive = (action, ...args) => {
  const result = spawnSync(process.execPath, ['positron-drive.mjs', '9222', action, ...args], {
    encoding: 'utf8', timeout: 360000,
  })
  if (result.status !== 0) throw new Error(`Positron ${action} failed (${result.status ?? result.error?.code})`)
  return result.stdout
}
const step = name => { record.steps.push({ name, at: new Date().toISOString() }); console.log(name) }
const screenshot = name => drive('screenshot', path.join(evidence, name + '.png'))
const palette = label => drive('command', label)
function answerEdit(source) {
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) || []
  const starts = lines.flatMap((text, index) => {
    const id = text.match(/^:{3,}\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)(?=[\s}])[^}]*\}/)?.[1]
    return id === config.answerId ? [index] : []
  })
  assert.equal(starts.length, 1, 'reviewed answer field must occur exactly once')
  const start = starts[0]
  assert.ok(lines[start].includes('.callout-answer'), 'reviewed field must be a real answer callout')
  let end = start + 1
  while (end < lines.length && !/^:{3,}\s*$/.test(lines[end].trim())) end++
  assert.ok(end < lines.length, 'answer callout closing fence missing')
  const placeholders = []
  let codeFence = null
  for (let index = start + 1; index < end; index++) {
    const fence = lines[index].match(/^\s*(`{3,}|~{3,})([^\r\n]*)/)
    if (codeFence) {
      if (fence && fence[1][0] === codeFence[0] && fence[1].length >= codeFence.length && !fence[2].trim()) codeFence = null
      continue
    }
    if (fence) { codeFence = fence[1]; continue }
    if (/^\s*\*?\(?your answer here\)?\*?\s*$/i.test(lines[index])) placeholders.push(index)
  }
  assert.equal(placeholders.length, 1, 'reviewed field must contain one prose placeholder; never edit a code chunk')
  const index = placeholders[0]
  const removed = lines[index].replace(/\r?\n$/, '')
  const eol = lines[index].endsWith('\r\n') ? '\r\n' : lines[index].endsWith('\n') ? '\n' : ''
  const after = [...lines]
  after[index] = config.answerText + eol
  return { line: index + 1, before: source, after: after.join(''), removed, added: config.answerText }
}
let browser
let token
try {
  browser = await chromium.launch({ channel: 'msedge', headless: false })
  const context = await browser.newContext({ acceptDownloads: true })
  const page = await context.newPage()
  const response = await page.goto(config.registrationUrl, { timeout: 45000 })
  assert.ok(response?.ok(), 'normal inactive registration page must be reachable')
  await page.getByLabel('Preferred name', { exact: true }).fill('Windows classroom check')
  await page.getByLabel('University login', { exact: true }).fill(`windows-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`)
  await page.getByRole('button', { name: 'Register', exact: true }).click()
  const connect = page.getByRole('link', { name: 'Connect Positron', exact: true })
  await connect.waitFor({ timeout: 30000 })
  const connectUrl = new URL(await connect.getAttribute('href'))
  assert.equal(connectUrl.protocol, 'positron:')
  assert.equal(connectUrl.searchParams.get('server'), origin.origin)
  token = connectUrl.searchParams.get('token')
  assert.match(token, /^[a-f0-9]{64}$/)
  console.log(`::add-mask::${token}`)
  const get = route => context.request.get(origin.origin + '/api/classroom' + route, {
    headers: { 'x-tlda-student-token': token }, timeout: 30000,
  })
  const assignmentPath = '/assignments/' + encodeURIComponent(config.assignmentId)
  const assignmentResponse = await get(assignmentPath)
  assert.equal(assignmentResponse.status(), 200)
  const assignment = await assignmentResponse.json()
  assert.equal(assignment.courseId, config.courseId)
  for (const [key, value] of Object.entries(config.issuedTuple)) assert.equal(assignment[key], value, `issued ${key} differs`)
  assert.equal((await get(assignmentPath + '/mine')).status(), 404, 'fresh student must not already have a submission')
  step('Registered a fresh student on the normal inactive classroom surface; exact frozen tuple and absent submission checked')

  // Counterfactual: the newly added strict CDP check must reject a false condition.
  const negative = spawnSync(process.execPath, ['positron-drive.mjs', '9222', 'requireexpr', 'false', '1'], { timeout: 15000 })
  assert.equal(negative.status, 13, 'strict CDP counterfactual must fail for the false condition')
  await connect.click()
  drive('requiretext', 'Positron is connected to the class.', '45')
  screenshot('connected')
  step('Real course Connect Positron link reached the installed extension URI handler')

  await page.getByRole('link', { name: 'Continue to class', exact: true }).click()
  await page.goto(config.homeworkUrl, { timeout: 45000 })
  let link
  for (let attempt = 0; attempt < 60 && !link; attempt++) {
    for (const frame of page.frames()) {
      const candidate = frame.getByRole('link', { name: 'Download this assignment', exact: true })
      if (await candidate.count() === 1 && await candidate.isVisible()) { link = candidate; break }
    }
    if (!link) await pause(500)
  }
  assert.ok(link, 'normal homework page must expose its download control')
  const linkHref = await link.evaluate(element => element.href)
  assert.equal(new URL(linkHref).origin, origin.origin)
  assert.equal(new URL(linkHref).pathname, '/api/classroom' + assignmentPath + '/handout.zip')
  const pending = page.waitForEvent('download', { timeout: 45000 })
  await link.click()
  const download = await pending
  assert.equal(await download.failure(), null)
  const zipPath = path.resolve('issued-handout.zip')
  await download.saveAs(zipPath)
  const archiveBytes = fs.readFileSync(zipPath)
  assert.equal(sha(archiveBytes), config.zipSha256, 'download must be the exact normally issued archive')
  const files = unzipSync(archiveBytes)
  for (const file of Object.keys(files)) {
    assert.ok(!file.startsWith('/') && !file.includes('\\') && !file.split('/').includes('..') && !/^[A-Za-z]:/.test(file), 'unsafe archive path')
  }
  assert.ok(files[config.memberPath], 'exact issued member must exist')
  assert.equal(sha(files[config.memberPath]), config.memberSha256)
  const source = strFromU8(files[config.memberPath])
  const scalar = key => source.match(new RegExp('^' + key + ':\\s*["\']?([^\\r\\n"\']+)', 'm'))?.[1].trim()
  assert.equal(scalar('tlda-classroom-server')?.replace(/\/$/, ''), origin.origin)
  assert.equal(scalar('tlda-classroom-assignment'), config.assignmentId)
  const extracted = path.resolve('issued-handout')
  const psQuote = value => "'" + value.replaceAll("'", "''") + "'"
  const expanded = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(extracted)}`], { encoding: 'utf8', timeout: 30000 })
  assert.equal(expanded.status, 0, 'normal Windows ZIP extraction must succeed')
  const qmd = path.join(extracted, config.memberPath)
  for (const [file, bytes] of Object.entries(files)) if (!file.endsWith('/')) assert.equal(sha(fs.readFileSync(path.join(extracted, file))), sha(bytes))
  step('Downloaded through the real homework control and extracted the unchanged issued archive; every extracted byte checked')

  const launched = spawnSync(process.env.POSITRON_EXE, ['--reuse-window', path.dirname(qmd), qmd], { timeout: 30000, encoding: 'utf8' })
  assert.equal(launched.status, 0, 'installed Positron must open the downloaded folder and QMD')
  drive('requiretext', path.basename(qmd), '45')
  drive('open', path.basename(qmd))
  screenshot('issued-workspace')
  assert.equal(source.includes(config.answerText), false, 'issued template must not already contain the test answer')
  const edit = answerEdit(source)
  drive('answer', String(edit.line), config.answerText)
  const saveDeadline = Date.now() + 10000
  while (fs.readFileSync(qmd, 'utf8') !== edit.after && Date.now() < saveDeadline) await pause(200)
  assert.equal(fs.readFileSync(qmd, 'utf8'), edit.after, 'normal IDE save must contain exactly the reviewed answer-only edit')
  const checkOriginalFiles = () => {
    assert.equal(sha(fs.readFileSync(zipPath)), config.zipSha256, 'immutable issued ZIP control changed')
    for (const [file, bytes] of Object.entries(files)) if (!file.endsWith('/')) {
      const expected = file === config.memberPath ? Buffer.from(edit.after) : bytes
      assert.equal(sha(fs.readFileSync(path.join(extracted, file))), sha(expected), `non-answer bytes changed: ${file}`)
    }
  }
  checkOriginalFiles()
  record.answerEdit = { answerId: config.answerId, line: edit.line, removed: edit.removed, added: edit.added, beforeSha256: config.memberSha256, afterSha256: sha(Buffer.from(edit.after)) }
  screenshot('saved-answer')
  step('Typed one test-student answer through the real source editor, saved normally, and checked the exact answer-only diff and all issued code/support bytes')
  palette('Homework: Check this submission')
  drive('requiretext', 'This looks ready to hand in.', '30')
  // Use the IDE's own Preview command; no batch render or probe file substitutes.
  const html = qmd.replace(/\.qmd$/, '.html')
  assert.equal(fs.existsSync(html), false, 'issued archive must not carry a pre-rendered acceptance page')
  palette('Quarto: Preview')
  const renderDeadline = Date.now() + 600000
  while (!fs.existsSync(html) && Date.now() < renderDeadline) await pause(1000)
  assert.ok(fs.existsSync(html), 'IDE Preview did not produce the document within the bound')
  assert.ok(fs.readFileSync(html, 'utf8').includes(config.renderedText), 'rendered homework content missing')
  checkOriginalFiles()
  screenshot('ide-preview')
  step('IDE Preview produced the real downloaded homework HTML; actual viewer screenshot still requires visual review')

  // Ask the installed extension to ZIP the actual saved work, then inspect its
  // QMD before the same extension performs Submit. Never construct an upload.
  drive('open', path.basename(qmd))
  palette('Homework: Zip for submission')
  const submittedZip = qmd.replace(/\.qmd$/, '-submission.zip')
  const zipDeadline = Date.now() + 30000
  while (!fs.existsSync(submittedZip) && Date.now() < zipDeadline) await pause(200)
  assert.ok(fs.existsSync(submittedZip), 'installed extension did not create its submission archive')
  const submissionFiles = unzipSync(fs.readFileSync(submittedZip))
  assert.equal(strFromU8(submissionFiles[path.basename(qmd)] || new Uint8Array()), edit.after, 'extension submission archive must contain the exact saved answer')
  record.submissionArchiveSha256 = sha(fs.readFileSync(submittedZip))
  drive('open', path.basename(qmd))
  palette('Homework: Submit')
  drive('requiretext', 'Handed in ' + config.assignmentId, '180')
  const receiptResponse = await get(assignmentPath + '/mine')
  assert.equal(receiptResponse.status(), 200, 'extension notification must correspond to a real new submission')
  const receipt = await receiptResponse.json()
  assert.equal(receipt.assignmentId, config.assignmentId)
  assert.ok(receipt.contentRef && receipt.submittedAt)
  assert.ok(receipt.answerIds?.includes(config.answerId), 'server receipt must retain the answered exercise id')
  checkOriginalFiles()
  screenshot('handed-in')
  record.receipt = receipt
  step('Real Homework Submit command and server receipt agree for the fresh student')
  const ownWork = new URL(config.registrationUrl)
  ownWork.searchParams.set('workspace', 'classroom-work')
  ownWork.searchParams.set('assignment', config.assignmentId)
  await page.goto(ownWork.href, { timeout: 45000 })
  let renderedAnswer
  const answerDeadline = Date.now() + 180000
  let nextReload = Date.now() + 5000
  while (!renderedAnswer && Date.now() < answerDeadline) {
    for (const frame of page.frames()) {
      if (!new URL(frame.url() || 'about:blank').pathname.startsWith('/docs/' + encodeURIComponent(receipt.contentRef) + '/')) continue
      const candidate = frame.locator('#' + config.answerId)
      if (await candidate.count() === 1 && await candidate.isVisible() && (await candidate.innerText()).includes(config.answerText)) { renderedAnswer = candidate; break }
    }
    if (!renderedAnswer) {
      // StudentWork explicitly asks the student to reload while the ordinary
      // submission render is pending. Follow that visible instruction only.
      if (Date.now() >= nextReload && await page.getByText('Your submission is still being prepared. Give it a moment and reload.', { exact: true }).count()) {
        await page.reload({ timeout: 45000 })
        nextReload = Date.now() + 5000
      }
      await pause(1000)
    }
  }
  assert.ok(renderedAnswer, 'student own-work surface must render the submitted answer in its actual answer callout')
  await renderedAnswer.screenshot({ path: path.join(evidence, 'server-answer.png') })
  step('Actual student own-work page displays the submitted answer in the server-rendered answer field')
  record.automatedStepsPassed = true
  record.remainingProof = 'Review actual IDE screenshots; instructor marking, return, photos and reply are separate browser acceptance obligations.'
} catch (error) {
  record.failure = String(error.message).replace(/[a-f0-9]{64}/gi, '[redacted]').replace(/classroomToken=[^&\s]+/g, 'classroomToken=[redacted]')
  try { screenshot('failure') } catch {}
  console.error(record.failure)
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(record, null, 2) + '\n')
  await browser?.close()
}
