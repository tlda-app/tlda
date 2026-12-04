#!/usr/bin/env node
/**
 * Build a static `?server=` relay frontend bundle for a plain HTTPS file host
 * (such as GitHub Pages at `/tlda/`).
 *
 * Each user opens `<frontend-base>?server=https://<their-tlda>.<tailnet>.ts.net`
 * (or enters their server URL once in the built-in picker, which persists in
 * localStorage). The static host serves the viewer bundle and its domain-bound
 * tldraw license key, while every API/docs/sync/fleet call goes straight from
 * the user's browser to their own private tlda server over Tailscale.
 *
 * Usage:
 *   node bin/build-relay-frontend.mjs --out <dir> [--base /tlda/] [--license-key <key>] [--skip-build]
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')

export function normalizeBasePath(raw = '/tlda/') {
  let base = String(raw || '/').trim()
  if (!base.startsWith('/')) base = '/' + base
  if (!base.endsWith('/')) base += '/'
  return base
}

/**
 * Transform a Vite-built `index.html` into a static `?server=` relay shell.
 *
 * - Strips any build-time `window.__TLDA_CONFIG__` injection.
 * - Extracts the module entry script so the app bundle ONLY loads once a valid
 *   backend `?server=` origin (or saved `localStorage.tlda_relay_server`) is
 *   present; otherwise renders a clean 1-field server-URL picker in place.
 * - Ensures every asset href/src uses `basePath` (no stray root `/assets/...`).
 */
export function renderRelayIndexHtml(builtHtml, { basePath = '/tlda/', licenseKey = '', name = 'relay' } = {}) {
  const base = normalizeBasePath(basePath)
  let html = String(builtHtml)
    .replace(/\s*<script(?: data-tlda-publication)?>(?:window\.__TLDA_CONFIG__=|\/\*tlda-publication\*\/).*?<\/script>\s*/gs, '\n')

  // Rewrite any root-relative `/assets/` or `/favicon` references to `base`.
  if (base !== '/') {
    html = html.replace(/(href|src)="\/(?!\/)([^"]*)"/g, (match, attr, rel) => {
      if (rel.startsWith(base.slice(1))) return match
      return `${attr}="${base}${rel}"`
    })
  }

  // Extract the Vite module entry script so the inline bootstrap can gate it
  // when no backend server has been selected yet.
  let entrySrc = null
  html = html.replace(
    /\s*<script\s+type="module"\s+(?:crossorigin\s+)?src="([^"]+)"\s*><\/script>\s*/i,
    (_m, src) => {
      entrySrc = src
      return '\n'
    },
  )
  if (!entrySrc) {
    throw new Error('renderRelayIndexHtml: could not find Vite module entry <script type="module" src="..."> in built index.html')
  }

  const templateConfig = {
    name,
    database: { http: '', ws: '' },
    store: { http: '', ws: '' },
    licenseKey: String(licenseKey || ''),
    pages: 'store',
    basePath: base,
    allowServerParam: true,
  }

  const bootstrap = `<script data-tlda-relay>(function(){
  var KEY='tlda_relay_server';
  var BASE_CFG=${JSON.stringify(templateConfig).replace(/</g, '\\u003c')};
  var ENTRY=${JSON.stringify(entrySrc).replace(/</g, '\\u003c')};
  function norm(raw){
    if(typeof raw!=='string')return null;
    var s=raw.trim();if(!s)return null;
    try{var u=new URL(s);}catch(e){return null;}
    if(u.username||u.password||u.search||u.hash)return null;
    if(u.pathname&&u.pathname!=='/')return null;
    if(u.protocol==='https:')return u.origin;
    if(u.protocol==='http:'&&(u.hostname==='localhost'||u.hostname==='127.0.0.1'||u.hostname==='[::1]'))return u.origin;
    return null;
  }
  var p=new URLSearchParams(location.search);
  var forcePick=p.get('changeServer')==='1';
  var rawParam=p.get('server');
  var origin=null;
  var errMsg='';
  if(!forcePick&&rawParam!==null&&rawParam.trim()!==''){
    origin=norm(rawParam);
    if(origin){try{localStorage.setItem(KEY,origin);}catch(e){/* storage unavailable in private mode */}}
    else{errMsg='Invalid ?server= URL. Use an HTTPS origin like https://tlda.example.com';}
  }else if(!forcePick){
    try{origin=norm(localStorage.getItem(KEY));}catch(e){/* storage unavailable in private mode */}
  }
  if(origin){
    var ws=origin.replace(/^https:/,'wss:').replace(/^http:/,'ws:');
    window.__TLDA_CONFIG__=Object.assign({},BASE_CFG,{database:{http:origin,ws:ws},store:{http:origin,ws:ws}});
    var sc=document.createElement('script');sc.type='module';sc.crossOrigin='';sc.src=ENTRY;document.head.appendChild(sc);
    return;
  }
  window.addEventListener('DOMContentLoaded',function(){
    var root=document.getElementById('root')||document.body;
    var saved='';try{saved=localStorage.getItem(KEY)||'';}catch(e){/* storage unavailable in private mode */}
    root.innerHTML='<main style="max-width:460px;margin:12vh auto;padding:24px;font:15px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#1f2328">'
      +'<h1 style="font-size:20px;margin:0 0 8px">Connect to your tlda server</h1>'
      +'<p style="margin:0 0 16px;color:#57606a">Enter the private HTTPS address of your tlda server (for example, your Tailscale <code>.ts.net</code> URL). All document and chat traffic goes directly from your browser to that server.</p>'
      +'<form id="tlda-relay-form" style="display:flex;flex-direction:column;gap:10px">'
      +'<input id="tlda-relay-input" type="url" required placeholder="https://tlda.example.com" value="'+saved.replace(/"/g,'&quot;')+'" style="padding:10px 12px;font-size:15px;border:1px solid #d0d7de;border-radius:6px" />'
      +'<button type="submit" style="padding:10px 14px;font-size:15px;font-weight:600;border:0;border-radius:6px;background:#1f2328;color:#fff;cursor:pointer">Open tlda</button>'
      +'<div id="tlda-relay-err" style="color:#cf222e;font-size:13px;min-height:18px">'+(errMsg||'')+'</div>'
      +'</form>'
      +'<p style="margin:14px 0 0;font-size:13px;color:#57606a">In Chrome, allow the one-time <em>Local Network Access</em> prompt so this page can reach your Tailscale address.</p>'
      +'</main>';
    var form=document.getElementById('tlda-relay-form');
    var input=document.getElementById('tlda-relay-input');
    var err=document.getElementById('tlda-relay-err');
    form.addEventListener('submit',function(ev){
      ev.preventDefault();
      var clean=norm(input.value);
      if(!clean){err.textContent='Please enter a valid HTTPS origin (e.g. https://tlda.example.com).';return;}
      try{localStorage.setItem(KEY,clean);}catch(e){/* storage unavailable in private mode */}
      var next=new URL(location.href);
      next.searchParams.delete('changeServer');
      next.searchParams.set('server',clean);
      location.href=next.toString();
    });
  });
})();</script>`

  return html.includes('</head>')
    ? html.replace('</head>', `  ${bootstrap}\n</head>`)
    : `${html}\n${bootstrap}`
}

function parseArgs(argv) {
  const opts = { out: null, basePath: '/tlda/', licenseKey: '', skipBuild: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') opts.out = argv[++i]
    else if (a === '--base') opts.basePath = argv[++i]
    else if (a === '--license-key') opts.licenseKey = argv[++i]
    else if (a === '--skip-build') opts.skipBuild = true
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node bin/build-relay-frontend.mjs --out <dir> [--base /tlda/] [--license-key <key>] [--skip-build]')
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  if (!opts.out) throw new Error('--out <dir> is required')
  opts.basePath = normalizeBasePath(opts.basePath)
  return opts
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2))
  const outDir = resolve(opts.out)
  const distDir = join(REPO_ROOT, 'dist')

  if (!opts.skipBuild) {
    execFileSync('npx', ['vite', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: { ...process.env, VITE_BASE_PATH: opts.basePath },
    })
  }
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`Missing built viewer at ${join(distDir, 'index.html')}`)
  }

  const EXCLUDED_RELAY_FILES = new Set(['.DS_Store', 'classroom.html', 'click-collect.html', 'qa-inject.js'])
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  cpSync(distDir, outDir, {
    recursive: true,
    filter: (src) => {
      if (src.endsWith('.map')) return false
      const base = src.split('/').pop()
      return !EXCLUDED_RELAY_FILES.has(base)
    },
  })

  const builtIndex = readFileSync(join(distDir, 'index.html'), 'utf8')
  const relayIndex = renderRelayIndexHtml(builtIndex, {
    basePath: opts.basePath,
    licenseKey: opts.licenseKey,
  })
  writeFileSync(join(outDir, 'index.html'), relayIndex, 'utf8')
  console.log(`[relay-frontend] staged ${outDir} (base=${opts.basePath}, licensed=${opts.licenseKey ? 'yes' : 'no'})`)
}
