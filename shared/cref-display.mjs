// What \Cref prints for a label: the paper's own name for its cleveref type,
// else cleveref's default, then the printed number; equations in parentheses,
// as cleveref formats them. A type cleveref would not name gets no name.
const CLEVEREF_NAMES = {
  equation: 'Equation', figure: 'Figure', subfigure: 'Figure', table: 'Table', subtable: 'Table',
  page: 'Page', part: 'Part', chapter: 'Chapter', section: 'Section', subsection: 'Section',
  subsubsection: 'Section', appendix: 'Appendix', subappendix: 'Appendix', subsubappendix: 'Appendix',
  enumi: 'Item', enumii: 'Item', enumiii: 'Item', enumiv: 'Item', enumv: 'Item', item: 'Item',
  footnote: 'Footnote', theorem: 'Theorem', lemma: 'Lemma', corollary: 'Corollary', proposition: 'Proposition',
  definition: 'Definition', result: 'Result', example: 'Example', remark: 'Remark', note: 'Note',
  algorithm: 'Algorithm', listing: 'Listing', line: 'Line',
}

export function crefDisplay({ type, name, number }) {
  const word = name || CLEVEREF_NAMES[type]
  if (!type || !word || !number) return null
  return `${word} ${type === 'equation' ? `(${number})` : number}`
}
