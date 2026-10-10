# Retry 78258 terminal verification (served c1cd5992, post parser fix 9c8ca09c8)

Observed 2026-10-08 ~22:55Z. All reads against live testing surface.

## Terminal state
- Queue `build_submissions` (readonly sqlite, iMac): `78258|qtm285-bootstrap-solutions|dcc5fa5|complete||2026-10-08T22:35:50.536Z|2026-10-08T22:48:55.033Z`
- CLI `tlda build` replacement attempt: `pending -> running -> complete`, CLI_EXIT=0
- `GET /api/projects/qtm285-bootstrap-solutions/build/status` (HTTP 200):
  status=success, sourceRevision=dcc5fa5011e8bda2c2c275f5ceeb986935c41f61,
  acceptSeq=77479, lastBuild=2026-10-08T22:48:49.932Z, logModified=2026-10-08T22:48:48.417Z,
  log_len=793, errors=0, warnings=0, logMissing=false
- Served SHA still c1cd5992565ce1a98202817ff1bb5205039978e6 (`/api/build-info`);
  `/health` ok (uptime 3761s, pid 60182).

## Retained artifact
- Store: `/Users/dhirsh3/apps/tlda/data/executor-cache/.build-artifacts/qtm285-bootstrap-solutions/main/homework_homework-bootstrap.solutions.qmd/`
- `selected.json`: buildId=mv04oku4-1, sourceRevision=dcc5fa5..., selectedAt=2026-10-08T22:48:48.223Z
- `mv04oku4-1/provenance.json`: root=homework/homework-bootstrap.solutions.qmd, branch=main,
  buildId=mv04oku4-1, sourceRevision=dcc5fa5..., libraryRevision=null, retainedAt=2026-10-08T22:48:48.222Z
- Output: 92 files; `output/homework/homework-bootstrap.solutions.html` = 212071 bytes, 18:48 local
- Content sanity: `<title>Homework: Bootstrap</title>`, 68 case-insensitive `solution` hits

## Served (linked) output
- `/Users/dhirsh3/apps/tlda/data/projects/qtm285-bootstrap-solutions/output/homework/homework-bootstrap.solutions.html`
  = 212071 bytes, same timestamp
- `cmp` retained-vs-linked: IDENTICAL

## Neighbor queue rows (same window, for context)
- 78259|chapter-bias-and-coverage-slides|523eb8b|complete (22:48:44Z -> 22:49:32Z)
- 78257|chapter-bias-and-coverage-slides|dd6575f|complete (22:28:57Z -> 22:29:50Z)
- 78256|deck-reload-proof|3e27eee|complete (22:28:36Z -> 22:29:27Z)

## Files
- retry-terminal-c1cd5992.txt (CLI transcript), retry-status-c1cd5992.txt (CLI status),
  retry-status-78258.json (full status JSON), retry-monitor-c1cd5992.txt (disk/worker monitor)
