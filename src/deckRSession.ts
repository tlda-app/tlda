type RCapture = { output: Array<{ type: string; data: unknown }>; images?: unknown[] }
type RShelter = {
  captureR(
    code: string,
    options: { withAutoprint: boolean; captureGraphics: boolean | { width: number; height: number } },
  ): Promise<RCapture>
  purge(): Promise<void>
}
export type RSession = {
  Shelter: new () => Promise<RShelter>
  close(): void
  evalRVoid?: (code: string, opts?: unknown) => Promise<void>
  FS?: {
    mkdir(path: string): Promise<void>
    mount(type: string, opts: unknown, mountpoint: string): Promise<void>
    analyzePath?: (path: string) => Promise<{ exists: boolean }>
    writeFile(path: string, data: Uint8Array): Promise<void>
  }
}
type RPrelude = {
  ensureWebR(): Promise<RSession>
  process: { startConsole?: () => Promise<RSession> }
}
type LiveRuntimeGlobal = {
  WebR?: { WebR: new (opts?: Record<string, unknown>) => RSession & { init(): Promise<void> } }
}
type DeckWindow = Window & {
  _ojs?: { ojsConnector?: { mainModule?: { value(name: string): Promise<RPrelude> } } }
  _exercise_ojs_runtime?: LiveRuntimeGlobal
  __tldaDeckStandaloneSession?: Promise<RSession>
}

export type DeckConsoleOutput = {
  text: string
  images: string[]
}

export type SharedPackageImage = {
  dataFile: string
  metadataFile: string
}

export type DeckRContextPayload = {
  chunks?: string[]
  files?: Array<{ path: string; base64: string }>
  sharedImage?: SharedPackageImage | null
}

const loadedSessions = new WeakSet<object>()
const loadingSessions = new WeakMap<object, Promise<void>>()
const mountedPackageSessions = new WeakSet<object>()

/** Convert a captured WebR `ImageBitmap` (or test image stub) to a PNG data URL before `shelter.purge()`. */
export function imageBitmapToDataUrl(img: unknown): string | null {
  if (typeof img === 'string' && img.startsWith('data:image/')) return img
  if (!img || typeof img !== 'object') return null
  if (typeof (img as { toDataURL?: unknown }).toDataURL === 'function') {
    return (img as { toDataURL: (type?: string) => string }).toDataURL('image/png')
  }
  const bmp = img as { width?: number; height?: number }
  const w = typeof bmp.width === 'number' && bmp.width > 0 ? bmp.width : 504
  const h = typeof bmp.height === 'number' && bmp.height > 0 ? bmp.height : 360
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.drawImage(img as CanvasImageSource, 0, 0)
      return canvas.toDataURL('image/png')
    }
  }
  return null
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function ensureVfsParentDirs(session: RSession, filePath: string): Promise<void> {
  if (!session.FS) return
  const parts = filePath.split('/').filter(Boolean).slice(0, -1)
  let cur = ''
  for (const part of parts) {
    cur += `${part}/`
    try {
      if (session.FS.analyzePath) {
        const info = await session.FS.analyzePath(cur)
        if (info.exists) continue
      }
      await session.FS.mkdir(cur)
    } catch {
      // Directory already exists
    }
  }
}

async function runVoidR(session: RSession, code: string): Promise<void> {
  if (typeof session.evalRVoid === 'function') {
    await session.evalRVoid(code)
    return
  }
  const shelter = await new session.Shelter()
  try {
    await shelter.captureR(code, { withAutoprint: false, captureGraphics: false })
  } finally {
    await shelter.purge()
  }
}

function findLiveRuntimeScriptUrl(doc: Document | null | undefined): string | null {
  if (!doc || typeof doc.querySelectorAll !== 'function') return null
  const scripts = Array.from(doc.querySelectorAll('script[src]')) as HTMLScriptElement[]
  const runtimeScript = scripts.find(s => {
    const src = s.getAttribute('src') || s.src || ''
    return src.endsWith('/live-runtime.js')
  })
  if (!runtimeScript) return null
  return new URL(runtimeScript.getAttribute('src') || runtimeScript.src, doc.baseURI).href
}

function discoverSharedImageFromDoc(doc: Document | null | undefined): SharedPackageImage | null {
  if (!doc || typeof doc.querySelectorAll !== 'function') return null
  const nodes = Array.from(doc.querySelectorAll('script[type="ojs-module-contents"]'))
  for (const node of nodes) {
    const raw = node.textContent?.trim()
    if (!raw) continue
    let decoded = raw
    try {
      decoded = atob(raw)
    } catch {
      // Not base64-encoded; inspect raw text
    }
    const match = decoded.match(/([^/"'\s\\]+)\.data\.gz\b/)
    if (match?.[1]) {
      const stem = match[1]
      return {
        dataFile: `${stem}.data.gz`,
        metadataFile: `${stem}.js.metadata`,
      }
    }
  }
  return null
}

async function mountSharedPackageImage(
  session: RSession,
  scriptUrl: string | null,
  sharedImage: SharedPackageImage | null | undefined,
): Promise<void> {
  if (
    !sharedImage?.dataFile ||
    !sharedImage?.metadataFile ||
    !scriptUrl ||
    !session.FS ||
    mountedPackageSessions.has(session) ||
    typeof fetch !== 'function' ||
    typeof DecompressionStream === 'undefined'
  ) {
    return
  }
  try {
    const dataUrl = new URL(sharedImage.dataFile, scriptUrl).href
    const metaUrl = new URL(sharedImage.metadataFile, scriptUrl).href
    const [dataRes, metaRes] = await Promise.all([fetch(dataUrl), fetch(metaUrl)])
    if (!dataRes.ok || !metaRes.ok) return
    const [compressed, metadata] = await Promise.all([
      dataRes.arrayBuffer(),
      metaRes.json() as Promise<{ gzip?: boolean; remote_package_size?: number }>,
    ])
    const bytes = metadata.gzip
      ? await new Response(
          new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer()
      : compressed
    try {
      await session.FS.mkdir('/qimg')
    } catch {
      // `/qimg` already exists
    }
    await session.FS.mount(
      'WORKERFS',
      { packages: [{ blob: new Uint8Array(bytes), metadata }] },
      '/qimg',
    )
    await runVoidR(session, '.libPaths(c("/qimg", .libPaths()))')
    mountedPackageSessions.add(session)
  } catch {
    // Best-effort shared image mount
  }
}

async function readDeckRContext(frame: HTMLIFrameElement | null): Promise<DeckRContextPayload | null> {
  const doc = frame?.contentDocument
  if (!doc) return null
  const inlineScript =
    typeof doc.getElementById === 'function'
      ? doc.getElementById('tlda-deck-r-context')
      : doc.querySelector?.('#tlda-deck-r-context')
  if (inlineScript?.textContent) {
    try {
      return JSON.parse(inlineScript.textContent) as DeckRContextPayload
    } catch {
      // Fall through to endpoint fetch
    }
  }
  const loc = frame?.contentWindow?.location
  if (!loc?.pathname || typeof fetch !== 'function') return null
  const match = loc.pathname.match(/^(\/docs\/[^/]+)\/(.+)$/)
  if (!match) return null
  const [, docPrefix, relFile] = match
  try {
    const url = `${docPrefix}/__tlda-deck-r-context?file=${encodeURIComponent(relFile)}`
    const res = await fetch(url)
    if (!res.ok) return null
    return (await res.json()) as DeckRContextPayload
  } catch {
    return null
  }
}

async function ensureDeckContextLoaded(
  frame: HTMLIFrameElement | null,
  session: RSession,
): Promise<void> {
  if (!frame?.contentDocument || loadedSessions.has(session)) return
  const existing = loadingSessions.get(session)
  if (existing) {
    await existing
    return
  }
  const hasWebRData = Boolean(frame.contentDocument.querySelector?.('script[type="webr-data"]'))
  const hasInlineContext = Boolean(frame.contentDocument.querySelector?.('#tlda-deck-r-context'))
  const hasLocation = Boolean(frame.contentWindow?.location?.pathname)
  if (!hasInlineContext && !hasLocation) {
    loadedSessions.add(session)
    return
  }

  const work = (async () => {
    const ctx = await readDeckRContext(frame)
    if (!ctx) {
      loadedSessions.add(session)
      return
    }
    if (!hasWebRData && ctx.sharedImage) {
      const scriptUrl = findLiveRuntimeScriptUrl(frame.contentDocument)
      await mountSharedPackageImage(session, scriptUrl, ctx.sharedImage)
    }
    if (Array.isArray(ctx.files) && session.FS) {
      for (const f of ctx.files) {
        if (!f?.path || !f?.base64) continue
        try {
          const bytes = decodeBase64Bytes(f.base64)
          await ensureVfsParentDirs(session, f.path)
          await session.FS.writeFile(f.path, bytes)
        } catch {
          // Best-effort VFS staging
        }
      }
    }
    if (Array.isArray(ctx.chunks) && ctx.chunks.length > 0) {
      const preludeCode = [
        'if (!exists("default.seed", envir = .GlobalEnv)) assign("default.seed", 0, envir = .GlobalEnv)',
        'for (.pkg in c("ggplot2", "dplyr", "purrr", "tidyr", "stringr", "tibble", "scales", "knitr", "htmltools")) {',
        '  if (requireNamespace(.pkg, quietly = TRUE)) suppressPackageStartupMessages(library(.pkg, character.only = TRUE))',
        '}',
      ].join('\n')
      if (!hasWebRData) {
        try {
          await runVoidR(session, preludeCode)
        } catch {
          // Ignore prelude errors on minimal mock sessions
        }
      }
      for (const chunk of ctx.chunks) {
        if (!chunk?.trim()) continue
        try {
          await runVoidR(session, `try(invisible({\n${chunk}\n}), silent = TRUE)`)
        } catch {
          // Continue loading remaining setup chunks even if one fails
        }
      }
    }
    loadedSessions.add(session)
  })()

  loadingSessions.set(session, work)
  try {
    await work
  } finally {
    loadingSessions.delete(session)
  }
}

/** quarto-live's own default engine URL (`live.lua`), used when a deck ships no WebR of its own. */
export const WEBR_CDN_BASE_URL = 'https://webr.r-wasm.org/v0.5.8/'

/**
 * Where the deck's WebR engine lives. quarto-live's `live-runtime/` does not
 * bundle `webr/`; it boots WebR from the engine URL (by default the CDN). A
 * same-origin `webr/` guess that is not there makes WebR start a same-origin
 * worker on a 404 and fail with "An error occurred initialising the webR
 * PostMessageChannel worker". The CDN is cross-origin, so WebR loads its
 * worker through a Blob instead.
 */
export async function resolveDeckWebRBaseUrl(scriptUrl: string): Promise<string> {
  const local = new URL('webr/', scriptUrl).href
  if (typeof fetch !== 'function') return WEBR_CDN_BASE_URL
  try {
    const res = await fetch(new URL('webr-worker.js', local).href, { method: 'HEAD' })
    const type = res.headers?.get?.('content-type') || ''
    if (res.ok && !/text\/html/i.test(type)) return local
  } catch {
    // Unreachable local path: the deck has no bundled engine.
  }
  return WEBR_CDN_BASE_URL
}

/**
 * When a Reveal deck was built with `quarto-live` (`live-runtime.js`), boot
 * WebR from the deck's own runtime and mount any discovered shared package
 * image at `/qimg` so installed packages are available even on `{r}`-only decks.
 */
async function bootDeckLiveRuntimeSession(frame: HTMLIFrameElement | null): Promise<RSession | null> {
  const win = frame?.contentWindow as DeckWindow | null
  const doc = frame?.contentDocument
  const WebRCtor = win?._exercise_ojs_runtime?.WebR?.WebR
  if (!win || !doc || typeof WebRCtor !== 'function') {
    return null
  }
  if (win.__tldaDeckStandaloneSession) return win.__tldaDeckStandaloneSession

  const scriptUrl = findLiveRuntimeScriptUrl(doc)
  if (!scriptUrl) return null

  win.__tldaDeckStandaloneSession = (async () => {
    const baseUrl = await resolveDeckWebRBaseUrl(scriptUrl)
    const webR = new WebRCtor({ baseUrl })
    try {
      await webR.init()
      const docSharedImage = discoverSharedImageFromDoc(doc)
      if (docSharedImage) {
        await mountSharedPackageImage(webR, scriptUrl, docSharedImage)
      }
      return webR
    } catch (err) {
      win.__tldaDeckStandaloneSession = undefined
      webR.close()
      throw err
    }
  })()

  return win.__tldaDeckStandaloneSession
}

let fallbackStandalonePromise: Promise<RSession> | null = null
function defaultStandaloneSession(): Promise<RSession> {
  fallbackStandalonePromise ??= (async () => {
    const url = new URL('webr.mjs', WEBR_CDN_BASE_URL).href
    const { WebR } = await import(/* @vite-ignore */ url)
    const session = new WebR({ baseUrl: WEBR_CDN_BASE_URL })
    try {
      await session.init()
    } catch (error) {
      fallbackStandalonePromise = null
      session.close()
      throw error
    }
    return session as RSession
  })()
  return fallbackStandalonePromise
}

async function resolveDeckSession(
  frame: HTMLIFrameElement | null,
  standalone: () => Promise<RSession>,
): Promise<RSession> {
  const session = await resolveBareDeckSession(frame, standalone)
  await ensureDeckContextLoaded(frame, session)
  return session
}

/** The deck's R session as it boots, before its setup chunks are run into it. */
async function resolveBareDeckSession(
  frame: HTMLIFrameElement | null,
  standalone: () => Promise<RSession>,
): Promise<RSession> {
  const module = (frame?.contentWindow as DeckWindow | null)?._ojs?.ojsConnector?.mainModule
  let prelude: RPrelude | undefined
  if (module) {
    try {
      prelude = await module.value('webROjs')
    } catch (error) {
      // Only an absent definition means this deck has no authored R session.
      // A failed setup or download must not silently start a second runtime.
      if (
        (error as { message?: string })?.message !== 'webROjs is not defined' ||
        frame?.contentDocument?.querySelector('script[type="webr-data"]')
      ) {
        throw error
      }
    }
  } else if (
    !frame?.contentDocument ||
    frame.contentDocument.querySelector('script[type="webr-data"]')
  ) {
    throw new Error('This deck’s R session is not available yet.')
  }
  return prelude
    ? await (prelude.process.startConsole?.() ?? prelude.ensureWebR())
    : (await bootDeckLiveRuntimeSession(frame)) ?? (await standalone())
}

/**
 * Evaluate `code` in the live deck's R session (including its deferred setup
 * and deck R context), capturing both printed output and any R graphics.
 */
export async function runDeckConsole(
  frame: HTMLIFrameElement | null,
  code: string,
  standalone: () => Promise<RSession> = defaultStandaloneSession,
): Promise<DeckConsoleOutput> {
  const session = await resolveDeckSession(frame, standalone)
  const shelter = await new session.Shelter()
  try {
    const result = await shelter.captureR(code, {
      withAutoprint: true,
      captureGraphics: { width: 504, height: 360 },
    })
    const images: string[] = []
    for (const rawImg of result.images ?? []) {
      const dataUrl = imageBitmapToDataUrl(rawImg)
      if (dataUrl) images.push(dataUrl)
    }
    const text = (result.output ?? [])
      .map(item => (typeof item.data === 'string' ? item.data : JSON.stringify(item.data)))
      .join('\n')
    return { text, images }
  } finally {
    await shelter.purge()
  }
}

/** Use the live deck's session, including its deferred setup, only on Run. */
export async function runDeckCalculation(
  frame: HTMLIFrameElement | null,
  code: string,
  standalone: () => Promise<RSession> = defaultStandaloneSession,
): Promise<string> {
  const { text } = await runDeckConsole(frame, code, standalone)
  return text
}

/**
 * Evaluate an R expression that produces a `data.frame` (or list) in the deck's
 * WebR session and return its rows as plain objects for `.canvas-marks` manual input.
 *
 * BARE FIRST. A figure's default input is a literal `data.frame(...)` that needs
 * nothing from the deck, and running every setup chunk before it kept the
 * conditioning deck's panel at "Running WebR…" for about five minutes
 * (2026-11-16). The deck's setup is loaded only when the expression names
 * something only the deck defines, and `onDeckSetup` says so while it runs.
 */
export async function evalDeckRDataFrame(
  frame: HTMLIFrameElement | null,
  code: string,
  standalone: () => Promise<RSession> = defaultStandaloneSession,
  onDeckSetup?: () => void,
): Promise<Record<string, unknown>[]> {
  const wrapped = [
    'local({',
    `  .val <- eval(parse(text = ${JSON.stringify(code)}), envir = .GlobalEnv)`,
    '  if (!is.data.frame(.val) && is.list(.val)) .val <- as.data.frame(.val, stringsAsFactors = FALSE)',
    '  if (!is.data.frame(.val)) stop("Expression must evaluate to a data.frame")',
    '  .fmt <- function(v) {',
    '    if (length(v) == 0 || is.na(v)) "null"',
    '    else if (is.numeric(v)) ifelse(is.finite(v), format(v, scientific = FALSE, trim = TRUE), "null")',
    '    else if (is.logical(v)) ifelse(v, "true", "false")',
    '    else paste0("\\"", gsub("\\"", "\\\\\\"", gsub("\\\\", "\\\\\\\\", as.character(v))), "\\"")',
    '  }',
    '  .cols <- names(.val)',
    '  .rows <- vapply(seq_len(nrow(.val)), function(i) {',
    '    .kv <- vapply(.cols, function(col) {',
    '      paste0("\\"", gsub("\\"", "\\\\\\"", col), "\\":", .fmt(.val[[col]][[i]]))',
    '    }, character(1))',
    '    paste0("{", paste(.kv, collapse = ","), "}")',
    '  }, character(1))',
    '  cat("__TLDA_DF_JSON_START__", paste0("[", paste(.rows, collapse = ","), "]"), "__TLDA_DF_JSON_END__\\n", sep = "")',
    '})',
  ].join('\n')

  const session = await resolveBareDeckSession(frame, standalone)
  try {
    return await evalDataFrameIn(session, wrapped)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (loadedSessions.has(session) || !NEEDS_DECK_SETUP.test(message)) throw error
    onDeckSetup?.()
    await ensureDeckContextLoaded(frame, session)
    return evalDataFrameIn(session, wrapped)
  }
}

// R's own words for a name the session does not have.
const NEEDS_DECK_SETUP = /object '[^']*' not found|could not find function/

async function evalDataFrameIn(session: RSession, wrapped: string): Promise<Record<string, unknown>[]> {
  const shelter = await new session.Shelter()
  let text: string
  try {
    const result = await shelter.captureR(wrapped, { withAutoprint: true, captureGraphics: false })
    text = (result.output ?? [])
      .map(item => (typeof item.data === 'string' ? item.data : JSON.stringify(item.data)))
      .join('\n')
  } finally {
    await shelter.purge()
  }
  const startIdx = text.indexOf('__TLDA_DF_JSON_START__')
  const endIdx = text.indexOf('__TLDA_DF_JSON_END__')
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(text.trim() || 'R expression did not return a data.frame.')
  }
  const jsonText = text.slice(startIdx + '__TLDA_DF_JSON_START__'.length, endIdx)
  return JSON.parse(jsonText) as Record<string, unknown>[]
}
