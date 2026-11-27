// A synthetic paper carrying the chosen-depth design's passage: two prose
// paragraphs, then a displayed chain A = B = C = D = E whose \label sits at the
// start of the equation body and whose last link is followed by the sentence's
// full stop. Synthetic text only; used by the outline unit, route and component
// tests and as the content of the synthetic test project.
export const PASSAGE_PARAGRAPH_1 = 'We bound the bias of the local estimator before turning to its variance. Because the kernel is symmetric and the design density is smooth, the first-order term vanishes, and the leading bias is quadratic in the bandwidth.'
export const PASSAGE_PARAGRAPH_2 = 'The calculation is short; each step uses one assumption, and only the third uses the smoothness of $f$.'
export const CHAIN = [
  '\\mathbb{E}[\\hat f(x)] - f(x)',
  '\\int K(u)\\,\\{f(x+hu) - f(x)\\}\\,du',
  "h f'(x)\\int uK(u)\\,du + \\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du + o(h^2)",
  "\\tfrac{h^2}{2}\\mu_2(K) f''(x) + o(h^2)",
  'O(h^2)',
]

export const CHOSEN_DEPTH_PAPER = {
  'main.tex': [
    '\\documentclass{article}',
    '\\usepackage{amsmath}',
    '\\usepackage{amssymb}', // for \mathbb, so the paper compiles
    '\\begin{document}',
    '\\section{Bias}',
    PASSAGE_PARAGRAPH_1,
    '',
    PASSAGE_PARAGRAPH_2,
    '\\begin{equation}\\label{eq:bias}',
    `  ${CHAIN.join(' = ')}.`,
    '\\end{equation}',
    'The variance is handled in the next section. % keep this comment',
    '\\end{document}',
    '',
  ].join('\n'),
}

// The span "Extract to outline" sends for the passage: the first paragraph's
// first word through \end{equation} (1-indexed lines, 0-indexed columns).
export const PASSAGE_SPAN = { file: 'main.tex', startLine: 6, startCol: 0, endLine: 11, endCol: '\\end{equation}'.length }
