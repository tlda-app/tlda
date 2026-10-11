# Layer to frame

**A design note, not a description of shipped behavior.** Nothing below is
implemented yet. It records a model and what in the tree it would build on.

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
