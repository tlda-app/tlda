# Chat scroll acceptance (2 minutes, on Skip's surface, after deploy)

Run after the live gate passes and the build carrying the change is the served
bundle (confirm via /api/diagnostics/live-perf builtAt first — never test a
stale bundle). One chat panel, following the tail.

| # | Do | Pass |
|---|----|------|
| 1 | Scroll up ~2 viewports. Let 3 arrivals land. | View does not move. No jump. |
| 2 | Scroll to the bottom ONCE (one gesture, no second nudge). | Sticks at tail; go-bottom button hides; next arrival moves down. |
| 3 | Have an agent work (status row shows), then answer. | Single move down on answer. No down-then-up snapback. |
| 4 | Reload the tab. | Lands at tail, following; arrivals move down. |

Fail = which row, and what moved (down-then-up? never engaged? drifted
while up?). The in-client detectors (`arrival-reversal`,
`tail-engage-failure` in `[chat-scroll]` console lines and client.log) name
rows 1–3 failures automatically — quote the event.
