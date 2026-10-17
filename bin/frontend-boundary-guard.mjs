#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// First extraction only. Layers, credentials and recording remain shared under
// their existing ownership; this does not claim a whole-editor boundary.
export const SHARED_CONTROL_FILES = [
  'src/SvgDocument.tsx',
  'src/DocumentCanvasControls.tsx',
  'src/documentControls.ts',
  'src/DocumentPanel.tsx',
  'src/panels/PrefsTab.tsx',
  'src/panels/TocTab.tsx',
  'src/composerMicAppearance.ts',
]
const ALLOWED_CLASSROOM_IMPORTS = new Map([
  ['src/SvgDocument.tsx', new Set(['src/classroom/BookLayersSlot'])],
])
const APPLICATION_MODULES = new Set(['src/ApplicationDocumentEditor', 'src/documentControlRoute'])

export function controlBoundaryViolations(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const errors = []
  const inspectModule = node => {
    if (!node || !ts.isStringLiteralLike(node)) return
    const specifier = node.text
    const target = specifier.startsWith('.')
      ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)).replace(/\.(?:tsx?|mjs|js)$/, '')
      : specifier
    const applicationOwned = /(?:^|\/)(?:classroom|workspace)(?:\/|$)/.test(target)
      || /(?:^|\/)Classroom[A-Z]/.test(target)
      || APPLICATION_MODULES.has(target)
    if (applicationOwned && !ALLOWED_CLASSROOM_IMPORTS.get(file)?.has(target)) {
      errors.push(`${file}: application-owned import ${specifier}`)
    }
  }
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) inspectModule(node.moduleSpecifier)
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) inspectModule(node.argument.literal)
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) inspectModule(node.arguments[0])
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'get' && node.arguments[0]?.text === 'course') {
        errors.push(`${file}: course selection belongs in application composition`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return errors
}

export function checkSharedControlBoundary() {
  return SHARED_CONTROL_FILES.flatMap(file => controlBoundaryViolations(file, fs.readFileSync(path.join(ROOT, file), 'utf8')))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkSharedControlBoundary()
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  } else console.log(`frontend-boundary-guard: ${SHARED_CONTROL_FILES.length} shared control files checked`)
}
