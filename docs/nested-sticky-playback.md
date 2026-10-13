# Nested AV sticky playback

When a writer plays an existing AV sticky during another take, the saved outer
sticky now replays the inner drawing and original audio on its own timeline.
This works both with **Reply** (which seeds a copy) and with **Start AV sticky**
followed by Play on an existing sticky in the recording's layer. Inner Pause and
Playhead changes are recorded. Outer Pause and Playhead changes control the inner
players during replay. Wrapping includes the played sticky's bounds and leaves
preexisting source shapes untouched.

The take stores `sticky-playback` events with the inner shape ID, playhead,
playing/muted state, and outer time. Transport actions are recorded immediately;
actual media playhead samples use the existing 100 ms parent-clock sampling
interval, preserving startup and buffering delays. Resume samples current inner
state, so off-record activity becomes a jump at the resume boundary. Only the
recorder attached to that layer receives these events. No author prose changes.

The existing frozen player resolves those events against outer time and drives
the child's drawing and audio. Nested children recursively use the same mechanism.
Classroom Return and Reply already copy nested recording references and media;
the new events survive both routes with their shape IDs intact. No new recipient
selector or delivery route is introduced.

## Operator handoff

This change is separate from AV sticky transcription and is reviewed on top of
that change. Integrate the transcript prerequisite first, then rebase this work
onto the accepted head and fast-forward it under the repository delivery process.
No live deployment or restart is part of this handoff.

For acceptance on an isolated project, record a short sticky with two separated
pen strokes. Start another take, play the first sticky, pause it, seek backward,
and resume. Pause the recorder, seek the first sticky, and resume the recorder.
Wrap. Play and scrub the outer sticky: drawing and audio should follow those
interactions. Pause the outer player, reload, and replay. The original shape must
remain. Repeat through Reply and through the existing classroom delivery routes.
Use synthetic media for unattended checks.

## Evidence and limits

Focused tests cover timeline reconstruction, old metadata, audio drift correction,
recorder pause and layer isolation, preservation of the original shape, nested
media copying through instructor Return and student Reply, and the transcript
prerequisite. TypeScript and Vite builds are also required.

The isolated Chromium acceptance uses a generated microphone and a stubbed voice
connection on a real inactive deck through the normal app pipeline. It checks
real HTML audio state/time, transport behavior, durable reload, original shape
preservation, and changing SVG stroke geometry. Browser artifacts stay local;
no private media or screenshots are uploaded with this code. Existing tldraw CDN
translation failures remain visible in the evidence and are unrelated to these
checks.

This is in-app synchronized playback of referenced recordings, not a flattened
video/audio export. Older recordings have no transport history to recover and
keep their previous resting child view. Older clients cannot replay the new
transport events. Real microphone acoustics, real transcription quality, browser
autoplay restrictions, and Safari/iPad remain operator acceptance items. General
sticky sending remains outside this change.
