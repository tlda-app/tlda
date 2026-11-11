import { DefaultColorStyle } from '@tldraw/tlschema'
import { T } from '@tldraw/validate'
import { createMigrationSequence } from '@tldraw/store'
import { mathNoteProps } from './shapes/math-note-schema.mjs'
import { avStickyProps } from './shapes/av-sticky-schema.mjs'
import { htmlSnapshotProps } from './shapes/html-snapshot-schema.mjs'
import { outlineProps } from './shapes/outline-schema.mjs'
import { graphNodeProps, graphExplainProps } from './shapes/graph-node-schema.mjs'
import {
  DOC_VERSION_RETIRED_PROP_MIGRATION_ID,
  stripRetiredDocVersionProps,
} from './shapes/doc-version-migrations.mjs'
import {
  fleetAgentsProps,
  fleetChatProps,
  fleetDocviewProps,
  fleetInboxProps,
  fleetNotificationsProps,
  fleetReportArtifactProps,
  fleetSearchProps,
  fleetSourceEditorProps,
} from './shapes/fleet-panel-schema.mjs'

// --- Custom shape schemas (prop validators only, no React) ---
// Props that must mirror the client shape util exactly are imported from
// shared/shapes/*-schema.mjs so the two sides can't drift (a mismatch is a
// TLSyncError that crashes the room). Shapes still declared inline here have
// not yet been extracted.

export const customShapeSchemas = {
  'math-note': {
    props: mathNoteProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.math-note',
      sequence: [],
    }),
  },
  'outline': {
    props: outlineProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.outline',
      sequence: [],
    }),
  },
  'graph-node': {
    props: graphNodeProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.graph-node',
      sequence: [],
    }),
  },
  'graph-explain': {
    props: graphExplainProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.graph-explain',
      sequence: [],
    }),
  },
  'svg-page': {
    props: {
      w: T.number,
      h: T.number,
      pageIndex: T.number,
      version: T.optional(T.number),
      compareRef: T.optional(T.string),
      compareHash7: T.optional(T.string),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.svg-page',
      sequence: [],
    }),
  },
  'edit-card': {
    props: {
      w: T.number,
      h: T.number,
      hash: T.string,
      timestamp: T.number,
      filesJson: T.string,
      editorsJson: T.string,
      changeJson: T.string,
      note: T.string,
      noteAuthor: T.string,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.edit-card',
      sequence: [],
    }),
  },
  'html-page': {
    props: {
      w: T.number,
      h: T.number,
      url: T.string,
      source: T.optional(T.string),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.html-page',
      sequence: [],
    }),
  },
  'fleet-report-artifact': {
    props: fleetReportArtifactProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-report-artifact',
      sequence: [],
    }),
  },
  'toc-drop-target': {
    props: {
      w: T.number,
      h: T.number,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.toc-drop-target',
      sequence: [],
    }),
  },
  'understanding-line': {
    props: {
      w: T.number,
      h: T.number,
      segments: T.string,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.understanding-line',
      sequence: [],
    }),
  },
  'reading-assist-bar': {
    props: {
      w: T.number,
      h: T.number,
      highlightId: T.string,
      responseId: T.string,
      color: DefaultColorStyle,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.reading-assist-bar',
      sequence: [],
    }),
  },
  'timeline-overlay': {
    props: {
      w: T.number,
      h: T.number,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.timeline-overlay',
      sequence: [],
    }),
  },
  'svg-figure': {
    props: {
      w: T.number,
      h: T.number,
      svgUrl: T.string,
      parentShapeId: T.string,
      offsetY: T.number,
      // Nullable, not merely optional: the JSON diff codec turns a client's
      // ['put', undefined] into ["put", null] on the wire, and a schema that
      // rejects null kills the pushing session (INVALID_RECORD, 4099) while
      // old tabs still hold undefined. Readers already treat null as absent.
      // Must mirror SvgFigureShape exactly.
      caption: T.optional(T.nullable(T.string)),
      group: T.optional(T.nullable(T.string)),
      figureIdx: T.optional(T.nullable(T.number)),
      paneId: T.optional(T.nullable(T.string)),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.svg-figure',
      sequence: [],
    }),
  },
  'zoomable-image': {
    props: {
      w: T.number,
      h: T.number,
      src: T.string,
      imageW: T.number,
      imageH: T.number,
      cameraGroup: T.optional(T.string),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.zoomable-image',
      sequence: [],
    }),
  },
  'dot-annotation': {
    props: {
      w: T.number,
      h: T.number,
      highlightColor: T.string,
      text: T.string,
      collapsed: T.boolean,
      highlightId: T.string,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.dot-annotation',
      sequence: [],
    }),
  },
  'fleet-chat': {
    props: fleetChatProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-chat',
      sequence: [],
    }),
  },
  'mini-chat': {
    props: fleetChatProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.mini-chat',
      sequence: [],
    }),
  },
  'fleet-agents': {
    props: fleetAgentsProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-agents',
      sequence: [],
    }),
  },
  'fleet-pill': {
    props: {
      w: T.number,
      h: T.number,
      pillType: T.string,
      value: T.string,
      displayName: T.string,
      color: T.string,
      userId: T.optional(T.string),
      deviceId: T.optional(T.string),
      createdAt: T.optional(T.number),
      ephemeral: T.optional(T.boolean),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-pill',
      sequence: [],
    }),
  },
  'fleet-search': {
    props: fleetSearchProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-search',
      sequence: [],
    }),
  },
  'fleet-inbox': {
    props: fleetInboxProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-inbox',
      sequence: [],
    }),
  },
  'fleet-notifications': {
    props: fleetNotificationsProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-notifications',
      sequence: [],
    }),
  },
  'fleet-docview': {
    props: fleetDocviewProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-docview',
      sequence: [],
    }),
  },
  'fleet-source-editor': {
    props: fleetSourceEditorProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-source-editor',
      sequence: [],
    }),
  },
  'fleet-video': {
    props: {
      w: T.number,
      h: T.number,
      tileKeys: T.string,
      userId: T.optional(T.string),
      deviceId: T.optional(T.string),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.fleet-video',
      sequence: [
        {
          id: 'com.tldraw.shape.fleet-video/1',
          scope: 'record',
          filter: (record) => record.typeName === 'shape' && record.type === 'fleet-video',
          up: (record) => {
            const { title: _title, ...props } = record.props
            record.props = props
          },
        },
      ],
    }),
  },
  'doc-clip': {
    props: {
      w: T.number,
      h: T.number,
      page: T.number,
      yTop: T.number,
      yBottom: T.number,
      label: T.string,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.doc-clip',
      sequence: [],
    }),
  },
  'inline-doc': {
    props: {
      w: T.number,
      h: T.number,
      url: T.string,
      title: T.string,
      line: T.optional(T.number),
      file: T.optional(T.string),
      collapsed: T.optional(T.boolean),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.inline-doc',
      sequence: [],
    }),
  },
  'doc-version': {
    props: {
      w: T.number,
      h: T.number,
      commitHash: T.string,
      timestamp: T.number,
      buildReadyAt: T.optional(T.number),
      sourceVersion: T.optional(T.number),
      sourceRevision: T.optional(T.string),
      acceptSeq: T.optional(T.number),
      warningsJson: T.optional(T.string),
      errorsJson: T.optional(T.string),
      // Retired, still accepted: see src/shapes/DocVersionShape.tsx.
      syncErrorJson: T.optional(T.string),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.doc-version',
      sequence: [{
        id: DOC_VERSION_RETIRED_PROP_MIGRATION_ID,
        scope: 'record',
        filter: (record) => record.typeName === 'shape' && record.type === 'doc-version',
        up: (record) => {
          record.props = stripRetiredDocVersionProps(record.props)
        },
      }],
    }),
  },
  'doc-viewer-state': {
    props: {
      w: T.number,
      h: T.number,
      timestamp: T.number,
      diffReviewJson: T.optional(T.string),
      diffSummariesJson: T.optional(T.string),
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.doc-viewer-state',
      sequence: [],
    }),
  },
  'cluster': {
    props: {
      w: T.number,
      h: T.number,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.cluster',
      sequence: [],
    }),
  },
  'playback-frame': {
    props: {
      w: T.number,
      h: T.number,
      playbackId: T.string,
      mode: T.string,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.playback-frame',
      sequence: [],
    }),
  },
  'html-snapshot': {
    props: htmlSnapshotProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.html-snapshot',
      sequence: [],
    }),
  },
  'av-sticky': {
    props: avStickyProps,
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.av-sticky',
      sequence: [],
    }),
  },
  'terminal': {
    props: {
      w: T.number,
      h: T.number,
      agentId: T.string,
    },
    migrations: createMigrationSequence({
      sequenceId: 'com.tldraw.shape.terminal',
      sequence: [],
    }),
  },
}
