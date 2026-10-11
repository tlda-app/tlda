# Layer to frame

**A design note.** Step 1 — write, wrap, scrub, move — is built; see
[Step 1](#step-1-built). Sending, replies, and retiring the marking path are not.

You write on an ordinary layer. Preview wraps what is on that layer in a frame.
The frame is an object: it can be moved, it has a scrubber, and send delivers it.

Marking is one use of this, not its definition. The object is an audio-visual
sticky: ink and voice on one clock, packaged so it can be placed, moved and sent.

## The model

1. **Enter the mode.** You get a fresh, ordinary layer. It is not a marking
   canvas or a surface with special coordinates.
2. **Write anywhere** on it, and talk if you want. The ink and the audio are
   recorded on one clock.
3. **Preview.** The layer's contents are wrapped in a frame sized to fit them.
   The layer decides what goes in; nothing has to track a session or a region.
4. **The frame is an object.** It starts next to whatever it was written over,
   but that is only its starting position. It can be moved, and its scrubber
   plays the ink and the voice back.
5. **Send** copies the frame, its children and its recording to the recipient.
   They receive the same object.

Going back from preview drops the frame and returns you to the layer. The next
preview wraps it again. Writing never happens inside a frame, so the frame never
limits where you can write.

## Why wrap afterwards

A frame created first has a size, and that size limits where you can write.
Wrapping afterwards makes the frame the bounding box of what was written.

Once wrapped, the marks are children of the frame, so their coordinates are
relative to the frame. They cannot drift relative to one another. Alignment
reduces to placing one object next to its subject. A misplaced object is a whole
note slightly off, not ink scattered across the wrong lines.

## Why send is a copy

A copy is an append, which keeps the existing rule: *"i thought of 'return
marked problem' as a store copy, not a store like, give access by reference"*
(Skip, 2026-09-18). It also keeps privacy where it already lives. The author's
layer is the author's, and only a sent object crosses to another room. Nothing
depends on hiding records in a room both people can read.

The same operation runs in both directions. A submission is a sticky the student
sends to the instructor. This is the existing rule that the student side is the
teacher side without multiple students.

## What already exists

- **Ink and audio on one clock.** `src/recording/recorder.ts` records annotation
  strokes as timestamped full records alongside a `MediaRecorder` audio track.
  `src/recording/playbackEngine.ts` rebuilds the shapes at any time `t`, and
  `src/recording/useDocViewPlayback.ts` provides the clock and `scrub`.
- **Replies and warps.** The model in `shared/annotation-thread.mjs`, read
  through `src/recording/annotationThread.ts`, makes each layer a recording
  addressed to an answer, with a parent and a warp into that parent's time. See
  [Annotation threads](annotation-threads.md). A reply sticky is a thread layer
  in this form.
- **Recording and playback surfaces.** `src/classroom/ReplyPlus.tsx` records a
  reply, and `src/classroom/ThreadPlayer.tsx` plays one. Both are mounted inside
  `src/classroom/MarkingInkOverlay.tsx`.
- **A frame with a scrubber.** `src/shapes/PlaybackFrameShape.tsx` is a
  container shape whose children replay against a scrubber. It replays fleet
  event streams, not ink recordings, but it has the shape this object needs.
- **Copy into another room.** Return already copies selected records into a
  room only the recipient may enter (`copyRoomStore`, projected by
  `server/lib/classroom-marking-layer.mjs`). That projection already selects
  roots and every descendant by `parentId`, so selecting a single frame is a
  narrower case of what it does.

## What is new

- **The wrap:** turning a layer's contents into a frame shape that carries its
  recording.
- **The sticky shape:** a frame-like shape that plays its children and its audio
  against its own scrubber.
- **Send:** copying one frame, its descendants and its recording into the
  recipient's room.

## What it would retire

These pieces exist to make ink drawn in a dedicated marking environment land in
the right place in the student's dedicated environment:

- per student × problem grading-draft rooms, and swapping the store for each pair
  (`shared/classroom-rooms.mjs`)
- the camera computed from measured DOM positions (`src/classroom/markingInkFrame.ts`)
- `MarkingInkOverlay` as the host of marking ink

Each of these is retired only when the sticky covers what it does today.

## Step 1 (built)

- **Start.** The `AV sticky` slot on the audio button starts the recording in
  the press itself (`src/sticky/stickySession.ts`). There is no layer of its
  own: the sticky is written in a layer the reader already has, the current
  write target or, when it asks, the reader's own (`src/sticky/StickyBar.tsx`).
  The recording attaches to that layer's canvas starting from none of its
  shapes, so it holds only what is written while it runs.
- **Write.** Ordinary writing on that layer, in its coordinates and as
  private as it is. While the layer is an overlay, undo and redo go to it, and
  are recorded like any other erase.
- **Wrap.** Stops the recording and replaces what was written with one
  `av-sticky` shape in the same layer, at the bounding box of everything
  written, erased strokes included (`src/sticky/stickyGeometry.ts`). Ink that
  was on the layer before the sticky started is left alone.
- **The sticky** (`src/shapes/AvStickyShape.tsx`, props shared with the server
  in `shared/shapes/av-sticky-schema.mjs`) holds a recording id and the page
  point it was cut from. It plays in a read-only player that holds that region
  of the recording's coordinates, rests on the final state, and scrubs; it can
  be moved, not resized or edited. Dragging it changes where it sits, not what
  it shows.

Limits of step 1, as built:

- The sticky lands in the layer it was written in: in Class, everyone in the
  room has it; in Mine, only its owner (and, for an instructor's Mine, the
  course's other instructors, until rooms carry an owner and a group). Sending
  to one person is step 2.
- Its recording is stored as a non-classroom recording, which the server lets
  only rw (operator) readers create and play.
- A sticky records alongside any other recording (`startRecording`'s
  `alongside`): its own microphone tap, clock and upload. A lecture goes on
  while a sticky is written, and neither recording holds the other's ink.
  The audio is the same voice in both while they overlap.
- No unwrap: a wrapped sticky cannot be reopened and continued.

## Marking (built)

Picking a student's answer from a solution's marking list opens a sticky in
the marker's own layer, Mine, holding two locked `html-snapshot` shapes
(`src/classroom/MarkingSticky.tsx`): a copy of the solution laid exactly over
the solution in the chapter, and a copy of the answer beside it on the right,
at the same scale. They are placed as the recording starts, so the sticky
replays over them. Everyone with an identity has a Mine; an instructor's is
the same per-person room a student's is, keyed on their id.

A copy (`src/sticky/htmlSnapshot.ts`, shape in `src/shapes/HtmlSnapshotShape.tsx`)
is real HTML: the callout unfolded, its stylesheets carried as text, its SVG
figures inlined as `<svg>` with prefixed ids, other images as data URIs. It
renders in a sandboxed iframe at a fixed CSS width, so it has one shape
whatever the chapter does later. What cannot be fetched stays linked and is
reported in the sticky bar.

Wrap is unchanged: the sticky is the bounding box of what was written, which
here is the two copies and the ink together. The copies pass through the
layer's room while the sticky is written, and after wrap live only in its
recording.

**Return** is send for a marking sticky. The sticky remembers the answer it
marks (`meta.marks`), and its transport offers Return to that student. The
server (`POST /api/classroom/assignments/:a/submissions/:s/return-sticky`)
copies the sticky's recording to a new one tagged with the answer, which is
what lets that student, and only them, play it; puts a copy of the sticky in
the student's own Mine on the same chapter, at the same place; reads the copy
back; and only then marks the submission returned. The marker's sticky stays
in their Mine and shows that it was returned. The student can move or delete
their copy like anything else of theirs.

This replaces the marking overlay as what the pick opens. `MarkingInkOverlay` and its grading-draft rooms are no
longer mounted, and go when send lands. Marking during a recorded class
records the sticky alongside the lecture, so the marks stay in the marker's
Mine and out of the lecture.

## Open

- **Where a received sticky lands:** in the recipient's own layer, where they
  can move or delete it, or in a read-only layer.
- **The recording on send:** a thread layer's recording is stored per project
  and read through the private-draft route. Send has to copy the recording with
  the frame rather than grant access to it.
- **The recipient's render differs:** when the subject renders at a different
  width for the recipient, does the sticky scale to fit or keep its size and pin
  to a corner?
- **Relation to earlier notes:** [The local layer](local-layer-window-manager.md)
  reserved a local coordinate frame for marking alone. Here the frame is the
  wrapped object, and its use is not limited to marking.
