import assert from 'node:assert/strict'
import test from 'node:test'

import { existingDocumentPageId } from '../src/panels/document-page-target'

import type { TLPage } from 'tldraw'

const editorWith = (pageIds: string[]) => ({ getPages: () => pageIds.map(id => ({ id }) as TLPage) })

test('the first chapter, placed on the default page, is reached before its shape loads', () => {
  const editor = editorWith(['page:page', 'page:hw-ch-1'])
  assert.equal(existingDocumentPageId(editor, 'page:hw-ch-0', 1), 'page:page')
  assert.equal(existingDocumentPageId(editor, 'page:hw-ch-1', 2), 'page:hw-ch-1')
})

test('a declared sub-page that does not exist is never a navigation target', () => {
  const editor = editorWith(['page:page'])
  assert.equal(existingDocumentPageId(editor, 'page:hw-ch-7', 3), undefined)
  assert.equal(existingDocumentPageId(editor, undefined, 1), undefined)
})
