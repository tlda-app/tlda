// A synthetic paper with the structure real ones have: a main file that
// \input s two sections, prose with comments, several labels, a multi-row align
// chain with one unlabelled row, a cross-file \eqref, and the per-file
// `% edits: refused` header the prose-edit guard reads (first 20 lines).
// Synthetic text only; used by the outline route and component tests.
export const STRUCTURED_PAPER = {
  'main.tex': [
    '% edits: refused',
    '\\documentclass{article}',
    '\\usepackage{amsmath}',
    '\\begin{document}',
    '\\input{sections/setup}',
    '\\input{sections/bound}',
    '\\end{document}',
    '',
  ].join('\n'),
  'sections/setup.tex': [
    '% edits: refused',
    '\\section{Setup}',
    'Let $f$ be convex and fix $y$. % the standing assumptions',
    'We record the identity',
    '\\begin{equation}',
    '  \\phi(y) = \\int_0^1 f(ty)\\,dt \\label{eq:phi}',
    '\\end{equation}',
    'for later use.',
    '',
  ].join('\n'),
  'sections/bound.tex': [
    '% edits: refused',
    '\\section{The bound}',
    'We now bound the error term. % keep this comment',
    'By convexity and \\eqref{eq:phi},',
    '\\begin{align}',
    '  E(y) &= \\phi(y) - f(0) \\label{eq:err} \\\\',
    '       &\\le \\tfrac{1}{2}\\, y\\, f\'(y) \\label{eq:mid} \\\\',
    '       &= g(y) % no label on this row',
    '\\end{align}',
    'and the claim follows from \\eqref{eq:err}.',
    '',
  ].join('\n'),
}

// The span "Extract to outline" sends for the bound section's passage:
// from the prose line through the closing clause (1-indexed lines, 0-indexed columns).
export const BOUND_SPAN = {
  file: 'sections/bound.tex', startLine: 3, startCol: 0, endLine: 10,
  endCol: STRUCTURED_PAPER['sections/bound.tex'].split('\n')[9].length,
}
