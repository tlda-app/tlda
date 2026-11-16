import test from 'node:test'
import assert from 'node:assert/strict'
import { autoDereferenceChatHtml, chatLinkReference, documentPreviewTarget, slidePreviewTarget } from '../src/fleet/reference-preview.mjs'

const baseUrl = 'https://app.example.test/?project=course'
const deref = html => autoDereferenceChatHtml(html, { baseUrl })

test('native and this-instance chat link addresses resolve to the existing reference', () => {
  for (const href of ['chat#123', '/chat#123', 'https://app.example.test/chat#123', '//app.example.test/chat#123']) {
    assert.equal(chatLinkReference(href, baseUrl), 'chat#123')
    const html = deref(`<a href="${href}" target="_blank" class="chat-link"><strong>original message</strong></a>`)
    assert.match(html, /class="ref-chip"/)
    assert.doesNotMatch(html, /\bchat-link\b/, 'native record activation takes precedence over generic URL navigation')
    assert.match(html, /data-token="chat#123"/)
    assert.match(html, /data-canonical-event-ref="chat#123"/)
    assert.ok(html.includes(`href="${href}"`))
    assert.ok(html.includes('<strong>original message</strong>'))
    assert.equal(deref(html), html, 'dereferencing is idempotent')
  }
})

test('external, credentialed, ambiguous and invalid addresses stay ordinary links', () => {
  for (const href of ['https://external.example/chat#123', 'https://app.example.test.evil.test/chat#123',
    'https://user:secret@app.example.test/chat#123', 'javascript:chat#123', '/elsewhere/chat#123',
    '/chat?other=1#123', '/chat#0', '/chat#9007199254740992', '/chat#123junk', '/docs/course/chat#123']) {
    assert.equal(chatLinkReference(href, baseUrl), null, href)
    const html = `<a href="${href}">chat#123</a>`
    assert.equal(deref(html), html, href)
  }
})

test('fenced examples and templates are not activated; inline authored links are', () => {
  const link = '<a href="chat#123">message</a>'
  for (const html of [`<pre><code>${link}</code></pre>`, `<template>${link}</template>`]) {
    assert.equal(deref(html), html)
  }
  assert.match(deref(`<code>${link}</code>`), /data-token="chat#123"/)
  assert.match(deref('chat#123'), /data-token="chat#123"/)
  assert.match(deref('<code>chat#123</code>'), /data-token="chat#123"/)
})

test('absolute document and slide addresses retain existing relative preview semantics', () => {
  for (const path of ['/docs/course/notes.html', '/docs/course/app/notes.html']) {
    assert.deepEqual(documentPreviewTarget(new URL(path, baseUrl).href, baseUrl), documentPreviewTarget(path, baseUrl))
  }
  const path = '/docs/course/notes.html#section-one'
  assert.deepEqual(slidePreviewTarget(new URL(path, baseUrl).href, baseUrl), slidePreviewTarget(path, baseUrl))
  assert.equal(documentPreviewTarget('https://external.example/docs/course/notes.html', baseUrl), null)
})
