# Retros

One section per closed issue: where a human stepped in, what was slow, what went wrong, and the fix.

## #2 shared reader (closed 2026-12-21, #18)

- **Human step-in:** none.
- **Slow:** three review rounds. Each fix to the recovery path moved one validation and opened a neighbouring edge case. Every worker rebuilt its own before/after comparison by hand.
- **Wrong:** recovery and validation were mixed in one loop, so moving a check changed legacy rejection behaviour silently.
- **Fix:** a reusable legacy-output comparison script for the run (builds a base commit and a candidate in temporary worktrees, runs the legacy commands on the office and a fixed set of cut and damaged copies, diffs the outputs). Briefs for later reader changes point to it.

## #3 ordinary H.264 clips (closed 2026-12-21, #22)

- **Human step-in:** none. The ordinary camera clip was made locally from a phone recording with `avconvert`, so no one had to film or export anything.
- **Faster:** splitting the container reader, the clip fixture, the Mac decoder and the WebCodecs decoder into parallel pieces with a fixed helper contract let #3 start with its inputs ready. The legacy diff script answered "did KUMO output change" in one command for every review round.
- **Wrong:** reviewers found edge cases the builders did not probe (Apple negative composition offsets, open GOP, edit lists, half ticks, renamed files). Each came from real media differing from ffmpeg defaults.
- **Fix:** later briefs for media work name those cases explicitly (negative ctts, open GOP, edit lists, renamed files, exact half ticks) and point to the run's legacy diff.

## #4 viewer and CLI parity (closed 2026-12-21, #23)

- **Human step-in:** none. Ardia's file input upload and `window.kumo` let agents drive the viewer without clicks.
- **Slow:** four review rounds, each finding a new async race in the viewer (measurement, seek, open, busy state). Fixes patched one path at a time until the third round asked for an audit of every piece of transient state.
- **Wrong:** viewer state had no owner, so any late promise could write it. Ardia screenshots time out on the viewer's render loop when the tab is in the background.
- **Fix:** `window.kumo` now returns `superseded` for replaced requests, which makes races visible to any agent script. Future viewer briefs should require generation ownership for async state from the start and a delayed-read race check before review.
