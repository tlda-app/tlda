// Which files are this repository's tests. One answer, read by the suite runner
// and by the import guard, so the two cannot disagree about what a test is.
//
// It used to be an allowlist: nine top-level directories intersected with three
// extensions, plus EXTRA_TEST_FILES for the files that arrangement could not
// see. On 2026-10-31 that allowlist was hiding **125 tracked test files** —
// `agent-launch` (30), `cli` (28), `agent-runtime` (10) and `extensions` (6)
// were absent from it entirely, and `.mts`/`.tsx` were invisible even inside
// directories that were on it, which accounted for 24 more in `tests/` alone.
// 108 of those 125 passed. Nobody got any credit for them and nobody would have
// heard if they broke.
//
// The allowlist's real defect was not that it was incomplete. It was that
// nothing computed its complement, so a test outside it was never reported as
// excluded — it was simply never mentioned, and the suite's closing count
// described only what it had found. EXTRA_TEST_FILES is the evidence: a manual
// hatch, used twice against 125 misses, papering over the gap one file at a
// time. This replaces it rather than extending it, so that there is no "outside
// the discovered set" left for a check to miss.
//
// Derived from `git ls-files` rather than a filesystem walk, because a walk
// descends into nested checkouts. `.claude/worktrees/` and friends hold whole
// copies of this repository; walking the tree reports their tests as ours, and
// a first measurement of this gap came back as 10,616 undiscovered files for
// exactly that reason.

import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Every extension a test is written in here. `.mts` and `.tsx` are the two the
// old pattern missed; the rest are included so a new one is not a silent gap.
export const TEST_FILE = /(?:^|[-.])test\.(?:mjs|cjs|js|ts|mts|cts|tsx|jsx)$/

// Not source. `server/projects/` is document project data, and some projects
// carry their own test files inside a shadow repository — today
// `server/projects/chapter-programming-reference-history-compare-0328/shadow-repo/tests/classroom-index.test.mjs`,
// which the suite has been executing. What the suite runs must not depend on
// which documents happen to be linked: that is the same disease as running from
// a non-canonical checkout, where no check proves anything because nobody can
// say what was in the run.
const NOT_SOURCE = ['server/projects/']

export function discoverTests(root = ROOT) {
  let tracked
  try {
    tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
  } catch (e) {
    // Loud, with the state the failure already holds. A fallback here would be
    // the allowlist again under another name, reached exactly when nobody is
    // looking.
    throw new Error(
      `test discovery needs the file list from Git and could not get it: ${e?.message || e}\n` +
      `  root: ${root}\n` +
      `  reproduce with: git -C ${root} ls-files -z`,
    )
  }

  return tracked
    .split('\0')
    .filter(Boolean)
    .filter((file) => TEST_FILE.test(path.basename(file)))
    .filter((file) => !NOT_SOURCE.some((prefix) => file.startsWith(prefix)))
    .sort()
}
