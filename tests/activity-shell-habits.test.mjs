/**
 * A shell call's row says what it did: the habit agents actually have, else
 * the agent's own description, else the command.
 *
 * From the 2026-11-10 transcript catalogue (Claude class lane: 65 `sed -n`
 * reads, 40 cat/head/tail, 76 rg/grep in one sample; Bash `description` on 558
 * of 573 calls, never shown; heredocs behind `cd … &&`).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { commandActLine, renderActivityGroup } from '../src/fleet/activity-render.mjs'

const CTX = { agentLabel: () => 'w', getNickClass: () => '', getAgents: () => [], renderMarkdown: v => v, highlightSyntax: v => v, langFromFilePath: () => '' }
const row = (input) => {
  const doc = new JSDOM(renderActivityGroup([{ from: 'fleet:w', _toolName: 'Bash', _toolStatus: 'completed', _toolInput: input }], CTX)).window.document
  return { summary: doc.querySelector('.code-card .tool-detail')?.textContent ?? null, hidden: doc.querySelector('.code-card .fold-body')?.getAttribute('style') }
}

test('reads by sed, head, tail and cat say the file and lines', () => {
  assert.equal(commandActLine("sed -n '1,560p' decks/nsw-precision-nov05.qmd"), 'read nsw-precision-nov05.qmd lines 1–560')
  assert.equal(commandActLine("sed -n '1051,1060p;1130,1166p' deck.qmd"), 'read deck.qmd lines 1051–1060, 1130–1166')
  assert.equal(commandActLine('cd /Users/skip/work/tlda ; sed -n 335,380p daemon/jsonl-ingestor.mjs ; sed -n 800,850p bin/fleet-jsonl-ingester.mjs'),
    'read jsonl-ingestor.mjs lines 335–380; read fleet-jsonl-ingester.mjs lines 800–850')
  assert.equal(commandActLine('head -n 40 notes.md'), 'read notes.md (first 40 lines)')
  assert.equal(commandActLine('cat AGENTS.md'), 'read AGENTS.md')
})

test('searches say the pattern and where', () => {
  assert.equal(commandActLine('rg -n "function sendNext" bin/fleet-jsonl-ingester.mjs'), 'searched /function sendNext/ in fleet-jsonl-ingester.mjs')
})

test('a heredoc write is found behind cd, and with the redirect after the marker', () => {
  assert.equal(commandActLine("cd /x && cat > brief.md <<'EOF'\na\nb\nEOF"), 'wrote brief.md, 2 lines')
  assert.equal(commandActLine("cat <<'EOF' > /abs/path/out.md\na\nEOF"), 'wrote out.md, 1 lines')
})

test("an unrecognised command uses the agent's description, with the command behind a click", () => {
  const r = row({ command: 'npm run build', description: 'Build the client bundle' })
  assert.equal(r.summary, 'Build the client bundle')
  assert.equal(r.hidden, 'display:none')
  assert.equal(row({ command: 'git status', toolSummary: 'Check the working tree' }).summary, 'Check the working tree')
})

test('a short unrecognised command with no description is shown as itself', () => {
  assert.equal(row({ command: 'git status' }).summary, null)
})
