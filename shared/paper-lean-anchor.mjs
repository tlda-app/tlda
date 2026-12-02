/**
 * Stable HTML anchor id for a paper label inside Paper ⇄ Lean sections.
 * @param {string} label
 * @returns {string}
 */
export const paperLeanAnchor = label => `lean-label-${String(label || '').replace(/[^A-Za-z0-9_-]+/g, '-')}`
