import { useContext, useMemo } from 'react'
import type { TLShapeId } from 'tldraw'
import { DocumentPanel, PhoneOverlay } from '../DocumentPanel'
import { ProjectContext } from '../PanelContext'
import { TocTab } from '../panels/TocTab'
import { WorkshopEffectsContext } from '../workshopEffects'
import type { ClassroomPage } from './ClassroomApp'
import { PublishedBookContext } from './usePublicationPageInfo'

/** The published book has one canvas page at a time. Its TOC numbers the whole book. */
export default function PublishedBookPanel({ page, shapeId, onOpen }: {
  page: ClassroomPage; shapeId: TLShapeId; onOpen: (file: string, anchor?: string) => void
}) {
  const publication = useContext(PublishedBookContext)!
  const files = useMemo(() => publication.pages?.map(entry => entry.file) ?? [], [publication.pages])
  const project = useMemo(() => {
    const width = page.width || 800, height = page.height || 1100
    return { projectName: page.documentKey, format: 'html' as const,
      pages: [{ shapeId, file: page.file, width, height, bounds: { x: 16, y: 16, width, height } }] }
  }, [page, shapeId])
  return <ProjectContext.Provider value={project}><WorkshopEffectsContext.Provider value={false}>
    <DocumentPanel resetOnClose documentTab={query => publication.loading ? <div role="status">Loading book contents…</div>
      : !publication.pages ? <div role="alert">{publication.error || 'The publication has no book manifest.'}
        <button type="button" onClick={publication.retry}>Retry</button></div>
      : <TocTab query={query} pageFilesOverride={files} onOpenPublishedPage={onOpen} />} />
    <PhoneOverlay />
  </WorkshopEffectsContext.Provider></ProjectContext.Provider>
}
