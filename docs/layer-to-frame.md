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
  reply, and `src/classroom/ThreadPlayer.tsx` plays one. Their host, the old
  marking overlay, is gone, so neither is mounted now.
- **A frame with a scrubber.** `src/shapes/PlaybackFrameShape.tsx` is a
  container shape whose children replay against a scrubber. It replays fleet
  event streams, not ink recordings, but it has the shape this object needs.

## What is new

- **The wrap:** turning a layer's contents into a frame shape that carries its
  recording.
- **The sticky shape:** a frame-like shape that plays its children and its audio
  against its own scrubber.
- **Send:** copying one frame, its descendants and its recording into the
  recipient's room.

## What it retired

The old marking overlay made ink drawn in a dedicated marking environment land
in the right place in the student's dedicated environment: per student ×
problem grading-draft and returned rooms, a camera computed from measured DOM
positions, and a server-side copy of a projected room snapshot on Return. All
of it is deleted. The marks returned through it were dropped rather than carried
over, and the rooms that held them are refused to everyone
(`isDroppedMarkingRoom` in `shared/classroom-rooms.mjs`).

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
- Its recording is filed in the room of the layer it was written in
  (`room` on the recording), and is as visible as that room: whoever may read
  the layer plays it, whoever may write the layer records there — the same
  answer live sync gives (`server/lib/room-access.mjs`). A sticky in someone's
  Mine is theirs; one in the Class layer is the class's. Those recording routes
  take a person's classroom sign-in without the server's bearer token.
- A sticky records alongside any other recording (`startRecording`'s
  `alongside`): its own microphone tap, clock and upload. A lecture goes on
  while a sticky is written, and neither recording holds the other's ink.
  The audio is the same voice in both while they overlap.
- A marking sticky can be unwrapped at the scrubber: the strokes as they stood at the playhead return to the layer as editable strokes over its copies, under their recorded ids; a fresh take starts whose recording names the old one and the cut (`prelude` in `src/recording/recorder.ts`); the tail after the cut is dropped; Wrap replaces the sticky. The player splices the chain on load, events and audio, so the new sticky plays the old take to the cut and then the new one (`src/recording/prelude.ts`, `useDocViewPlayback`), and Return copies the chain (`copyStickyRecording` in `server/routes/classroom.mjs`). Nothing is spliced on disk. Other stickies still cannot be reopened.
- A wrapped marking sticky records the exercise it sits beside and its offset below that solution's top (`meta.anchor`); every layer places anchored stickies against its own rendering of the page, locally (`src/classroom/stickyAnchor.ts`), since the instructor's page shows solution bodies and a student's hides them. Return and reply copies carry the anchor; a drag re-reads the offset.

## Marking (built)

The marking page is the homework page itself, opened from the gradebook with
`?course=<course>&marking=1` (`src/classroom/returnedHomeworkLink.ts`). The
URL names the homework, never a student. As an instructor, each solution
callout carries a ✎ button that lists the class for that exercise
(`src/classroom/solutionMarking.ts`). That list is the only control.

Picking a student's answer from it opens a sticky in the marker's own layer,
Mine. The recording starts inside the pick's own click, because that is when a
browser lets the page ask for the microphone (Safari refuses the request made
later). The answer is fetched meanwhile, and two locked `html-snapshot` shapes
are then placed into the running sticky (`src/classroom/MarkingSticky.tsx`): a
copy of the solution laid exactly over the solution in the chapter, and a copy
of the answer beside it on the right, at the same scale, so the sticky replays
over them. Wrapped, a marking sticky rests with its left edge where the answer
copy was, just right of the solution column, so the column and its ✎ stay
clear. This is the only rendering of a student's answer on the
page; when the sticky is wrapped or discarded the pick clears. Everyone with
an identity has a Mine; an instructor's is the same per-person room a
student's is, keyed on their id, and nobody's page mounts anybody else's
layer.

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
copies the sticky's recording to a new one filed in the student's Mine room,
which is what lets that student play it; puts a copy of the sticky in that
Mine on the same chapter, at the same place; reads the copy
back; and only then marks the submission returned. The marker's sticky stays
in their Mine and shows that it was returned. The student can move or delete
their copy like anything else of theirs.

Marking during a recorded class
records the sticky alongside the lecture, so the marks stay in the marker's
Mine and out of the lecture.

## Replies (built)

A reply is a sticky with the sticky it answers inside it. **Reply**, on any
sticky's transport, starts a new sticky holding a copy of that one, at the same
place; the reader writes and talks over it and wraps, and the new sticky is the
bounding box of both. Played, the outer sticky's ink and voice run, and the one
inside plays from its own recording. A conversation is stickies nested in
stickies (`src/shapes/AvStickyBody.tsx`).

In a marking conversation, a returned sticky carries its thread
(`meta.thread`: the assignment, problem, student and instructor), so a reply
knows where it goes back to. A student's reply is written in their Mine and
offers **Send to** the instructor
(`POST /api/classroom/assignments/:a/submissions/:s/reply-sticky`, which puts
the copy in that instructor's Mine and changes nothing about the
submission); an instructor's reply offers **Return to** the student, as a
marking sticky does. Outside one, a reply is written in whatever layer the
reader is writing in, for whoever reads that layer.

A copy carries everything inside it. Each nested sticky plays from its own
recording, and a recording is as visible as its room, so sending or returning a
sticky copies every recording it holds, at every depth, into the receiver's
room and points the copies at the copies. Otherwise the receiver would play the
outer sticky and find the conversation inside it locked in someone else's layer.

## Open

- **The recipient's render differs:** when the subject renders at a different
  width for the recipient, does the sticky scale to fit or keep its size and pin
  to a corner?
- **Relation to earlier notes:** [The local layer](local-layer-window-manager.md)
  reserved a local coordinate frame for marking alone. Here the frame is the
  wrapped object, and its use is not limited to marking.
