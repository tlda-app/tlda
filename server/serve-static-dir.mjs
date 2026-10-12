import express from 'express'
import { createStaticPublicationRouter } from './lib/static-publication-router.mjs'

// This role serves the one prebuilt publication, with no project/store state.
const dir = process.env.TLDA_STATIC_DIR || '/app/server/persist/static-site'
const port = Number(process.env.PORT || 5176)
const host = process.env.HOST || '0.0.0.0'
const app = express()
app.disable('x-powered-by')
app.use(createStaticPublicationRouter({ dir }))
app.listen(port, host, () => console.log(`[static] serving ${dir} on ${host}:${port}`))
