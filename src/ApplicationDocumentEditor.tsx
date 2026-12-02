import { useCallback, useRef, useState } from 'react'
import type { Editor } from 'tldraw'
import { SvgDocumentEditor, type SvgDocumentEditorProps } from './SvgDocument'
import { DocumentPanel } from './DocumentPanel'
import { PrefsTab } from './panels/PrefsTab'
import { ProjectTab } from './panels/ProjectTab'
import { presentationRoute } from './presentationRoute'
import { IS_APP_DOCUMENT_ROUTE, USES_DOCUMENT_ROUTE_CONTROLS } from './documentControlRoute'
import { isClassroomSurface } from './classroom/classroomSurface'
import { WorkspaceDocumentControls, WorkspaceDocumentPills, WorkspaceDocumentOverlays } from './workspace/WorkspaceDocumentControls'
import { WorkspaceIdentitySettings } from './workspace/WorkspaceIdentitySettings'
import { ClassroomDocumentControls, ClassroomDocumentPills, ClassroomDocumentOverlays, ClassroomIdentitySettings } from './classroom/ClassroomDocumentControls'
import type { Assignment } from './classroom/api'
import { ClassroomTocTab } from './classroom/ClassroomTocTab'
import { ClassroomDeviceTransferSettings } from './classroom/ClassroomDeviceTransfer'
import { useMarkedExerciseHtmlAlignment } from './classroom/useMarkedExerciseHtmlAlignment'
import { useSolutionChapterMarking } from './classroom/useSolutionChapterMarking'
import { MarkingSticky } from './classroom/MarkingSticky'
import type { DocumentControls } from './documentControls'

export interface ApplicationDocumentEditorProps extends Omit<SvgDocumentEditorProps, 'controls' | 'appDocumentRoute'> {
  studentWorkAssignment?: Assignment
}

/** Route policy is resolved above the shared editor; credential and layer mechanics are unchanged. */
export function ApplicationDocumentEditor({ onEditorMount, studentWorkAssignment, ...props }: ApplicationDocumentEditorProps) {
  const { document } = props
  const classroomControls = USES_DOCUMENT_ROUTE_CONTROLS || !!studentWorkAssignment
  const editorRef = useRef<Editor | null>(null)
  const [editorMounted, setEditorMounted] = useState(0)
  const handleEditorMount = useCallback((editor: Editor | null) => {
    if (editor) editorRef.current = editor
    onEditorMount?.(editor)
    if (editor) setEditorMounted(value => value + 1)
  }, [onEditorMount])

  // These hooks previously ran for every editor, including standalone marking
  // and returned work without a course parameter. Keep their own activation rules.
  useMarkedExerciseHtmlAlignment(editorRef, document, editorMounted)
  // The solution chapter's own marking affordance: arrows for an instructor,
  // nothing at all for anybody else.
  const { pairs: activeMarkingPairs, context: markingContext, error: markingError, waiting: markingWaiting, retry: retryMarking } =
    useSolutionChapterMarking(document, editorMounted)

  const panel = <DocumentPanel
    documentTab={query => <ClassroomTocTab query={query} studentWorkAssignment={studentWorkAssignment} />}
    projectTab={query => isClassroomSurface() ? null : <ProjectTab query={query} />}
    indexHref={isClassroomSurface() ? undefined : import.meta.env.BASE_URL}
    coursePost={!isClassroomSurface()}
    prefsTab={query => <PrefsTab query={query}
      identityContent={() => isClassroomSurface() ? <ClassroomIdentitySettings /> : <WorkspaceIdentitySettings />}
      accountAdditions={<ClassroomDeviceTransferSettings />}
    />}
  />
  const controls: DocumentControls = {
    canvas: classroomControls
      ? <ClassroomDocumentControls document={document} panel={panel} />
      : <WorkspaceDocumentControls document={document} panel={panel} />,
    beforePanels: ({ editor }) => <>
      {new URLSearchParams(window.location.search).get('marking') === '1' && <>
        {markingWaiting && <div role="status">Checking the instructor session and assignment…</div>}
        {markingError && <div role="alert">{markingError} <button type="button" onClick={retryMarking}>Retry loading marking</button></div>}
      </>}
      {/* Inspect a picked answer first; its Record button starts a marking
          sticky, returned to the student from its own transport. */}
      {editor && (
        <MarkingSticky pairs={activeMarkingPairs} editor={editor} context={markingContext} />
      )}
    </>,
    pills: state => classroomControls
      ? <ClassroomDocumentPills {...state} routeScoped={IS_APP_DOCUMENT_ROUTE} />
      : <WorkspaceDocumentPills {...state} />,
    afterPills: state => classroomControls
      ? <ClassroomDocumentOverlays {...state} />
      : <WorkspaceDocumentOverlays {...state} />,
  }
  return <SvgDocumentEditor {...props}
    appDocumentRoute={IS_APP_DOCUMENT_ROUTE ? presentationRoute(window.location.pathname, window.location.search) : null}
    controls={controls}
    onEditorMount={handleEditorMount}
  />
}
