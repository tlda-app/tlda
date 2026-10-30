import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { execSync } from 'child_process'
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { resolveConfig } from './shared/config.mjs'
// @ts-ignore — vanilla JS module
import { resolveLocalImage } from './shared/local-image.mjs'

const tlsDir = join(homedir(), '.config/tlda')
const tlsCert = join(tlsDir, 'localhost+2.pem')
const tlsKey  = join(tlsDir, 'localhost+2-key.pem')
const hasLocalTls = process.env.TLDA_VITE_HTTP !== '1' && existsSync(tlsCert) && existsSync(tlsKey)
function injectedConfig(hasTls: boolean) {
  const cfg = resolveConfig()
  const serverPort = process.env.VITE_SERVER_PORT
  if (!serverPort) return cfg

  const serverHost = process.env.VITE_SERVER_HOST || 'localhost'
  const http = `${hasTls ? 'https' : 'http'}://${serverHost}:${serverPort}`
  const ws = `${hasTls ? 'wss' : 'ws'}://${serverHost}:${serverPort}`
  return {
    ...cfg,
    database: { http, ws },
    store: { http, ws },
  }
}

function wsFromHttp(http: string) {
  return http.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
}

function proxyTargets(hasTls: boolean) {
  if (process.env.TLDA_VITE_PROXY_ACTIVE_CONFIG === '1') {
    const cfg = resolveConfig()
    return {
      databaseHttp: cfg.database.http,
      databaseWs: cfg.database.ws || wsFromHttp(cfg.database.http),
      storeHttp: cfg.store.http,
      storeWs: cfg.store.ws || wsFromHttp(cfg.store.http),
      changeOrigin: true,
      secure: false,
    }
  }

  // Where the proxy sends traffic, which is NOT always where the client is told
  // the backend is.
  //
  // A deployed tlda serves the app and `/docs/` from one origin, so a document's
  // iframe is same-origin with the page and a feature may read into it —
  // `useMarkedExerciseHtmlAlignment` and the local layer both do. Under vite the
  // injected config names the backend absolutely, so the iframe lands on the
  // backend's origin while the app sits on vite's: `contentDocument` is null and
  // every such feature is untestable, in a way that looks like the feature
  // failing rather than the harness differing.
  //
  // Pointing VITE_SERVER_HOST/PORT at the vite front restores the shared origin,
  // and this is the knob that then says where the proxy should actually go.
  // Without it the two settings are one value and the front would proxy to
  // itself.
  const proxyPort = process.env.TLDA_VITE_PROXY_PORT || process.env.VITE_SERVER_PORT || 5176
  const localHttp = `${hasTls ? 'https' : 'http'}://localhost:${proxyPort}`
  const localWs = `${hasTls ? 'wss' : 'ws'}://localhost:${proxyPort}`
  return {
    databaseHttp: localHttp,
    databaseWs: localWs,
    storeHttp: localHttp,
    storeWs: localWs,
    changeOrigin: false,
    secure: !hasTls,
  }
}

const activeConfigPlugin = {
  name: 'tlda-active-config',
  transformIndexHtml(html: string) {
    const script = `<script>window.__TLDA_CONFIG__=${JSON.stringify(injectedConfig(hasLocalTls))}</script>`
    return html.replace('</head>', `${script}\n</head>`)
  },
}

function localTlsHttps() {
  if (!hasLocalTls) return {}
  return { https: { cert: readFileSync(tlsCert, 'utf8'), key: readFileSync(tlsKey, 'utf8') } }
}

function readAppBuildInfo() {
  try {
    const raw = readFileSync(resolve('server/build-info.json'), 'utf8')
    const info = JSON.parse(raw)
    const sha = typeof info.gitSha === 'string' && info.gitSha
      ? info.gitSha
      : typeof info.sha === 'string' && info.sha
        ? info.sha
        : null
    if (!sha) return null
    return {
      gitSha: sha,
      sha,
      ref: typeof info.ref === 'string' ? info.ref : null,
      branch: typeof info.branch === 'string' ? info.branch : null,
      dirty: Boolean(info.dirty),
      builtAt: typeof info.builtAt === 'string' ? info.builtAt : null,
    }
  } catch {
    try {
      const git = (args: string) => execSync(`git ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      const sha = git('rev-parse HEAD')
      const branch = git('rev-parse --abbrev-ref HEAD')
      const dirty = git('status --porcelain').length > 0
      return {
        gitSha: sha,
        sha,
        ref: branch && branch !== 'HEAD' ? branch : `detached:${sha.slice(0, 12)}`,
        branch: branch && branch !== 'HEAD' ? branch : null,
        dirty,
        builtAt: new Date().toISOString(),
      }
    } catch {
      return null
    }
  }
}

// Dev-only twin of the server's `/api/local-image` route. It has no read check
// and never had one, so before the shared decision below it was an unauthenticated
// arbitrary-absolute-path read on every `tlda-dev serve`. What is servable is
// decided in one place, shared with the production route.
const localImagePlugin = {
  name: 'local-image',
  configureServer(server: any) {
    server.middlewares.use('/api/local-image', (req: any, res: any, next: any) => {
      const url = new URL(req.url, 'http://localhost')
      const filePath = decodeURIComponent(url.searchParams.get('path') || '')
      if (!filePath) return next()
      const resolved = resolveLocalImage(filePath)
      if (!resolved.ok) { res.statusCode = resolved.status; res.end(resolved.error); return }
      res.setHeader('Content-Type', resolved.mimeType)
      res.setHeader('Cache-Control', 'public, max-age=3600')
      createReadStream(resolved.path).pipe(res)
    })
  },
}

// PDF.js reads these ordinary data files relative to its declared asset base.
// Keep them in the same frontend build/copy as its versioned worker.
const classroomPdfAssets: Plugin = {
  name: 'classroom-pdf-assets',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'assets/pdfjs/LICENSE', source: readFileSync(resolve(__dirname, 'node_modules/pdfjs-dist/LICENSE')) })
    for (const directory of ['cmaps', 'standard_fonts', 'wasm']) {
      const root = resolve(__dirname, 'node_modules/pdfjs-dist', directory)
      for (const file of readdirSync(root)) if (statSync(join(root, file)).isFile())
        this.emitFile({ type: 'asset', fileName: `assets/pdfjs/${directory}/${file}`, source: readFileSync(join(root, file)) })
    }
  },
}

// https://vite.dev/config/
export default defineConfig(({ command }) => {
const hasTls = command === 'serve' && hasLocalTls
const proxies = proxyTargets(hasTls)
return {
  base: process.env.VITE_BASE_PATH || '/',
  esbuild: {
    keepNames: true,
  },
  plugins: [
    activeConfigPlugin,
    classroomPdfAssets,
    react({
      babel: {
        plugins: [['@babel/plugin-proposal-decorators', { version: '2023-11' }]],
      },
    }),
    localImagePlugin,
  ],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  build: {
    sourcemap: true,
    rollupOptions: { input: { app: resolve(__dirname, 'index.html'), classroom: resolve(__dirname, 'classroom.html') } },
  },
  server: {
    host: true,
    port: 5179,
    // The JS Self-Profiling API is gated on this header, so without it
    // `window.Profiler` is absent and `src/selfProfiler.ts` reports itself
    // unavailable — the always-on client profile does not exist in the dev
    // loop. The express SPA handler already sends it; the dev front serves
    // index.html itself and so has to send its own.
    headers: { 'Document-Policy': 'js-profiling' },
    ...(hasTls ? localTlsHttps() : {}),
    fs: {
      allow: ['..'],
    },
    hmr: process.env.VITE_HMR !== '1',
    watch: {
      ignored: ['**/fleet/dashboard/**'],
    },
    proxy: {
      '/ws/fleet': {
        target: proxies.databaseWs,
        ws: true,
        changeOrigin: proxies.changeOrigin,
        secure: proxies.secure,
      },
      '/ws/terminal': {
        target: proxies.databaseWs,
        ws: true,
        changeOrigin: proxies.changeOrigin,
        secure: proxies.secure,
      },
      '/sync': {
        target: proxies.storeWs,
        ws: true,
        changeOrigin: proxies.changeOrigin,
        secure: proxies.secure,
      },
      '/api': {
        target: proxies.storeHttp,
        changeOrigin: proxies.changeOrigin,
        secure: proxies.secure,
      },
      '/docs': {
        target: proxies.storeHttp,
        changeOrigin: proxies.changeOrigin,
        secure: proxies.secure,
      },
      '/health': {
        target: proxies.storeHttp,
        changeOrigin: proxies.changeOrigin,
        secure: proxies.secure,
      },
    },
  },
  preview: {
    host: true,
    port: 5179,
    ...(hasTls ? localTlsHttps() : {}),
    proxy: {
      '/ws/fleet': { target: `${hasTls ? 'wss' : 'ws'}://localhost:5176`, ws: true, ...(hasTls ? { secure: false } : {}) },
      '/ws/terminal': { target: `${hasTls ? 'wss' : 'ws'}://localhost:5176`, ws: true, ...(hasTls ? { secure: false } : {}) },
      '/sync': { target: `${hasTls ? 'wss' : 'ws'}://localhost:5176`, ws: true, ...(hasTls ? { secure: false } : {}) },
      '/api': { target: `${hasTls ? 'https' : 'http'}://localhost:5176`, ...(hasTls ? { secure: false } : {}) },
      '/docs': { target: `${hasTls ? 'https' : 'http'}://localhost:5176`, ...(hasTls ? { secure: false } : {}) },
      '/health': { target: `${hasTls ? 'https' : 'http'}://localhost:5176`, ...(hasTls ? { secure: false } : {}) },
    },
  },
  define: {
    USE_SERVER: false,
    SYNCTEX_SERVER: JSON.stringify(''),
    __TLDA_APP_BUILD_INFO__: JSON.stringify(readAppBuildInfo()),
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
}
})
