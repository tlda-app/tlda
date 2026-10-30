export function applyIframeDarkMode(iframe: HTMLIFrameElement, dark: boolean) {
  // Rendered documents are same-origin in the supported app route. Apply the
  // class directly so an iframe cannot miss its initial theme while its bridge
  // script is still starting; keep the message for later embedded runtimes.
  try {
    const doc = iframe.contentDocument
    if (doc) {
      if (!doc.getElementById('tlda-dark-mode-style')) {
        const style = doc.createElement('style')
        style.id = 'tlda-dark-mode-style'
        style.textContent = [
          'html.tlda-dark { filter: invert(0.92) hue-rotate(180deg); background: #fff; }',
          'html.tlda-dark .twocolor-red, html.tlda-dark .twocolor-green, html.tlda-dark .groupa, html.tlda-dark .groupb, html.tlda-dark .midnight, html.tlda-dark .polla, html.tlda-dark .pink, html.tlda-dark .pollb, html.tlda-dark .teal, html.tlda-dark .pollc, html.tlda-dark .polld, html.tlda-dark .magenta, html.tlda-dark .counterfactual, html.tlda-dark .green, html.tlda-dark .cyan, html.tlda-dark .population, html.tlda-dark .blue, html.tlda-dark .sample, html.tlda-dark .red, html.tlda-dark .purple, html.tlda-dark .target, html.tlda-dark .shadedred, html.tlda-dark .todofix, html.tlda-dark .darkmode-invariant { filter: invert(0.92) hue-rotate(180deg); }',
        ].join('\n')
        doc.head.appendChild(style)
      }
      doc.documentElement.classList.toggle('tlda-dark', dark)
    }
  } catch {
    // Cross-origin documents can only receive the bridge message below.
  }
  iframe.contentWindow?.postMessage({ type: 'tlda-dark-mode', dark }, '*')
}
