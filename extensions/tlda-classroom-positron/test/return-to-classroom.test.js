'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { returnToClassroom } = require('../src/return-to-classroom')

test('explicit return uses the held credential and opens only the one-use transfer', async () => {
  const calls = [], opened = []
  const credential = 'existing-control-credential'
  await returnToClassroom({ server: 'https://backend.example', assignmentId: 'homework-6', classroomToken: credential,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify(calls.length === 1 ? { role: 'student', courseId: 'course' }
        : { transferUrl: 'https://reader.example/app.html?course=course&assignment=homework-6&transfer=one-use-control' }))
    }, open: async url => { opened.push(url); return true },
  })
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/api/classroom/me', '/api/classroom/courses/course/device-transfer'])
  for (const call of calls) assert.equal(call.init.headers['x-tlda-student-token'], credential)
  assert.equal(JSON.parse(calls[1].init.body).returnPath, '/?assignment=homework-6')
  assert.equal(opened.length, 1)
  assert.equal(opened[0].includes(credential), false)
  assert.equal(calls.some(call => /register|login|rotate|export/.test(call.url)), false)
})

test('refused identity or unsafe transfer cannot open a browser or register', async () => {
  for (const control of ['identity', 'transfer']) {
    let calls = 0
    await assert.rejects(returnToClassroom({ server: 'https://backend.example', assignmentId: 'homework-6', classroomToken: 'held-control',
      fetchImpl: async () => {
        calls++
        if (control === 'identity') return new Response('{}', { status: 401 })
        return new Response(JSON.stringify(calls === 1 ? { role: 'student', courseId: 'course' }
          : { transferUrl: 'https://reader.example/app.html?course=course&transfer=one-use&classroomToken=held-control' }))
      }, open: async () => assert.fail('A refused return must not open a browser'),
    }), control === 'identity' ? /did not identify a student/ : /no safe one-use/)
    assert.equal(calls, control === 'identity' ? 1 : 2)
  }
})
