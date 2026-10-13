# AV sticky transcripts

An AV sticky records voice and canvas writing. It does not record a camera.

Drag the bottom-right voice-note control left to select **AV sticky**, release,
then tap **Start AV sticky**. The selection gesture does not start recording.
While recording, **Pause/Resume** affects that sticky only. **Wrap**, tapping the
AV sticky control again, or **Stop & save sticky** finishes and saves it.
**Discard sticky** throws the take away. Navigating away is not a save action.

The fixed **Stop & save sticky** button remains available if the top toolbar is
outside the visible area or a different voice mode is selected. If the document
editor has not mounted, the toolbar still offers Wrap; audio can be saved, but
the app reports that it could not place the sticky. The ordinary transcription
toggle is separate from the sticky recorder.

Choose Deepgram in voice preferences to capture a transcript. A sticky reuses
an already-running voice session. Otherwise it starts that configured session
for the take and releases it afterward, without writing into a selected note or
composer. No second transcription job runs over the saved audio.

After saving, **Transcript** opens the recognized words above the playback
controls. The transcript is stored with the recording and survives reload and
the existing classroom Return/Send operations. It does not copy or rewrite the
author's note text. A failed or unavailable transcription leaves audio playable
and displays its status. Older recordings have no transcript button.

Final words are associated with the recording's captured audio windows. Words
outside those windows, including paused speech, are excluded. Wrap waits up to
the existing `voice-finalize-wait-ms` preference for delayed finals. Unfinished
interims are not saved as final text; pending speech at that limit is reported.

## Operator handoff

The SDK bridge advertises `recordingTranscript: 1`. Deploy the receiving bridge
before the client. Only a capable bridge receives timestamped PCM messages;
older clients continue sending ordinary PCM, and a newer client against an old
bridge preserves dictation/audio while reporting unavailable sticky transcripts.
The worklet's clock output is also opt-in for older loaded clients.

Validation uses generated media, a mocked SDK, and intercepted voice endpoints;
it does not establish real Deepgram recognition quality, Safari/iPad capture, or
production deployment. The ordinary generic sticky still has no recipient
picker or general Send action; classroom delivery semantics are unchanged.
