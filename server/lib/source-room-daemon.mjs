import { createHash, randomUUID } from 'crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join } from 'path'
import { execFile as execFileCb, spawnSync } from 'child_process'
import { promisify } from 'util'
import { atomicWrite } from '../../shared/atomic-write.mjs'
import * as Y from 'yjs'
import { diff } from '@codemirror/merge'
import { sourceTextDiff } from './source-text-diff.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'
import { buildAsQueued } from './project-revision-status.mjs'

const execFileAsync = promisify(execFileCb)

const SERVER_ORIGIN = Symbol('tlda-source-room-server')
const CLIENT_ORIGIN = Symbol('tlda-source-room-client')
const SOURCE_ROOM_DAEMON_PREFIX = 'source-room'
const MAX_RETRY_DELAY_MS = 30_000
// Several saves can be in flight before the room hears an acceptance. Keep
// their identities, not just their bytes: restoring old bytes is a new write.
const PUBLISHED_REVISION_MEMORY = 16

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

function atomicJson(path, value) {
  atomicWrite(path, JSON.stringify(value, null, 2))
}

function encodedPath(path) {
  return encodeURIComponent(path).replaceAll('%', '~')
}

function bufferFromBase64(value) {
  return Buffer.from(String(value || ''), 'base64')
}

function workingValue(filePath) {
  let stat
  try { stat = lstatSync(filePath) } catch (error) {
    if (error.code === 'ENOENT') return { present: false, text: '' }
    throw error
  }
  if (!stat.isFile()) throw new Error(`${filePath}: live room will not replace a non-regular working path`)
  const bytes = readFileSync(filePath)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${filePath}: working bytes are not UTF-8 text`)
  return { present: true, text }
}

function roomValue(room) {
  return { present: room.workingPresent, text: room.ytext.toString() }
}

function sameValue(a, b) {
  return a.present === b.present && a.text === b.text
}

function roomErrorKind(error) {
  const message = String(error?.message || error || '')
  const code = error?.cause?.code || error?.code
  // A failed connection or child spawn says nothing about the retained bytes.
  // Keep filesystem failures and Git/object-integrity failures held. The text
  // forms also classify snapshots written before errors carried a kind.
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)
      || /^spawn(?: \S+)? EBADF$/.test(message)
      || /^(?:fetch failed|connect (?:ECONNREFUSED|ECONNRESET|ETIMEDOUT)|getaddrinfo EAI_AGAIN)\b/.test(message)
      || /(?:^|\n)fatal: unable to access '[^'\n]+': (?:Failed to connect\b|Could not resolve host\b|Connection timed out\b|Operation timed out\b|Recv failure: Connection reset by peer\b)/.test(message)) return 'transport'
  return 'integrity'
}

async function revisionValue(repository, revision, filePath) {
  if (!revision) return { present: false, text: '' }
  const entry = (await repository.readManifest(revision)).find(item => item.path === filePath)
  if (!entry) return { present: false, text: '' }
  if (entry.mode !== '100644' && entry.mode !== '100755') {
    throw new Error(`${revision}:${filePath}: live source room cannot reconcile Git mode ${entry.mode}`)
  }
  const bytes = await repository.readBlobBytes(entry.sha256)
  if (!Buffer.isBuffer(bytes)) throw new Error(`${revision}:${filePath}: immutable source blob ${entry.sha256} could not be read`)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${revision}:${filePath}: immutable source is not UTF-8 text`)
  return { present: true, text }
}

// The project's declared `lean` roots: filed Lean documents. `lean` is a
// declared-only format (shared/document-roots.mjs), so a room's branch-derived
// roots never include one, and a companion `.lean` that nobody declared stays
// out. Only a root the room's tree holds as a regular file is published
// (git-project-sync's declared-only roots).
function declaredLeanRoots(projectRecord) {
  return (projectRecord?.documentRoots || [])
    .filter(root => root?.format === 'lean' && typeof root.path === 'string' && root.path)
    .map(root => root.path)
}

async function workingGuard(room) {
  let revision
  try {
    revision = (await execFileAsync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: join(room.paths.root, 'working'), encoding: 'utf8',
    })).stdout.trim()
  } catch (error) {
    if (error.code !== 1 || String(error.stderr || '').trim()) throw error
    const branch = (await execFileAsync('git', ['symbolic-ref', '--quiet', 'HEAD'], {
      cwd: join(room.paths.root, 'working'), encoding: 'utf8',
    })).stdout.trim()
    try {
      await execFileAsync('git', ['show-ref', '--verify', '--quiet', branch], { cwd: join(room.paths.root, 'working'), encoding: 'utf8' })
    } catch (branchError) {
      if (branchError.code === 1 && !String(branchError.stderr || '').trim()) return { revision: null, present: false }
      throw branchError
    }
    throw error
  }
  const message = (await execFileAsync('git', ['log', '-1', '--format=%B', revision], {
    cwd: join(room.paths.root, 'working'), encoding: 'utf8',
  })).stdout
  const guarded = parseGuardedSourcePinTrailer(message)
  if (guarded.error) throw new Error(`${revision}: ${guarded.error}`)
  return { revision, ...guarded }
}

async function workingRevisionValue(room, revision) {
  if (!revision) return { present: false, text: '' }
  const options = { cwd: join(room.paths.root, 'working') }
  const records = (await execFileAsync('git', ['ls-tree', '-z', revision, '--', room.filePath], { ...options, encoding: 'utf8' })).stdout.split('\0').filter(Boolean)
  const record = records.find(value => value.slice(value.indexOf('\t') + 1) === room.filePath)
  if (!record) return { present: false, text: '' }
  const [mode, type, blob] = record.slice(0, record.indexOf('\t')).split(/\s+/)
  if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error(`${revision}:${room.filePath}: live source room cannot reconcile Git mode ${mode}`)
  const bytes = (await execFileAsync('git', ['cat-file', 'blob', blob], { ...options, encoding: 'buffer' })).stdout
  if (!Buffer.isBuffer(bytes)) throw new Error(`${revision}:${room.filePath}: immutable working blob did not return bytes`)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${revision}:${room.filePath}: immutable working blob is not UTF-8 text`)
  return { present: true, text }
}

// Before source revisions were Git commits, rooms retained the fingerprint
// of an entire source snapshot. It does not name a Git tree or a file blob.
function isSourceFingerprint(revision) {
  return typeof revision === 'string' && /^sha256:[0-9a-f]{64}$/.test(revision)
}

async function isWorkingAncestor(room, ancestor, descendant) {
  try {
    await execFileAsync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: join(room.paths.root, 'working') })
    return true
  } catch (error) {
    if (error.code === 1 && !String(error.stderr || '').trim()) return false
    throw error
  }
}

async function acceptedIsBehind(room, accepted, working) {
  if (!working || working === accepted) return false
  if (!accepted) return true
  return isWorkingAncestor(room, accepted, working)
}

function hasConflictMarkers(text) {
  return text.includes('<<<<<<<') || text.includes('=======') || text.includes('>>>>>>>')
}

function mergeText({ base, current, incoming, project, filePath }) {
  const dir = join(tmpdir(), `tlda-source-room-${process.pid}-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  try {
    const paths = ['current', 'base', 'incoming'].map(name => join(dir, name))
    writeFileSync(paths[0], current)
    writeFileSync(paths[1], base)
    writeFileSync(paths[2], incoming)
    const result = spawnSync(
      'git',
      [
        'merge-file',
        '-p',
        '-L',
        `live room for ${project}:${filePath}`,
        '-L',
        'previous accepted source',
        '-L',
        `accepted server source for ${project}:${filePath}`,
        '--',
        ...paths,
      ],
      { encoding: 'utf8' },
    )
    if (result.status === 0) return { ok: true, text: result.stdout, conflicted: false }
    // merge-file returns the number of conflicts (capped at 127), not
    // just 1. Multiple changed sections must still expose the held choice.
    if (result.status > 0 && result.status <= 127 && result.stdout.includes('<<<<<<<')) {
      return { ok: true, text: result.stdout, conflicted: true }
    }
    return { ok: false, error: result.stderr || `git merge-file exited ${result.status}` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function replaceYText(ytext, text, changes = diff(ytext.toString(), text)) {
  // Keep unchanged Yjs items: disconnected editors can still have deletions
  // and insertions anchored to them. Recreating the whole file resurrects
  // deleted text and moves offline insertions to a different place.
  ytext.doc?.transact(() => {
    for (let i = changes.length - 1; i >= 0; i -= 1) {
      const change = changes[i]
      if (change.toA > change.fromA) ytext.delete(change.fromA, change.toA - change.fromA)
      if (change.toB > change.fromB) ytext.insert(change.fromA, text.slice(change.fromB, change.toB))
    }
  }, SERVER_ORIGIN)
}

function sendJson(ws, value) {
  if (ws.readyState !== 1) return false
  ws.send(JSON.stringify(value))
  return true
}

export function sourceRoomDaemonKey(project) {
  return `${SOURCE_ROOM_DAEMON_PREFIX}:${project}`
}

export function createSourceRoomDaemon({
  projectDir,
  readProject,
  sourceLifecycleStore,
  readClientSourceManifest,
  gitSyncManagerForProject,
  closeGitSyncManager = null,
  // How the room says it is holding an edit that never reached the paper, and
  // that it has stopped. Injected like everything else this file touches: the
  // room tests stand up their own project store, so importing the real
  // recorder would write these into a different store than the one under test
  // and report nothing while looking wired.
  recordHeldEdit = null,
  clearHeldEdit = null,
  pushDelayMs = 250,
  log = console,
  // The per-project publication serialization (build-dispatch
  // serializedPublication), injected by the server. Required: explicit file
  // writes run inside it so the pin check sees a stable accepted head, and
  // running unlocked is not a fallback.
  serializedPublication,
  textDiff = sourceTextDiff,
  checkAgentEdits = null,
}) {
  if (typeof gitSyncManagerForProject !== 'function') {
    throw new Error('createSourceRoomDaemon requires gitSyncManagerForProject')
  }
  if (typeof serializedPublication !== 'function') {
    throw new Error('createSourceRoomDaemon requires serializedPublication')
  }

  const rooms = new Map()

  function roomKey(project, filePath) {
    return `${project}\0${filePath}`
  }

  // Who last edited each file through the room: the editor's own id from its
  // socket, or `editedBy` on a whole-file submission. The commit that carries
  // the edit is stamped from this, so the revision names its editor instead of
  // `browser-actor-unwired`. One name per file, the latest: a revision answers
  // "whose push", never "whose line".
  const editors = new Map()
  function noteEditor(project, filePath, editedBy) {
    const id = typeof editedBy === 'string' ? editedBy.trim() : ''
    if (!id || id.length > 200 || /\s/.test(id)) return
    editors.set(roomKey(project, filePath), id)
  }
  function editorFor(project, members = []) {
    for (const filePath of members) {
      const id = editors.get(roomKey(project, filePath))
      if (id) return id
    }
    return null
  }

  function roomPaths(project, filePath) {
    const root = join(projectDir(project), '.source-room')
    const encoded = encodedPath(filePath)
    return {
      root,
      state: join(root, 'state', `${encoded}.json`),
      snapshot: join(root, 'rooms', `${encoded}.json`),
      yjs: join(root, 'yjs', `${encoded}.bin`),
      working: join(root, 'working', filePath),
    }
  }


  /**
   * Put a room's tree on the project branch, preserving anything already in it.
   *
   * **Why this is not just `standOnWorkBranch`.** Every room tree that exists
   * today is a scratch repo whose edited file was never committed to the branch,
   * so the file is UNTRACKED and `git checkout <branch>` refuses: *"the following
   * untracked working tree files would be overwritten"*. Measured on the live box
   * before shipping this: **13 of 15 existing room trees are in exactly that
   * state**, so the migration case is the one most likely to fail.
   *
   * **Nothing is deleted to get past it.** The colliding files are moved into a
   * timestamped directory beside the room, not removed -- this app does not delete
   * things, and a file that turns out to have mattered is still there. The room's
   * own file is a projection of its Yjs document, which is authoritative and is
   * rewritten immediately after hydration, so moving it costs nothing; anything
   * else that collided is a file the branch already carries.
   */
  async function standRoomOnProjectBranch(project, workingDir) {
    const gitSync = gitSyncManagerForProject(project)
    // ASYNC, because this runs inside the server. A synchronous subprocess here
    // blocks the event loop for every other request while git works, which is
    // what `lint:guards` budgets `spawnSync` in this file to stop -- and it
    // caught this before it shipped. The guard is right and the budget stays.
    const git = async (...args) => {
      try { return await execFileAsync('git', args, { cwd: workingDir, encoding: 'utf8' }) } catch (error) { return { stdout: error.stdout || '' } }
    }
    const lines = result => String(result?.stdout || '').split('\n').filter(Boolean)

    let stood = await gitSync.standOnWorkBranch(project)
    if (stood?.ok) return stood

    // WHICH FILES ARE IN THE WAY, computed rather than parsed out of git's
    // error text.
    //
    // Git refuses a checkout with two different sentences -- "untracked working
    // tree files would be overwritten" and "Your local changes to the following
    // files would be overwritten" -- and an earlier version of this matched only
    // the first. Measured on the live box: 13 room trees are untracked-only, 1
    // is modified-tracked, 2 have no project branch at all. Matching one
    // sentence left the modified one falling back into the silent drop this
    // exists to close, and `ls-files --others` would not have listed it anyway.
    //
    // So the collision set is derived: files the target commit carries that are
    // also dirty here. That covers both sentences without depending on either,
    // and it is NARROW -- only files that actually collide are touched, where
    // before every untracked file in the tree was moved on the strength of a
    // justification that covered one of them.
    const target = lines(await git('rev-parse', '--verify', '--quiet', `refs/heads/tlda/${project}`))[0]
      || lines(await git('rev-parse', '--verify', '--quiet', `refs/tlda/fetched/${project}`))[0]
    if (!target) {
      // No branch and no fetched head: adoption failed upstream and there is
      // nothing to stand on. Reported as itself rather than as a collision.
      log.warn?.(`[source-room] ${project}: NOT SYNCING — no project branch or fetched head to stand on (${stood?.status || 'unknown'})`)
      return { ok: false, status: stood?.status || 'no-project-head', reason: `${project} has no project branch to stand on` }
    }

    const carried = new Set(lines(await git('ls-tree', '-r', '--name-only', target)))
    const dirty = [...lines(await git('ls-files', '--others', '--exclude-standard')), ...lines(await git('diff', '--name-only'))]
    const colliding = [...new Set(dirty.filter(file => carried.has(file)))]

    if (colliding.length) {
      // MOVED, never deleted. This app does not delete things, and a file that
      // turns out to have mattered is still on disk. The room's own file is a
      // projection of its Yjs document, which is authoritative and is rewritten
      // on hydration, so preserving it costs nothing.
      //
      // These directories accumulate, one per collision per room, and nothing
      // sweeps them. Left deliberately: a stray directory is recoverable and a
      // swept one is not. This note is here so the next person finds a reason
      // rather than a mystery.
      const preserved = join(workingDir, '..', `working-preserved-${Date.now()}`)
      try {
        for (const file of colliding) {
          const to = join(preserved, file)
          mkdirSync(dirname(to), { recursive: true })
          renameSync(join(workingDir, file), to)
        }
        // A tracked file that was moved aside is still "modified" as far as the
        // index is concerned -- restore it from HEAD so the checkout is clean.
        await git('checkout', '--', ...colliding)
        log.info?.(`[source-room] ${project}: preserved ${colliding.length} colliding file(s) in ${preserved} to stand on the project branch`)
        stood = await gitSync.standOnWorkBranch(project)
      } catch (error) {
        return { ok: false, status: 'preserve-failed', reason: `${project} could not be moved onto its project branch: ${error.message}` }
      }
    }

    if (!stood?.ok) {
      log.warn?.(`[source-room] ${project}: NOT SYNCING — could not stand on its project branch (${stood?.status || 'unknown'}): ${stood?.reason || 'unknown'}`)
    }
    return stood
  }

  function restoredRoom(project, filePath) {
    const paths = roomPaths(project, filePath)
    const snapshot = readJson(paths.snapshot)
    const state = snapshot || readJson(paths.state) || {}
    const hasRecord = Boolean(snapshot || existsSync(paths.yjs) || existsSync(paths.state))
    const workingRevision = Object.hasOwn(state, 'workingRevision') ? state.workingRevision : state.heldRevision
    const fingerprint = isSourceFingerprint(workingRevision)
    // A previous open may have persisted this exact failed lookup as an
    // integrity hold. Recheck the bytes; keep every other recorded hold.
    const staleLookup = fingerprint && state.writeError?.trimEnd() ===
      `Command failed: git ls-tree -z ${workingRevision} -- ${filePath}\nfatal: Not a valid object name ${workingRevision}`
    const writeError = staleLookup ? null : state.writeError || null
    const ydoc = new Y.Doc()
    const ytext = ydoc.getText('source')
    try {
      if (typeof snapshot?.yjs === 'string') Y.applyUpdate(ydoc, bufferFromBase64(snapshot.yjs), SERVER_ORIGIN)
      else if (existsSync(paths.yjs)) Y.applyUpdate(ydoc, readFileSync(paths.yjs), SERVER_ORIGIN)
      else if (typeof state.working === 'string') replaceYText(ytext, state.working)
      else if (hasRecord) throw new Error(`${project}:${filePath}: retained room record has no readable text; working file is unchanged`)
      return {
        project, filePath, paths, ydoc, ytext, clients: new Set(), hasRecord,
        heldRevision: state.heldRevision || null,
        baseVerified: !fingerprint && Object.hasOwn(state, 'workingRevision'),
        workingRevision: workingRevision || null,
        sourceManifest: Array.isArray(state.sourceManifest) ? state.sourceManifest : null,
        submission: state.submission || null, queued: state.submission?.state === 'dirty',
        // Older snapshots retain the last queued submission's exact identity.
        // Their historical content hashes cannot identify a returning save.
        publishedSubmissions: Array.isArray(state.publishedSubmissions)
          ? state.publishedSubmissions.slice(-PUBLISHED_REVISION_MEMORY)
          : state.submission?.submittedRevision
            ? [{ revision: state.submission.submittedRevision, contentHash: state.submission.contentHash }]
            : [],
        blocked: Boolean(state.blocked), workingPresent: state.workingPresent !== false,
        writeError,
        writeErrorKind: writeError ? (state.writeErrorKind || roomErrorKind(writeError)) : null,
        guardedPending: false, guardError: null, timer: null, baseHash: null,
        awaitedRevision: state.awaitedRevision || null, keptOverRequest: false,
      }
    } catch (error) {
      ydoc.destroy()
      throw error
    }
  }

  async function createRoom(project, filePath, existing = null) {
    const room = existing || restoredRoom(project, filePath)
    const { paths, ydoc, ytext } = room
    const retryTransport = Boolean(room.writeError && room.writeErrorKind === 'transport')
    let sharedGitInFlight = false
    try {
      if (room.writeError && !retryTransport) throw new Error(`${project}:${filePath}: retained room could not save its working file: ${room.writeError}`)
      const disk = workingValue(paths.working)
      const before = existsSync(join(paths.root, 'working', '.git'))
        ? await workingGuard(room) : { revision: null, present: false }
      const beforeValue = before.revision ? await workingRevisionValue(room, before.revision) : { present: false, text: '' }
      if (room.hasRecord && !room.baseVerified) {
        if (isSourceFingerprint(room.workingRevision)) {
          if (before.revision && sameValue(roomValue(room), beforeValue)) setWorkingBase(room, before.revision, beforeValue)
        } else {
          const retainedBase = await workingRevisionValue(room, room.workingRevision)
          if (sameValue(roomValue(room), retainedBase)) setWorkingBase(room, room.workingRevision, retainedBase)
        }
      }
      if (room.hasRecord) {
        if (!sameValue(disk, roomValue(room)) &&
            (!room.baseVerified || !sameValue(disk, beforeValue) || before.present && room.workingRevision !== before.revision)) {
          throw new Error(`${project}:${filePath}: retained room text and materialized working file have no verified common base; both values are retained`)
        }
      } else {
        room.workingPresent = disk.present
        if (sameValue(disk, beforeValue)) setWorkingBase(room, before.revision, beforeValue)
        if (disk.text !== ytext.toString()) replaceYText(ytext, disk.text)
      }
      if (!room.hasRecord && disk.present) persistRoom(room, { writeWorking: false })
      const projectRecord = await readProject(project)
      const gitSync = gitSyncManagerForProject(project)
    // The browser editor is another daemon, like any other. Skip, 2026-08-26:
    // *"THE FKING SPEC FOR THE BROWSER EDITOR IS IT'S A NORMAL FUCKING DAEMON
    // BACKING IT LIKE EVERYTHING ELSE"* / *"NORMAL FUCKING PROJECT BRANCH"* /
    // *"it has its own fucking tree"*.
    //
    // Its own tree is right. What was wrong is what the tree WAS: a scratch
    // repo from `git init -b main`, standing on `main`, holding only the files
    // somebody had opened -- with the project's branch sitting unused beside it.
    // Everything this route did wrong came from that. It could not be pushed
    // without reparenting HEAD by hand, the server rejected it as WrongHead,
    // and settle's staging over a partial tree recorded every absent file as a
    // DELETION, which is how one browser edit published a revision with the
    // project's other documents removed.
    //
    // So it stands on `tlda/<project>` like every other checkout, and is bound
    // like every other checkout. `standOnWorkBranch` is the same call the disk
    // route makes; it was simply never made here.
    //
    // No declared selection, explicitly: `bindSource` merges over the prior
    // binding, so an omitted `documentRoots` would retain a stale persisted
    // list. The branch decides a room's roots, except a declared Lean document,
    // which no branch inference can find (declaredLeanRoots).
    gitSync.bindSource(project, join(paths.root, 'working'), {
      mainFile: projectRecord?.mainFile || null, documentRoots: [], declaredOnlyRoots: declaredLeanRoots(projectRecord),
    })
      sharedGitInFlight = true
      // Hydrate and reconcile retained room text before it can publish. Startup
      // recovery/settle would otherwise submit the old checkout first.
      await gitSync.sync(projectRecord ? [projectRecord] : [], { prepareOnly: true })
      const stood = await standRoomOnProjectBranch(project, join(paths.root, 'working'))
      if (!stood?.ok) throw new Error(`${project}: ${stood?.reason || stood?.status || 'could not stand on project branch'}`)
      sharedGitInFlight = false
      const lifecycle = await sourceLifecycleStore(project)
      const currentRevision = await (await lifecycle.gitRepository()).head(project)
      let bootstrapEmpty = false
      if (!disk.present && !currentRevision && !before.revision && !room.hasRecord) {
        bootstrapEmpty = true
        room.workingPresent = true
      }
      if (!room.baseVerified) {
        const settled = await workingGuard(room)
        const settledValue = await workingRevisionValue(room, settled.revision)
        if (sameValue(roomValue(room), settledValue)) {
          setWorkingBase(room, settled.revision, settledValue)
        } else if (!room.hasRecord) {
          throw new Error(`${project}:${filePath}: unrecorded local text has no verified settled base; room and disk values are retained`)
        }
      }
      if (currentRevision) {
        sharedGitInFlight = true
        await gitSync.headChanged(project, currentRevision)
        sharedGitInFlight = false
      }
      const openRooms = await reconcileOpenRooms(project, lifecycle, currentRevision, room)
      // Opening this file must not fail because a different file is held.
      // Each failed room has already retained its bytes and reported its own
      // error. The requested room still has to pass reconciliation below.
      if (!openRooms.ok) log.error?.(`[source-room] ${openRooms.error}`)
    // Reconcile a restored room against the revision that is current NOW.
    //
    // Without this a room is frozen at the moment it was first opened. Both
    // restore branches above replay a persisted Yjs snapshot and neither
    // compares it to `currentRevision` — which this function already computed,
    // two lines earlier, to hand to `headChanged`. So every revision accepted
    // after that first open is invisible to the editor, permanently.
    //
    // Measured 2026-08-25 on a live project: the server's copy of the file
    // carried four edits that a FRESHLY MOUNTED editor did not show. Not a stale
    // subscription — the initial load was already old, because the snapshot won
    // over the file. That is what "it doesn't display the code" is.
      const reconciled = bootstrapEmpty ? { ok: true } : await reconcileRoomToRevision(room, lifecycle, currentRevision, { retryTransport })
      if (!reconciled.ok) throw new Error(reconciled.error)
      if (!existing) ydoc.on('update', (update, origin) => {
        broadcast(room, { type: 'update', update: Buffer.from(update).toString('base64') })
        if (origin === SERVER_ORIGIN) return
        room.workingPresent = true
        // A new ordinary edit supersedes a guarded pending proposal; it does
        // not make the same choice for a genuine reconciliation conflict.
        if (room.guardedPending) room.blocked = false
        room.guardedPending = false
        room.guardError = null
        try { noteLocalChange(room) } catch (error) { holdRoomError(room, error) }
      })
      persistRoom(room, { writeWorking: !room.guardedPending })
      recoverSubmission(room)
      return room
    } catch (error) {
      // A failure in the shared checkout can affect every room. A file-local
      // base check cannot: opening an invalid include used to persist its error
      // onto every healthy editor and silently prevent their later saves.
      if (sharedGitInFlight) for (const open of rooms.values()) if (open.project === project) holdRoomError(open, error)
      if (retryTransport) holdRoomError(room, error)
      if (!existing) ydoc.destroy()
      throw error
    }
  }

  async function getRoom(project, filePath) {
    const key = roomKey(project, filePath)
    const needsRetry = room => room?.writeError && room.writeErrorKind === 'transport'
    if (rooms.has(key) && !needsRetry(rooms.get(key))) return rooms.get(key)
    return serializedPublication(project, async () => {
      if (!await readProject(project)) throw new Error(`Project "${project}" not found`)
      const existing = rooms.get(key)
      if (existing && !needsRetry(existing)) return existing
      const room = await createRoom(project, filePath, existing)
      rooms.set(key, room)
      return room
    })
  }

  /**
   * Bring one room up to `revision`, keeping anything unsaved in it.
   *
   * Through `mergeText`, never an overwrite: a room can hold text the person
   * typed and has not saved, and replacing the buffer would take it away. A
   * three-way merge against the revision the room was holding keeps both sides
   * and marks the room blocked if they genuinely conflict.
   *
   * One function for both callers on purpose. A room goes stale by two routes —
   * it was open when a revision landed, or it was closed and reopened later —
   * and they are the same reconciliation. Writing it twice is how the two drift.
   */
  async function reconcileRoomToRevision(room, lifecycle, revision, { retryTransport = false } = {}) {
    try {
      const repository = await lifecycle.gitRepository()
      const incoming = await revisionValue(repository, revision, room.filePath)
      // Only the exact save this room submitted can be the base of typing
      // that continued while it built. Another write can restore the same
      // bytes, including a whole-file request carried by this same daemon.
      const authored = room.publishedSubmissions.some(item => item.revision === revision)
      const unprovenFingerprint = isSourceFingerprint(room.workingRevision)
      const base = authored || unprovenFingerprint ? incoming : await workingRevisionValue(room, room.workingRevision)
      const guard = await workingGuard(room)
      // A guarded commit is a pending proposal until the accepted history
      // contains it. The checkout keeps standing on it after its proposal is
      // accepted -- that revision is the room's own, so there is nothing to
      // advance to -- and a later revision from elsewhere fast-forwards it only
      // when the checkout is clean. Read as pending after that, it held every
      // later revision away from an editor nobody had typed in.
      const guardPending = guard.present && !(revision && await isWorkingAncestor(room, guard.revision, revision))
      const headValue = await workingRevisionValue(room, guard.revision)
      const behind = await acceptedIsBehind(room, revision, guard.revision)
      // Socket updates can run through every await above. Read their live value
      // now; a Git write to disk is not permission to replace that value.
      const current = roomValue(room)
      const disk = workingValue(room.paths.working)
      if (room.writeError && !retryTransport) throw new Error(room.writeError)
      if (!sameValue(disk, current) &&
          (!room.baseVerified || !sameValue(disk, incoming) && !sameValue(disk, headValue) ||
           sameValue(disk, headValue) && !sameValue(disk, incoming) && room.workingRevision !== guard.revision)) {
        throw new Error(`${room.project}:${room.filePath}: working file and retained room text differ without a common materialized base; both values are retained`)
      }
      if (retryTransport) {
        // Git preparation succeeded and the same materialized-base guard as
        // an ordinary open has passed. Recompute any real conflict below;
        // the transport hold itself must not prevent the three-way merge.
        room.writeError = null
        room.writeErrorKind = null
        room.blocked = hasConflictMarkers(current.text)
      }
      if (unprovenFingerprint) {
        // Neither the original checkout nor its settled Git tree matched the
        // retained bytes. Offer differing text through ordinary held-edit
        // resolution against the accepted revision, without merging or sending.
        setWorkingBase(room, revision, incoming)
        if (!sameValue(current, incoming)) room.blocked = true
      }
      // A commit for another file can change this checkout's guarded HEAD.
      // It does not choose a side for an already-held, marker-free draft.
      // Explicit resolution materialization clears the hold before returning
      // here; identical accepted bytes also leave nothing to resolve.
      if (room.blocked && !room.guardedPending && !sameValue(current, incoming)) {
        room.heldRevision = revision || null
        persistRoom(room)
        return { ok: true, conflicted: true, held: true, pending: true, incoming }
      }
      // A later ordinary edit is judged against the incoming text below. A
      // guarded checkpoint only holds the untouched explicit request; it must
      // not turn a new competing edit into an automatic choice of our side.
      const laterOrdinary = Boolean(room.submission && !sameValue(current, headValue))
      if (guardPending && guard.revision !== revision && !sameValue(current, incoming) && !laterOrdinary) {
        room.heldRevision = revision || null
        room.guardedPending = true
        room.blocked = guard.pin !== (revision || null)
        room.guardError = room.blocked
          ? `guarded working revision ${guard.revision} pins ${guard.pin ?? 'absent head'}, but accepted head is ${revision || 'absent'}; current text is retained`
          : null
        if (sameValue(current, headValue)) setWorkingBase(room, guard.revision, headValue)
        if (room.timer) clearTimeout(room.timer)
        room.timer = null
        persistRoom(room, { writeWorking: false })
        return { ok: true, pending: true, held: room.blocked, error: room.guardError, incoming }
      }
      // A delayed accepted-head notice cannot roll back a later local commit.
      if (behind && !sameValue(current, incoming)) {
        room.heldRevision = revision || null
        room.guardedPending = false
        room.guardError = null
        room.blocked = hasConflictMarkers(current.text)
        persistRoom(room)
        return { ok: true, pending: true, held: room.blocked, incoming }
      }
      let merged
      let present = current.present
      if (sameValue(current, incoming)) merged = { ok: true, text: current.text, conflicted: false }
      else if (sameValue(current, base)) {
        merged = { ok: true, text: incoming.text, conflicted: false }
        present = incoming.present
      } else if (sameValue(incoming, base)) {
        // A block carried over from an earlier round is kept, because a room
        // whose text really is in conflict must not look resolved just because
        // this round's merge was a no-op. The exception is the room's own
        // published text arriving back: nothing about that is a conflict, so
        // the honest test is whether the text in the room carries markers.
        // Without the exception, one stale-base conflict held the room for the
        // rest of the session and across restarts, since the block persists.
        merged = {
          ok: true,
          text: current.text,
          conflicted: authored ? hasConflictMarkers(current.text) : Boolean(room.blocked && !room.guardedPending),
        }
      } else if (base.present && current.present && incoming.present) {
        merged = mergeText({ base: base.text, current: current.text, incoming: incoming.text, project: room.project, filePath: room.filePath })
      } else merged = { ok: true, text: current.text, conflicted: true }
      if (!merged.ok) throw new Error(merged.error)
    // Same rule as the accepted-update path above, and for the same reason: a
    // conflicted merge carries git's markers, and putting those in the document
    // publishes them. The room keeps what the person typed and reports that it
    // is holding.
      if (!merged.conflicted && merged.text !== current.text) {
        const changes = await textDiff(current.text, merged.text)
        // Typing continues while the diff runs. Its offsets describe exactly
        // `current`, so reconcile again against the live text if it changed;
        // never apply stale offsets or overwrite the newly typed characters.
        if (!sameValue(roomValue(room), current)) return reconcileRoomToRevision(room, lifecycle, revision)
        replaceYText(room.ytext, merged.text, changes)
      }
      room.workingPresent = present
      room.heldRevision = revision || null
      if (!merged.conflicted) setWorkingBase(room, revision, incoming)
      room.guardedPending = false
      room.guardError = null
      room.blocked = merged.conflicted
      persistRoom(room)
      return { ok: true, conflicted: merged.conflicted, pending: !sameValue(roomValue(room), incoming), workingPending: !sameValue(roomValue(room), headValue), incoming }
    } catch (error) {
      holdRoomError(room, error)
      return { ok: false, error: error?.message || String(error) }
    }
  }

  function persistRoom(room, { writeWorking = true } = {}) {
    if (room.closed) return
    const yjs = Buffer.from(Y.encodeStateAsUpdate(room.ydoc))
    const working = room.ytext.toString()
    const state = {
      version: 2,
      heldRevision: room.heldRevision,
      ...(room.baseVerified ? { workingRevision: room.workingRevision } : {}),
      sourceManifest: room.sourceManifest,
      blocked: room.blocked,
      submission: room.submission,
      publishedSubmissions: room.publishedSubmissions,
      yjs: yjs.toString('base64'),
      working,
      workingPresent: room.workingPresent,
      writeError: room.writeError,
      writeErrorKind: room.writeErrorKind,
      awaitedRevision: room.awaitedRevision || null,
      updatedAt: new Date().toISOString(),
    }
    // ORDER IS LOAD-BEARING: `working` is written LAST, after `snapshot` and
    // `yjs`. Those two are exactly what `createRoom` checks before it falls back
    // to hydrating from the lifecycle store — so writing `working` third makes it
    // impossible, through this function, for `working` to exist while both of its
    // guards are absent. That state is the destructive one: a room created there
    // hydrates empty and this line then writes the empty string over the file.
    //
    // And `working` is not a projection anyone can reorder freely. It is the git
    // working tree bound by `bindSource` above — `git init -b main` runs in it and
    // `git add -A -- .` sweeps it into the revision that is pushed to
    // `refs/tlda/source/<project>`. Emptying it here empties what gets accepted.
    //
    // So do not group the two `atomicJson` calls, and do not move the cheap write
    // first. Both read as tidying a list of flushes; both reopen the hole, and no
    // test would catch it, because the state only occurs in fixtures.
    //
    // What this ordering does NOT defend: git materialises files into the same
    // directory without any line here naming it, so a `working` that git created
    // is not covered by the argument above. That case is open and unmeasured.
    //
    // This snapshot is the canonical room record. The yjs/working/state files
    // remain readable projections for existing tools and older room records.
    atomicJson(room.paths.snapshot, state)
    atomicWrite(room.paths.yjs, yjs)
    if (writeWorking && !room.writeError) {
      try {
        const current = workingValue(room.paths.working)
        if (!sameValue(current, roomValue(room))) {
          if (room.workingPresent) {
            let mode = null
            try { mode = lstatSync(room.paths.working).mode & 0o777 } catch (error) { if (error.code !== 'ENOENT') throw error }
            atomicWrite(room.paths.working, working)
            if (mode !== null) chmodSync(room.paths.working, mode)
          } else rmSync(room.paths.working, { force: true })
        }
      } catch (error) {
        room.writeError = `${room.project}:${room.filePath}: working file was not saved: ${error?.message || error}`
        room.writeErrorKind = 'integrity'
        state.writeError = room.writeError
        state.writeErrorKind = room.writeErrorKind
        atomicJson(room.paths.snapshot, state)
        atomicJson(room.paths.state, state)
        throw new Error(room.writeError)
      }
    }
    atomicJson(room.paths.state, state)
  }


  /**
   * The room's own sync manager refused or failed the room's save. Say so in
   * every open room of the project, in the status line the editor already
   * renders ("Not published — your text is saved here. <reason>"), and leave
   * the room unblocked: the next edit tries again, which is what a refusal
   * from the server wants, unlike a write error, which `holdRoomError` holds.
   */
  function noteSyncRefused(project, reason) {
    const text = String(reason || 'the server refused the save')
    let told = 0
    for (const room of rooms.values()) {
      if (room.project !== project) continue
      broadcast(room, { type: 'status', status: 'error', file: room.filePath, sourceRevision: room.heldRevision, error: text })
      told += 1
    }
    log.warn?.(`[source-room] ${project}: save refused, ${told} open room(s) told: ${text}`)
    return told
  }

  function holdRoomError(room, error) {
    // Do not turn an already held integrity/conflict condition into a
    // recoverable transport hold merely because a later connection failed.
    room.writeErrorKind = room.blocked && room.writeErrorKind !== 'transport'
      ? 'integrity' : roomErrorKind(error)
    room.writeError = error?.message || String(error)
    room.blocked = true
    if (room.timer) clearTimeout(room.timer)
    room.timer = null
    broadcast(room, { type: 'status', status: 'error', file: room.filePath, sourceRevision: room.heldRevision, error: room.writeError })
    void noteRoomIsHolding(room, room.writeError)
    try { persistRoom(room, { writeWorking: false }) } catch (metadataError) {
      const reason = `${room.writeError}; room metadata was not saved: ${metadataError?.message || metadataError}`
      broadcast(room, { type: 'status', status: 'error', file: room.filePath, sourceRevision: room.heldRevision, error: reason })
      log.error?.(`[source-room] ${reason}`)
    }
  }

  function canMaterialize(project, { path: filePath, requested, previous, mode }) {
    if (requested) return true
    let room = rooms.get(roomKey(project, filePath))
    const temporary = !room
    if (temporary) room = restoredRoom(project, filePath)
    try {
      if (!room.hasRecord && temporary) return true
      if (room.writeError || mode === '120000') return false
      const baseline = { present: previous.present, text: previous.present ? previous.content.toString('utf8') : '' }
      if (previous.present && !Buffer.from(baseline.text).equals(previous.content)) return false
      return sameValue(roomValue(room), baseline)
    } finally {
      if (temporary) room.ydoc.destroy()
    }
  }

  function adoptMaterialized(project, { path: filePath, present, mode = null, revision, acceptedRevision = undefined, requested = false, resolveHeld = undefined }) {
    let room = rooms.get(roomKey(project, filePath))
    const temporary = !room
    if (temporary) room = restoredRoom(project, filePath)
    try {
      if (temporary && present && !room.hasRecord) return
      if (mode === '120000') throw new Error(`${project}:${filePath}: materialized symbolic link cannot become a regular live-room file`)
      const current = present ? workingValue(room.paths.working) : { present: false, text: '' }
      if (current.present !== present) throw new Error(`${project}:${filePath}: materialized presence changed before room adoption`)
      // TYPING IN AN OPEN EDITOR IS NOT OVERWRITTEN HERE. A requested write
      // through the accept carrier — an agent's push, another editor's 'theirs',
      // a CLI save — is materialized unconditionally by `submitRoomFiles`: it
      // writes the file and calls this, and `canMaterialize` is not consulted
      // for a requested path. The `replaceYText` below then replaces the shared
      // document, and for a CONNECTED editor that is destruction: its edits are
      // already in this shared text, so there is no second copy to merge them
      // back from. (A disconnected client is different, and is why the replace
      // exists: its edits live in its own Y.Doc and return on reconnect with
      // their positions intact — `source-room-offline-merge.test.mjs`.)
      //
      // Measured on 2026-10-22 on `stale-editor-concentration-0330`, twice: a
      // sentence typed into an open editor — confirmed present in the room's
      // working file, so the room had it — was gone from the buffer seconds
      // after a carrier write to the same file, and appeared in no commit and
      // no reflog of the room's repository.
      //
      // So with someone connected, the room's text is dropped only when the
      // bytes arriving ARE that text, or when the room has already published
      // what it holds — then the writing is in history and the newer accepted
      // content is the right thing to show. Otherwise the room keeps its text,
      // says it is holding, and its armed flush publishes or merges it against
      // the new head through `reconcileRoomToRevision`, which is the path the
      // editor's conflict controls already exist for.
      const held = roomValue(room)
      // THE PERSON'S OWN CHOICE OF THE ACCEPTED VERSION is the one requested
      // write that replaces held text: the editor's "take the accepted version"
      // says so with `resolveHeld: 'accepted'`, and the bytes are the accepted
      // ones (`acceptedRevision` is set only when they are). Every other write
      // -- an agent's push, a CLI save -- keeps the live text below.
      const resolving = requested && resolveHeld === 'accepted' && acceptedRevision !== undefined
      // Text still equal to the room's base was never edited here, so an open
      // editor nobody typed in takes the write like any other reader.
      const unsaved = !temporary && !resolving && room.clients.size > 0 && present
        && !sameValue(held, current) && !roomPublished(room, held) && !roomAtBase(room, held)
      if (unsaved) {
        room.workingPresent = held.present
        if (acceptedRevision !== undefined) room.heldRevision = acceptedRevision
        // A new write this room's text does not include. It is this daemon's
        // proposal, so a snapshot made now would be chained on it (localRef)
        // without containing it, and publish over it once it is accepted.
        // `submitFiles` records its revision; the flush waits for it.
        else if (requested) room.keptOverRequest = true
        // Put the room's own text back in its working file: the bytes just
        // written there are already in the accepted revision, so nothing is
        // lost by restoring what the person is looking at.
        persistRoom(room)
        void noteRoomIsHolding(room, `${filePath} was written elsewhere while the live editor held unsaved text; the editor's text is retained`)
        announcePending(room, `the live editor retains unpublished changes to ${filePath}`)
        return
      }
      const wasBlocked = room.blocked
      if (room.timer) clearTimeout(room.timer)
      room.timer = null
      room.submission = null
      room.queued = false
      room.blocked = false
      room.writeError = null
      room.writeErrorKind = null
      room.guardedPending = false
      room.guardError = null
      room.awaitedRevision = null
      // A save asked for while the room was holding is answered by this write:
      // left wanted, the next keystroke would publish it over the choice.
      room.flushWanted = false
      room.workingPresent = present
      setWorkingBase(room, revision, current)
      if (acceptedRevision !== undefined) room.heldRevision = acceptedRevision
      if (current.text !== room.ytext.toString()) replaceYText(room.ytext, current.text)
      persistRoom(room, { writeWorking: false })
      if (acceptedRevision === undefined) {
        if (wasBlocked) void noteRoomIsClear(room)
        broadcast(room, { type: 'status', status: 'queued', sourceRevision: room.heldRevision, building: true })
      }
    } catch (error) {
      holdRoomError(room, error)
      throw error
    } finally {
      if (temporary) room.ydoc.destroy()
    }
  }

  function broadcast(room, message, except = null) {
    for (const client of room.clients) {
      if (client === except) continue
      sendJson(client, message)
    }
  }

  function noteLocalChange(room) {
    if (room.writeError) {
      persistRoom(room, { writeWorking: false })
      broadcast(room, { type: 'status', status: 'error', sourceRevision: room.heldRevision, error: room.writeError })
      return
    }
    const markers = hasConflictMarkers(room.ytext.toString())
    // Conflicting drafts deliberately carry no markers. Further typing edits
    // the held draft; only the existing resolution carrier chooses a side.
    room.blocked = room.blocked || markers
    if (room.blocked) {
      persistRoom(room)
      // BLOCKED IS NOT SILENT. This returned here and told nobody, so a room
      // whose text contains conflict markers stopped publishing FOREVER: every
      // later edit re-derived `blocked` from the same markers and returned at
      // this line, while the editor happily showed the typed text.
      //
      // Measured on a disposable project 2026-08-27: three demo cycles, the
      // browser's edits admitted nowhere and "still absent 455s after the
      // window closed", with NO hold recorded — because this early return is
      // not the merge path and never reported anything. The markers in that
      // room were dated 2026-08-26 06:07, from before the merge repair shipped:
      // that repair stopped new contamination and left every already-poisoned
      // room unable to publish, in silence.
      //
      // Nothing here resolves anything. It enters the SAME hold-and-report path
      // a conflicting merge already uses, so the file is marked in the editor
      // and the person can clear it with the resolution control that exists.
      void noteRoomIsHolding(room, markers
        ? `${room.filePath} still contains conflict markers`
        : `${room.filePath} still requires a conflict resolution choice`)
      broadcast(room, { type: 'status', status: 'conflict', file: room.filePath, sourceRevision: room.heldRevision })
      return
    }
    room.queued = true
    if (!room.submission) room.submission = newSubmission(room)
    if (room.submission.state === 'submitting' || room.submission.state === 'retry_wait') {
      persistRoom(room)
      return
    }
    room.submission = newSubmission(room)
    persistRoom(room)
    // The room holds the edit; an editor decides when it goes for a build,
    // by sending `flush` (after a typing pause, on leaving the editor, or on
    // Cmd-S, as each person chooses). Publishing here on every change too made
    // that choice inert: every keystroke built 250 ms later whatever it was.
    if (room.flushWanted) armSubmission(room, pushDelayMs)
  }

  async function sourceManifestFor(room) {
    if (Array.isArray(room.sourceManifest) && room.sourceManifest.includes(room.filePath)) return room.sourceManifest
    const current = await readClientSourceManifest(room.project).catch(() => [])
    return [...new Set([...current, room.filePath])].sort()
  }

  function contentHash(content) {
    return createHash('sha256').update(content).digest('hex')
  }

  function rememberPublishedSubmission(room, revision, hash) {
    if (!revision || !hash) throw new Error('a published room submission needs its revision and content hash')
    if (room.publishedSubmissions.some(item => item.revision === revision)) return
    room.publishedSubmissions = [...room.publishedSubmissions, { revision, contentHash: hash }].slice(-PUBLISHED_REVISION_MEMORY)
  }

  /**
   * The base a room's text is judged against: the revision it stands on, and
   * a hash of that revision's text. The hash is kept beside the revision, set
   * only here and never persisted, because `adoptMaterialized` runs inside a
   * synchronous materialization callback and cannot read the revision.
   */
  function setWorkingBase(room, revision, value) {
    room.workingRevision = revision || null
    room.baseVerified = true
    room.baseHash = value.present ? contentHash(value.text) : null
  }

  /** The room holds exactly its base text: nothing was edited in it. */
  function roomAtBase(room, value) {
    return value.present && room.baseHash === contentHash(value.text)
  }

  /** Whether the held bytes were submitted; this does not identify an incoming revision. */
  function roomPublished(room, value) {
    if (!value.present) return false
    const hash = contentHash(value.text)
    return room.publishedSubmissions.some(item => item.contentHash === hash)
  }

  function newSubmission(room) {
    const content = room.ytext.toString()
    return {
      requestId: randomUUID(),
      expectedRevision: room.heldRevision,
      workingPresent: room.workingPresent,
      contentHash: contentHash(content),
      content,
      sourceManifest: room.sourceManifest,
      state: 'dirty',
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
    }
  }

  function retryDelayMs(attempts) {
    return Math.min(MAX_RETRY_DELAY_MS, pushDelayMs * (2 ** Math.max(0, attempts - 1)))
  }

  function armSubmission(room, delayMs) {
    if (room.timer) clearTimeout(room.timer)
    room.timer = setTimeout(() => {
      room.timer = null
      void flushRoom(room)
    }, Math.max(0, delayMs))
  }

  function recoverSubmission(room) {
    const submission = room.submission
    if (!submission || room.blocked || room.writeError || room.guardedPending || submission.state === 'blocked') return
    // A dirty edit nobody asked to send stays held, as it was before the restart.
    if (submission.state === 'dirty') return
    if (submission.state === 'submitting') submission.state = 'retry_wait'
    const due = submission.nextAttemptAt ? Date.parse(submission.nextAttemptAt) : Date.now()
    persistRoom(room)
    armSubmission(room, Math.max(0, due - Date.now()))
  }

  /** Record that the room is holding an edit which has not reached authority. */
  async function noteRoomIsHolding(room, reason) {
    if (!recordHeldEdit) return
    try {
      await recordHeldEdit(room.project, {
        owner: { sourceDaemonKey: sourceRoomDaemonKey(room.project), participant: 'the live editor' },
        file: room.filePath,
        files: [room.filePath],
        reason,
      })
    } catch (error) {
      // Recording is an instrument. It must never be the thing that breaks a
      // push path, and least of all one that is already failing.
      const reason = `${room.project}:${room.filePath}: held-edit report could not be saved: ${error?.message || error}`
      broadcast(room, { type: 'error', message: reason })
      log.error?.(`[source-room] ${reason}`)
    }
  }

  async function noteRoomIsClear(room) {
    if (!clearHeldEdit) return true
    try {
      await clearHeldEdit(room.project, { sourceDaemonKey: sourceRoomDaemonKey(room.project) }, room.filePath)
      return true
    } catch (error) {
      const reason = `${room.project}:${room.filePath}: accepted source ${room.heldRevision || 'absent'} is current, but its earlier held-edit report could not be cleared: ${error?.message || error}`
      broadcast(room, { type: 'error', message: reason })
      log.error?.(`[source-room] ${reason}`)
      return false
    }
  }

  async function flushRoom(room) {
    const requested = { submission: room.submission, ...roomValue(room) }
    const askedAt = Date.now()
    return serializedPublication(room.project, async () => {
      room.publicationLockWaitMs = Date.now() - askedAt
      if (room.closed) return
      // A flush an editor asked for sends whatever the text is now; only a
      // timer's flush is superseded by later typing.
      if (!room.flushWanted && (room.submission !== requested.submission || !sameValue(roomValue(room), requested))) return
      try { return await flushCurrentRoom(room) } catch (error) {
        holdRoomError(room, error)
        return { ok: false, error: error?.message || String(error) }
      }
    })
  }

  /**
   * Whether a write this room kept its text over is still on its way in.
   *
   * Null when the room may publish: the accepted head includes the write, so
   * reconciling against the head merges it or holds a real conflict; or the
   * write ended without being published (its build failed, was superseded or
   * cancelled), so there is nothing to wait for and the head is the base.
   * Otherwise the reason the room is holding, naming the revision.
   */
  async function awaitedWriteOutstanding(room, lifecycle, accepted) {
    const awaited = room.awaitedRevision
    if (!awaited) return null
    const repository = await lifecycle.gitRepository()
    const included = accepted && (accepted === awaited || await repository.isAncestor(awaited, accepted))
    const row = lifecycle.listRevisionLifecycles?.(room.project)?.find(item => item.sourceRevision === awaited)
    const build = row ? buildAsQueued(row) : null
    const ended = ['build_failed', 'superseded', 'cancelled', 'unresolved'].includes(build?.state)
    if (included || ended) {
      room.awaitedRevision = null
      persistRoom(room, { writeWorking: false })
      return null
    }
    return `${room.filePath} was written as ${awaited.slice(0, 12)} while this editor held unpublished text; ` +
      `holding this editor's text until that write is accepted (head ${accepted ? accepted.slice(0, 12) : 'absent'}, ` +
      `its build ${build?.state || 'not yet admitted'})`
  }

  async function flushCurrentRoom(room) {
    // A held room publishes nothing. An editor that asked is still answered:
    // it showed "Syncing..." when it sent the flush and nothing else replaces
    // that, so a silent return left a held editor saying it was syncing.
    if (room.writeError || room.blocked) {
      if (room.flushWanted) announcePending(room, `the live editor retains unpublished changes to ${room.filePath}`)
      return
    }
    if (room.submission?.state === 'submitting') return
    // This run answers the request; one arriving while a submission is in
    // flight stays wanted, and is answered when that submission returns.
    const wanted = room.flushWanted
    room.flushWanted = false
    // Stage timings for the browser-save path, so one real edit can be
    // located by stage (flush received -> reconcile -> queue) from the log
    // alone instead of by inference across three machines' clocks.
    const stage0 = Date.now()
    const lifecycle = await sourceLifecycleStore(room.project)
    const accepted = await (await lifecycle.gitRepository()).head(room.project)
    const stageHead = Date.now()
    // Publishing now would chain this text on that write without containing
    // it. The flush stays wanted; the head change that includes the write
    // answers it (reconcileOpenRooms -> resumeOrdinarySubmission).
    const outstanding = await awaitedWriteOutstanding(room, lifecycle, accepted)
    if (outstanding) {
      room.flushWanted = room.flushWanted || wanted
      broadcast(room, { type: 'status', status: 'waiting', file: room.filePath, sourceRevision: room.heldRevision, error: outstanding })
      return
    }
    const reconciled = await reconcileRoomToRevision(room, lifecycle, accepted)
    const stageReconcile = Date.now()
    if (!reconciled.ok || room.guardedPending || room.blocked || room.writeError) {
      if (wanted) announcePending(room, reconciled.error || `the live editor retains unpublished changes to ${room.filePath}`)
      return
    }
    // Undo can restore the accepted text while HEAD still holds a failed edit.
    // Settle that revert through Git so it builds and replaces the failed state.
    if (!reconciled.pending && !reconciled.workingPending) {
      await clearAlignedRoom(room, reconciled.incoming, accepted)
      return
    }
    if (room.submission?.state === 'queued' && room.submission.submittedRevision
        && room.submission.expectedRevision === (accepted || null)
        && sameValue(roomValue(room), { present: room.submission.workingPresent, text: room.submission.content })) return
    room.queued = false
    if (!room.submission || !sameValue(roomValue(room), {
      present: room.submission.workingPresent, text: room.submission.content,
    })) room.submission = newSubmission(room)
    const submission = room.submission
    submission.expectedRevision = accepted || null
    if (submission.state === 'retry_wait' && submission.nextAttemptAt && Date.parse(submission.nextAttemptAt) > Date.now()) {
      armSubmission(room, Date.parse(submission.nextAttemptAt) - Date.now())
      return
    }
    submission.state = 'submitting'
    submission.attempts += 1
    submission.nextAttemptAt = null
    persistRoom(room)
    try {
      const stageManifestStart = Date.now()
      const sourceManifest = Array.isArray(submission.sourceManifest)
        ? submission.sourceManifest
        : await sourceManifestFor(room)
      const stageManifest = Date.now() - stageManifestStart
      submission.sourceManifest = sourceManifest
      room.sourceManifest = sourceManifest
      persistRoom(room)
      const gitSync = gitSyncManagerForProject(room.project)
      const submitStart = Date.now()
      const submitted = await gitSync.submitRoomFiles(room.project, {
        files: submission.workingPresent ? [{ path: room.filePath, content: Buffer.from(submission.content) }] : [],
        deletedFiles: submission.workingPresent ? [] : [room.filePath],
        expectedRevision: accepted || null,
        hasExpectedRevision: true,
        materialize: false,
      })
      const submitMs = Date.now() - submitStart
      if (!submitted?.ok) throw new Error(submitted?.reason || `${room.project}: save was refused (${submitted?.status || 'unknown'})`)
      submission.state = 'queued'
      submission.submittedRevision = submitted.revision
      rememberPublishedSubmission(room, submitted.revision, submission.contentHash)
      // Socket edits can continue while Git is constructing the snapshot.
      // Keep them dirty and arm their own ordinary save, rather than treating
      // the older submitted bytes as the current buffer.
      if (!sameValue(roomValue(room), { present: submission.workingPresent, text: submission.content })) {
        room.submission = newSubmission(room)
        room.queued = true
        if (room.flushWanted) armSubmission(room, pushDelayMs)
      } else room.flushWanted = false
      persistRoom(room)
      log.info?.(`[source-room] ${room.project}:${room.filePath} flush stages: publication lock wait ${room.publicationLockWaitMs ?? 'unmeasured'}ms, head ${stageHead - stage0}ms, reconcile ${stageReconcile - stageHead}ms, queue ${Date.now() - stageReconcile}ms (manifest ${stageManifest}ms, submit ${submitMs}ms) (total ${Date.now() - stage0}ms to queued)`)
      broadcast(room, { type: 'status', status: 'queued', sourceRevision: room.heldRevision, building: true })
    } catch (error) {
      await scheduleRetry(room, error?.message || String(error))
      broadcast(room, {
        type: 'status',
        status: 'error',
        sourceRevision: room.heldRevision,
        error: error?.message || String(error),
      })
      log.error?.(`[source-room] ${room.project}:${room.filePath} push failed: ${error?.message || error}`)
    }
  }

  async function scheduleRetry(room, error) {
    const submission = room.submission
    if (!submission || room.blocked || room.writeError || room.guardedPending) return
    const delay = retryDelayMs(submission.attempts)
    submission.state = 'retry_wait'
    submission.lastError = error
    submission.nextAttemptAt = new Date(Date.now() + delay).toISOString()
    room.queued = true
    persistRoom(room)
    armSubmission(room, delay)
    await noteRoomIsHolding(room, error)
  }

  function conflictTextFor(result, filePath) {
    const classifications = result?.evidence?.classifications
    if (!Array.isArray(classifications)) return null
    const match = classifications.find(item => item?.path === filePath && item?.status === 'conflict' && item?.merged)
    return match ? bufferFromBase64(match.merged).toString('utf8') : null
  }

  function isTerminalBlockedResult(result) {
    return [
      'stale-base',
      'recovery-required',
      'invalid-request-id-reuse',
      'overleaf-conflict',
    ].includes(result?.lifecycleStatus)
  }

  async function applyAcceptedSourceMutation(message) {
    if (message?.sourceDaemonKey?.startsWith(SOURCE_ROOM_DAEMON_PREFIX)) return { ok: true, skipped: 'source-room-origin' }
    return serializedPublication(message.project, async () => {
    const changed = [...(message?.files || []).map(file => file?.path), ...(message?.deletedFiles || [])].filter(Boolean)
    const targetRooms = [...rooms.values()].filter(room => room.project === message.project && changed.includes(room.filePath))
    const applied = []
    const conflicted = []
    for (const room of targetRooms) {
      try {
      const lifecycle = await sourceLifecycleStore(room.project)
      const revision = await (await lifecycle.gitRepository()).head(room.project)
      const merged = await reconcileRoomToRevision(room, lifecycle, revision)
      if (!merged.ok) throw new Error(merged.error)
      const incoming = merged.incoming
      room.sourceManifest = Array.isArray(message.sourceManifest) ? message.sourceManifest : room.sourceManifest
      // A CONFLICTED MERGE IS NOT A DOCUMENT. `mergeText` returns
      // `conflicted: true` together with git's marker-laden stdout, and writing
      // that into `room.ytext` puts `<<<<<<<`, `=======` and
      // `>>>>>>> accepted server source for <project>:<file>` into the shared
      // Yjs document -- which is what every viewer reads and what the room
      // flushes as the published source. Measured on a real project on
      // 2026-08-26: 239 bytes of conflicted text published against 72 on disk.
      //
      // `room.blocked` was already assigned above and gates nothing, because
      // the replace had already happened by the time anyone could read it.
      //
      // So the room KEEPS ITS OWN TEXT and says it is holding, through the
      // hook that exists for exactly this. Neither side is chosen and neither
      // is lost: the room's text stays in the room, the accepted revision stays
      // accepted, and `noteRoomIsHolding` is what makes the divergence visible
      // rather than silent.
      persistRoom(room, { writeWorking: false })
      if (merged.conflicted || merged.held) {
        await noteRoomIsHolding(room, `the live editor and the accepted source both changed ${room.filePath}`)
        // MARK THE FILE IN THE EDITOR. Skip, 2026-08-26 10:58:16 EDT, asked for
        // exactly this when two people change the same lines.
        //
        // It needs saying because the room used to mark the file by ACCIDENT:
        // the conflicted merge text was written into the document, the client
        // saw `<<<<<<<` and set `heldConflictFile` itself. Keeping the markers
        // out of the document -- which is the point -- removed the only signal
        // the person had, so the room now says it rather than leaking it.
        announcePending(room, merged.error || `the live editor retains unpublished changes to ${room.filePath}`)
        conflicted.push(room.filePath)
      } else applied.push(room.filePath)
      if (merged.pending && !merged.conflicted) resumeOrdinarySubmission(room)
      } catch (error) {
        holdRoomError(room, error)
        throw error
      }
    }
    return { ok: true, applied, conflicted }
    })
  }

  async function handleSocket(project, filePath, ws, { editedBy = null } = {}) {
    const projectRecord = await readProject(project)
    if (!projectRecord) {
      sendJson(ws, { type: 'error', message: 'Project not found' })
      ws.close()
      return
    }
    const room = await getRoom(project, filePath)
    if (room.closed) { ws.close(); return }
    room.clients.add(ws)
    sendJson(ws, {
      type: 'sync',
      update: Buffer.from(Y.encodeStateAsUpdate(room.ydoc)).toString('base64'),
      sourceRevision: room.heldRevision,
      blocked: room.blocked,
    })
    if (room.blocked || room.guardedPending || room.submission) announcePending(room, `${filePath} has unpublished room changes`)
    ws.on('message', data => {
      if (room.closed) return
      let message
      try { message = JSON.parse(String(data)) } catch { return }
      if (message?.type === 'update' && typeof message.update === 'string') {
        // A reconnecting viewer sends its catch-up state too; only an update
        // that changes the text names an editor.
        const before = Y.encodeStateVector(room.ydoc)
        Y.applyUpdate(room.ydoc, new Uint8Array(Buffer.from(message.update, 'base64')), CLIENT_ORIGIN)
        if (!Buffer.from(before).equals(Buffer.from(Y.encodeStateVector(room.ydoc)))) noteEditor(project, filePath, message.editedBy || editedBy)
      } else if (message?.type === 'flush') {
        if (message.editedBy) noteEditor(project, filePath, message.editedBy)
        log.info?.(`[source-room] ${room.project}:${room.filePath} flush received ${new Date().toISOString()}`)
        room.flushWanted = true
        void flushRoom(room)
      }
    })
    ws.on('close', () => {
      room.clients.delete(ws)
    })
  }

  async function headChanged(project, revision) {
    return serializedPublication(project, async () => {
      let lifecycle, currentRevision, result
      try {
        lifecycle = await sourceLifecycleStore(project)
        currentRevision = await (await lifecycle.gitRepository()).head(project)
        result = currentRevision
          ? await gitSyncManagerForProject(project).headChanged(project, currentRevision)
          : { ok: true }
      } catch (error) {
        for (const room of rooms.values()) if (room.project === project) holdRoomError(room, error)
        throw error
      }
      const reconciled = await reconcileOpenRooms(project, lifecycle, currentRevision)
      // Reconciliation holds and reports each failing file itself. Preserve
      // that failure for the caller without applying it to unrelated rooms.
      if (!reconciled.ok) throw new Error(reconciled.error)
      return result
    })
  }

  function resumeOrdinarySubmission(room) {
    if (!room.submission || room.blocked || room.writeError || room.guardedPending) return
    // Only what someone asked to send goes on being sent. Text typed and not
    // yet sent stays held through an accepted change, as it does through a
    // restart: re-arming it here published an edit the person had chosen to
    // keep until they said so.
    const asked = room.flushWanted || ['submitting', 'retry_wait', 'queued'].includes(room.submission.state)
    const value = roomValue(room)
    if (room.submission.content !== value.text || (room.submission.workingPresent ?? true) !== value.present) {
      room.submission = newSubmission(room)
    }
    if (!asked) {
      persistRoom(room)
      return
    }
    if (room.submission.state === 'submitting') room.submission.state = 'retry_wait'
    room.queued = true
    persistRoom(room)
    const due = room.submission.nextAttemptAt ? Date.parse(room.submission.nextAttemptAt) : Date.now() + pushDelayMs
    armSubmission(room, Math.max(0, due - Date.now()))
  }

  async function reconcileOpenRooms(project, lifecycle, revision, openingRoom = null) {
    let failure = null
    for (const room of rooms.values()) {
      if (room.project !== project || room === openingRoom) continue
      // Bring the TEXT up to the revision before claiming the room holds it.
      //
      // This stamped `heldRevision` and broadcast `status: 'synced'` while never
      // touching ytext, so the room recorded that it held a revision whose
      // content it did not have — and persisted that claim. The person saw old
      // text under a status that said synced, and reopening did not help,
      // because a reopened room compares heldRevision against the current
      // revision and they already matched. The lie was load-bearing: it is what
      // made the staleness undetectable from inside.
      //
      // replaceYText fires the ydoc update handler, which persists and
      // broadcasts the new text to every connected client, so the open editor
      // updates from this one call.
      const reconciled = await reconcileRoomToRevision(room, lifecycle, revision)
      if (!reconciled.ok) {
        failure ||= reconciled.error
        continue
      }
      try {
        if (reconciled.pending || reconciled.conflicted) {
          const reason = reconciled.error || `the live editor retains unpublished changes to ${room.filePath} against accepted head ${revision || 'absent'}`
          announcePending(room, reason)
          await noteRoomIsHolding(room, reason)
          resumeOrdinarySubmission(room)
        } else await clearAlignedRoom(room, reconciled.incoming, revision)
      } catch (error) {
        holdRoomError(room, error)
        failure ||= error?.message || String(error)
      }
    }
    return failure ? { ok: false, error: failure } : { ok: true }
  }

  async function clearAlignedRoom(room, incoming, revision) {
    if (!sameValue(roomValue(room), incoming) || !sameValue(workingValue(room.paths.working), incoming) || room.blocked || room.writeError || room.guardedPending) return false
    room.submission = null
    room.queued = false
    if (room.timer) clearTimeout(room.timer)
    room.timer = null
    room.heldRevision = revision || null
    persistRoom(room, { writeWorking: false })
    if (!await noteRoomIsClear(room)) return false
    // Typing is synchronous even while the held-edit store awaits.
    if (!sameValue(roomValue(room), incoming) || !sameValue(workingValue(room.paths.working), incoming) || room.submission || room.blocked || room.writeError || room.guardedPending) {
      const reason = `${room.filePath} changed while accepted-head reporting awaited; current edit is retained`
      announcePending(room, reason)
      await noteRoomIsHolding(room, reason)
      return false
    }
    broadcast(room, { type: 'status', status: 'synced', sourceRevision: revision, building: false })
    return true
  }

  function announcePending(room, reason) {
    // 'queued' tells the editor a build is queued ("Synced; build queued"), so
    // it is said only with that proof: a submission the server queued. A
    // guarded write still awaiting acceptance, or a submission not yet queued,
    // is 'waiting', the status the room already uses for an outstanding write.
    const status = room.writeError || room.guardError ? 'error'
      : room.blocked ? 'conflict'
        : room.submission?.state === 'queued' ? 'queued' : 'waiting'
    broadcast(room, {
      type: 'status', status,
      file: room.filePath, sourceRevision: room.heldRevision,
      error: room.writeError || room.guardError || reason, building: status === 'queued',
    })
  }

  function staleBaseBody({ expectedRevision, sourceRevision }) {
    const pinned = expectedRevision === null ? 'absent head' : expectedRevision
    const observed = sourceRevision === null ? 'absent' : sourceRevision
    return {
      ok: false,
      status: 'stale-base',
      expectedRevision,
      sourceRevision,
      error: `stale base: caller pinned ${pinned}, accepted head is ${observed}`,
    }
  }

  async function submitFiles(project, payload = {}) {
    const projectRecord = await readProject(project)
    if (!projectRecord) return { status: 404, body: { ok: false, error: 'Project not found' } }
    // Validate the complete request before any file write. Invalid paths throw
    // (the route maps them to 400); a malformed pin returns 400 directly.
    // Omitted means the existing unguarded caller contract; explicit null
    // means the accepted head must be absent; a SHA means it must equal it.
    if (payload.files !== undefined && !Array.isArray(payload.files)) {
      throw new Error('source-room files must be an array')
    }
    if (payload.deletedFiles !== undefined && !Array.isArray(payload.deletedFiles)) {
      throw new Error('source-room deletedFiles must be an array')
    }
    const files = payload.files || []
    const deletedFiles = payload.deletedFiles || []
    for (const file of files) {
      if (typeof file?.path !== 'string' || !file.path || isAbsolute(file.path) || file.path.split(/[\\/]/).includes('..')) {
        throw new Error(`invalid source-room path: ${file?.path || '<missing>'}`)
      }
      if (file.encoding !== undefined && file.encoding !== 'base64' && file.encoding !== 'utf8') {
        throw new Error(`invalid source-room encoding for ${file.path}: ${file.encoding}`)
      }
    }
    for (const filePath of deletedFiles) {
      if (typeof filePath !== 'string' || !filePath || isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) {
        throw new Error(`invalid source-room path: ${filePath || '<missing>'}`)
      }
    }
    const filePaths = new Set(files.map(file => file.path))
    for (const filePath of [...filePaths, ...deletedFiles]) noteEditor(project, filePath, payload.editedBy)
    for (const filePath of deletedFiles) {
      if (filePaths.has(filePath)) throw new Error(`source-room path is both written and deleted: ${filePath}`)
    }
    // Whole-file API: a directory at a requested path is rejected like the
    // old atomicWrite/rmSync failures were, before anything is touched. Best
    // effort against live-room races; the sync resolves the rest loudly.
    const root = join(projectDir(project), '.source-room', 'working')
    for (const filePath of [...filePaths, ...deletedFiles]) {
      let stat = null
      try { stat = lstatSync(join(root, filePath)) } catch { stat = null }
      if (stat?.isDirectory()) throw new Error(`source-room path is a directory: ${filePath}`)
    }
    const hasExpectedRevision = payload.expectedRevision !== undefined
    // The editor's "take the accepted version": the only request that may
    // replace a live room's held text (adoptMaterialized). Absent for every
    // other caller.
    if (payload.resolveHeld !== undefined && (payload.resolveHeld !== 'accepted' || typeof payload.expectedRevision !== 'string')) {
      return { status: 400, body: { ok: false, error: `resolveHeld must be 'accepted' and requires an expectedRevision; got ${JSON.stringify(payload.resolveHeld)} with expectedRevision ${JSON.stringify(payload.expectedRevision ?? null)}` } }
    }
    const resolveHeld = payload.resolveHeld
    let normalizedPin = undefined
    if (hasExpectedRevision) {
      if (payload.expectedRevision === null) normalizedPin = null
      else if (typeof payload.expectedRevision === 'string' && /^[0-9a-f]{40}$/i.test(payload.expectedRevision)) {
        normalizedPin = payload.expectedRevision.toLowerCase()
      } else {
        return { status: 400, body: { ok: false, error: 'expectedRevision must be a 40-character Git SHA, explicit null, or omitted' } }
      }
    }
    return serializedPublication(project, async () => {
      // Check the caller pin first, under the publication serialization and
      // before room initialization or mutation. A rejection changes no room
      // file, branch, proposal or accepted source.
      if (!await readProject(project)) return { status: 404, body: { ok: false, error: 'Project not found' } }
      if (hasExpectedRevision) {
        const lifecycle = await sourceLifecycleStore(project)
        const head = await (await lifecycle.gitRepository()).head(project)
        const observed = head || null
        const mismatched = normalizedPin === null ? observed !== null : observed !== normalizedPin
        if (mismatched) {
          return { status: 409, body: staleBaseBody({ expectedRevision: normalizedPin, sourceRevision: observed }) }
        }
      }
      if (checkAgentEdits) {
        const repository = await (await sourceLifecycleStore(project)).gitRepository()
        const revision = await repository.head(project)
        try {
          await checkAgentEdits({
            editedBy: payload.editedBy,
            approvalId: payload.approval_id,
            files: [
              ...files.map(file => ({ path: file.path, content: Buffer.from(file.content || '', file.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') })),
              ...deletedFiles.map(path => ({ path, content: '' })),
            ],
            readBefore: async filePath => (await revisionValue(repository, revision, filePath)).text,
          })
        } catch (error) {
          return { status: error.status || 400, body: { ok: false, error: error.message } }
        }
      }
      const gitSync = gitSyncManagerForProject(project)
      // Same tree, same rule as createRoom: a normal checkout on the project
      // branch. This path writes whole files rather than editing one through a
      // room, and it published the same partial tree with the same deletions.
      gitSync.bindSource(project, root, {
        mainFile: projectRecord.mainFile || null,
        documentRoots: [], // explicit empty clears any selection a previous caller persisted
        declaredOnlyRoots: declaredLeanRoots(projectRecord),
      })
      // Prepare-only startup for this explicit operation: the runtime exists
      // but neither recover() nor the startup settle runs, so a cold room
      // cannot publish its stale tree ahead of the requested edit. Ordinary
      // daemon startup (no options) keeps both.
      await gitSync.sync([projectRecord], { prepareOnly: true })
      const stood = await standRoomOnProjectBranch(project, root)
      if (!stood?.ok) return { status: 409, body: { ok: false, error: `${project} is not syncing: ${stood.reason || stood.status}` } }
      // One path: the atomic baseline/candidate/submit transaction. A manager
      // without it is a missing dependency, not a fallback.
      if (typeof gitSync.submitRoomFiles !== 'function') {
        throw new Error(`${project}: source-room sync manager cannot submit room files`)
      }
      const decoded = files.map(file => ({
        path: file.path,
        content: Buffer.from(file.content || '', file.encoding === 'base64' ? 'base64' : 'utf8'),
      }))
      const submitted = await gitSync.submitRoomFiles(project, {
        files: decoded,
        deletedFiles,
        expectedRevision: normalizedPin,
        hasExpectedRevision,
        canMaterialize: change => canMaterialize(project, change),
        onMaterialized: change => adoptMaterialized(project, { ...change, resolveHeld }),
      })
      // A room that kept its own text over this write waits for the write's
      // revision before it publishes (flushCurrentRoom).
      for (const filePath of [...filePaths, ...deletedFiles]) {
        const room = rooms.get(roomKey(project, filePath))
        if (!room?.keptOverRequest) continue
        room.keptOverRequest = false
        if (submitted?.ok && submitted.revision) {
          room.awaitedRevision = submitted.revision
          persistRoom(room, { writeWorking: false })
        }
      }
      if (!submitted?.ok) {
        const body = submitted?.status === 'WrongHead' && hasExpectedRevision
          ? staleBaseBody({ expectedRevision: normalizedPin, sourceRevision: submitted.head || null })
          : {
            ok: false,
            error: `${project}: source-room submission was not accepted (${submitted?.status || 'unknown'})${submitted?.reason ? `: ${submitted.reason}` : ''}`,
          }
        log.warn?.(`[source-room] ${project}:${[...filePaths, ...deletedFiles].join(', ') || '<no files>'}: ${body.error}`)
        return { status: 409, body }
      }
      for (const filePath of [...filePaths, ...deletedFiles]) {
        const room = rooms.get(roomKey(project, filePath))
        if (!room) continue
        const file = decoded.find(item => item.path === filePath)
        const incoming = file ? { present: true, text: file.content.toString('utf8') } : { present: false, text: '' }
        if (submitted.status === 'unchanged' || (hasExpectedRevision && room.heldRevision === normalizedPin && sameValue(roomValue(room), incoming))) {
          if (!await clearAlignedRoom(room, incoming, normalizedPin)) {
            const reason = room.writeError || room.guardError
              || (room.blocked ? 'the live room remains held'
                : room.guardedPending || room.submission ? 'the live room still has a pending submission'
                  : !sameValue(roomValue(room), incoming) || !sameValue(workingValue(room.paths.working), incoming)
                    ? 'the room and working file do not both match the requested accepted source'
                    : 'the earlier held-edit report could not be cleared')
            const error = `${project}:${filePath}: accepted-source adoption is not confirmed: ${reason}`
            log.warn?.(`[source-room] ${error}`)
            return { status: 409, body: { ok: false, error } }
          }
        }
      }
      return {
        status: 202,
        body: {
          ok: true,
          status: submitted.revision ? 'submitted' : (submitted.status || 'unchanged'),
          revision: submitted.revision || null,
        },
      }
    })
  }

  return {
    getRoom,
    handleSocket,
    applyAcceptedSourceMutation,
    headChanged,
    submitFiles,
    flushRoom,
    noteSyncRefused,
    editorFor,
    // Called inside the project's publication serialization, after any active
    // source flush and before its directory is removed.
    async closeProject(project) {
      for (const [key, room] of rooms) {
        if (room.project !== project) continue
        room.closed = true
        clearTimeout(room.timer)
        room.timer = null
        for (const client of room.clients) client.close()
        room.clients.clear()
        room.ydoc.destroy()
        rooms.delete(key)
      }
      for (const key of editors.keys()) if (key.startsWith(`${project}\0`)) editors.delete(key)
      await closeGitSyncManager?.(project)
    },
    closeAll() {
      for (const room of rooms.values()) {
        if (room.timer) clearTimeout(room.timer)
        room.timer = null
        for (const client of room.clients) {
          try { client.close() } catch {
            // Best-effort cleanup: closeAll is already tearing the room down.
          }
        }
        room.clients.clear()
        room.ydoc.destroy()
      }
      rooms.clear()
    },
  }
}
