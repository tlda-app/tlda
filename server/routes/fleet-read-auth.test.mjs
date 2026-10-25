import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'

test('fleet record reads require operator admission; classroom upload images retain cookie access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-read-auth-'))
  const configDir = join(dir, 'config')
  const uploads = join(dir, 'uploads')
  mkdirSync(configDir)
  mkdirSync(uploads)
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: uploads }))
  process.env.TLDA_CONFIG_DIR = configDir
  process.env.TLDA_TOKEN_AGENT = 'test-agent'
  process.env.TLDA_TOKEN_RW = 'test-operator'
  const { initAuth } = await import('../lib/auth.mjs')
  const { ClassroomStore } = await import('../lib/classroom-store.mjs')
  const { createFleetRouter, persistUpload } = await import('./fleet.mjs')
  initAuth()
  const classroom = new ClassroomStore(join(dir, 'classroom.db'))
  classroom.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
  classroom.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'test-student' })
  classroom.registerInstructor({ courseId: 'course', displayName: 'Teacher', universityLogin: 'teacher', token: 'test-instructor' })
  const uploaded = persistUpload({ body: Buffer.from('student upload bytes'), xFilename: 'student.png', uploadDir: uploads }).value
  let reads = 0
  const app = express()
  app.locals.classroomStore = classroom
  app.use(createFleetRouter({
    fleetStore: {
      getEventById: async id => { reads++; return { id, type: 'chat', message: 'test record' } },
      getSessionEntryById: async id => { reads++; return { id, text: 'test session' } },
    },
    requireOperationRead: (_req, _res, next) => next(),
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const routes = ['/api/events/chat/1', '/api/search-results/session/1', uploaded.url]
    for (const route of routes) {
      for (const headers of [{}, { authorization: 'Bearer invalid' }, { cookie: 'tlda_classroom_token=invalid' }]) {
        const response = await fetch(base + route, { headers })
        assert.equal(response.status, 401, route)
        assert.deepEqual(await response.json(), { error: 'Unauthorized' })
      }
    }
    assert.equal(reads, 0, 'unauthenticated callers must not reach the record store')
    for (const headers of [{ authorization: 'Bearer test-agent' }, { cookie: 'tlda_token=test-operator' }]) {
      for (const route of routes) assert.equal((await fetch(base + route, { headers })).status, 200, route)
    }
    for (const headers of [
      { cookie: 'tlda_classroom_token=test-student' },
      { 'x-tlda-student-token': 'test-student' },
      { cookie: 'tlda_classroom_token=test-instructor' },
    ]) {
      const image = await fetch(base + uploaded.url, { headers })
      assert.equal(image.status, 200)
      assert.equal(await image.text(), 'student upload bytes')
      for (const route of routes.slice(0, 2)) assert.equal((await fetch(base + route, { headers })).status, 401)
    }
    classroom.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'test-student', active: false })
    assert.equal((await fetch(base + uploaded.url, { headers: { cookie: 'tlda_classroom_token=test-student' } })).status, 401)
  } finally {
    await new Promise(resolve => server.close(resolve))
    classroom.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
