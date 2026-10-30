/** Existing retained-artifact path spelling, independent of project startup. */
export const slug = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '_')
