import { useEffect, useState } from 'react'

/** The app's resolved scheme, shared by visible documents and their pictures. */
export function useDocumentDarkMode() {
  const [isDark, setIsDark] = useState(() => document.documentElement.dataset.theme === 'dark')
  useEffect(() => {
    const root = document.documentElement
    const syncTheme = () => setIsDark(root.dataset.theme === 'dark')
    syncTheme()
    const observer = new MutationObserver(syncTheme)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return isDark
}
