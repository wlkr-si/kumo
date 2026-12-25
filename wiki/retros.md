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

## Milestone 02 (closed 2026-12-21, #25–#35)

- **Human step-in:** one phone session (about 25 minutes of Shane's time). Agents drove every capture remotely through `npm run device -- record` and launch arguments, so Shane only moved the phone, covered the lens and tapped Share. Overlay appearance was his only observation by eye.
- **Slow:** review rounds. Every first draft failed a different-model breakage review, most with three to five confirmation rounds (device tooling 4, engine 5, writer 4). Copying phone recordings over Wi-Fi ran at about 6.5 MB/s, and one 4.8 GB copy broke mid-transfer.
- **Wrong:** AVFoundation behaviour broke two plausible designs: URL-output fragments defragment on finish, and restarted CMAF fragments collapse time gaps, so a valid time decoded a different image. Both were caught by reviewers decoding through Apple's own APIs rather than ffmpeg. A completeness heuristic in the device summary duplicated the core reader and kept failing review until it was removed.
- **Fixes made:**
  - `npm run device` gives agents signed builds, installs, pulls, captures, status and interrupt without clicks.
  - The engine writes `status.json` and a metrics event, so phone cost is measured, not guessed.
  - `npm run compare` measures both layouts with real kills.
  - The rule went into the run's briefs: one parser (the core) owns completeness, and tooling asks it.
  - Media briefs now require decoding through AVFoundation as well as ffmpeg.
- **Still open:** pulls of multi-gigabyte recordings need a resumable copy or a cable, and long recordings need a reusable index (#36).

## Milestone 03 (closed 2026-12-22, #40–#44)

- **Human step-in:** none during the run. The owner filmed one ordinary scan and took four tape photos beforehand.
- **Faster:** a small merged seam and a written contract let three pieces start together. `size` was ready before `picture` had finished review.
- **Slow:** `size` needed three fix rounds, all about picks near an edge between two surfaces.
- **Wrong:** the builder's own sweep looked good because its picks were jittered around true corners. A fresh agent picks with a habit, always inside the edge, and the range missed. One review was discarded because the reviewer had not built the two branches together.
- **Fix:** `size` now carries the angle of the surface and shares picking error across views, and it flags end-on and two-surface picks itself, so an agent does not need to know the rule.
- **Keep:** let a fresh agent use a new command on known sizes before trusting its numbers. It found what two code reviews and a sweep did not.
- **Still open:** #45.

## Milestone 04 (closed 2026-12-22, #50–#54)

- **Human step-in:** none.
- **Faster:** a merged seam (#50) and a written contract let rooms, the AI app server and the 3D view start together. The server's proof ran on the rooms branch before it merged.
- **Slow:** the 3D view needed three review rounds, all about overlapping loads, answers and selections, as in #4.
- **Wrong:** the brief asked for one owner per piece of async state, but a replaced load kept running, so fixes closed one pair of calls at a time. The rooms lock was hand made and could lose a rename.
- **Fix:** a load is one object with an abort signal and a promise that settles once (`web/load.ts`). The lock is now the kernel's. The `tools` list in `cli/main.ts` has one entry per line, so parallel work stops conflicting there.
- **Keep:** ask AI apps a plain question with no hints. The first Codex answer showed a weakness in the tool text that no comparison of numbers could.
- **Still open:** `npm run check` prints 48 old notices that bury real output. Background tabs time out on screenshots of the 3D view.

## #59 views without a window (closed 2026-12-23, #74)

- **Human step-in:** none.
- **Faster:** a written contract and one merged camera file let #58, #59, #12 and the generated scenes run at once with no conflict.
- **Slow:** the Mac's load passed 600 during the build, partly from two workers running sweeps.
- **Wrong:** the first version called scanned surfaces that face away "nothing scanned", and answered occlusion from a depth buffer that changed with picture size. The builder's own checks used one picture size and a scan whose triangles all faced the right way.
- **Fix:** builds share one lock at low priority, and workers move sweeps to brewbox. The connection guide no longer counts tools, so parallel work stops making it wrong. A small script calls the server over standard input and output, so each piece can prove its tool the same way.

## #12 places, clocks and transforms (closed 2026-12-23, #75)

- **Human step-in:** none.
- **Faster:** #65 is blocked by this, and it was finished while milestone 05 was still being built.
- **Wrong:** the first version gave an error in metres that left out rotation, so 0.05 m could really be 0.35 m. It also trusted recording IDs, which come from header fields, so another file with the same header was taken for the linked one. The builder's checks used transforms near the origin and files that were all different.
- **Fix:** each linked recording now carries a second mark from its contents, checked by every command and the viewer. The proof scripts for the three states run in two commands on any checkout, with the browser on brewbox, so nothing opens on the Mac.
- **Keep:** ask reviewers to test stated errors with random trials. It turned a plausible number into a checked one.

## #58 scaled overhead plan (closed 2026-12-23, #77)

- **Human step-in:** none.
- **Slow:** four review rounds over about two and a half hours. #60, #63 and #11 were built on its branch meanwhile, so they did not wait for the merge.
- **Wrong:** the first version was right on the office and on the builder's own noisy rooms. Real scans and a reviewer with a separate generator broke it: shared IDs, cupboards drawn as walls, mirrors, curtains, second floor levels and half-labelled tables.
- **Fix:** private scripts now run each geometry command on the existing phone scans and print only counts and sizes. The reviewer's scene generator is reused, so a fix can be checked against the scenes that failed in seconds.
- **Keep:** say what "done" means before the third review round.

## #61 proposed equipment and paths (closed 2026-12-23, #76)

- **Human step-in:** none.
- **Wrong:** a damaged file was reported as missing, and one bad header broke every proposal. A rule I accepted, blocking new proposals while a damaged one was unreadable, was too strict and left an AI app with no way out.
- **Fix:** stored files are checked strictly when read, and one bad file is listed by itself. Refusals now have to say what an agent without a shell can do next.

## #60 one prompt, a plan and two views (closed 2026-12-23, #78)

- **Human step-in:** none.
- **Faster:** it was built on the plan's branch before that merged, so the demonstration was ready the moment it did. One script, `ask-kumo`, runs a fresh agent and saves its calls, pictures and reply, so the proof on main took a minute.
- **Wrong:** the first agent gave good numbers and no pictures, because pictures in a tool result do not reach the person. Points for finding a thing in each picture mixed heights above the floor with coordinates. That worked only where the floor is at zero, which is true of the office and of no phone scan.
- **Fix:** Kumo keeps each picture as a file the reply can link. Checks of geometry now include a scene with its floor off zero, and the private scans.
- **Keep:** read a fresh agent's whole transcript. Tool text was the fault more often than the agent.

## #63 one proposal on three pictures (closed 2026-12-23, #81)

- **Human step-in:** none.
- **Slow:** three review rounds. Speeding it up introduced a false "Not scanned" area, so the last round was spent undoing part of the second.
- **Wrong:** I looked at a private picture with that fault and took the hatching for real gaps.
- **Fix:** the private check now draws the same camera with `./kumo view` and compares the two pictures by pixel. A change made for speed has to show identical output first, as #80 did.

## #11 one editable object (closed 2026-12-23, #82)

- **Human step-in:** none. Blender ran headless through Baku, and the viewer in headless Chromium on brewbox.
- **Faster:** the proof is two scripts that run on any checkout, so main was proven in under three minutes.
- **Wrong:** the first proof used a room whose desk had no hidden faces, so nobody saw that moving a desk left its underside behind. The fix then took wall that had no label.
- **Fix:** the orchestrator measured both faults on the private scans before deciding how much to change. The effect there was at most 3 percent of an object, so the last fix stayed narrow.
- **Keep:** choose a proof scene with the hard part in it, not the clean one.

## #62 cable routes (closed 2026-12-24, #84)

- **Human step-in:** none. An expired login cost about eight hours overnight.
- **Slow:** three review rounds. Each fix for a false clear changed the rule for resting on a surface, and the next review found what the new rule excused.
- **Wrong:** the builder waited over an hour on sweeps with its code already committed.
- **Fix:** start the reviewer on the commit while long sweeps still run. Give a rule its edge cases before tuning: past the edge, leaving, too deep.
- **Keep:** count misses and false alarms on the same paths before and after every change.

## #64 router plan (closed 2026-12-24, #85)

- **Human step-in:** none.
- **Faster:** rehearsing on the unmerged branch showed what agents got wrong hours before the merge.
- **Wrong:** agents compared two cable runs to one place, not two places. A damaged scan stopped three tools, and my first fix left them silent about it.
- **Fix:** one line of server instructions, and a reviewer who tried a scan with every section damaged. The demonstration gained a request with a bad idea in it, because nothing in the plain one had to change the plan.
- **Keep:** judge the reply against the calls that were made, not by how it reads.

## #67 things and visible connections (closed 2026-12-24, #88)

- **Human step-in:** none.
- **Wrong:** the first two rounds were tuned on generated scenes whose cables were thick enough for the depth sensor. On a real scan eight of eight visible cables could not be followed. The crash on a long scan was also found only there.
- **Fix:** generated scenes now carry a full photograph beside the small depth picture. The private run comes before the review, not after it.
- **Slow:** four rounds. The last two chased real cables. A stated stop, "a help for the eye", ended it.
- **Keep:** false connections are counted first in every sweep, and the reviewer writes new traps each time.

## #66 two routers (closed 2026-12-25, #91)

- **Human step-in:** none.
- **Faster:** built on the unmerged home plan, so it merged the same hour as #65.
- **Wrong:** the first version ranked layouts across a join nobody knew, and past readings that contradicted it. The clean demonstration showed neither.
- **Fix:** the reviewer checked the coefficients at the source and wrote homes with a known answer. Reversed rankings are now counted against the stated odds.
- **Keep:** a sweep whose truth shares the formulas proves the logic only, and the issue says so.

## #65 a home from separate recordings (closed 2026-12-25, #89)

- **Human step-in:** none.
- **Slow:** the longest issue of the run, with five rounds on alignment and five on the plan. Each rule that stopped a false join also refused good pairs.
- **Wrong:** a round that looked better on generated rooms joined only 2 of 6 real pairs. The private run caught it before the review did.
- **Fix:** the private pairs now run on every candidate, not only the last. The stop was agreed in advance: no false join of really different rooms, and look-alikes that differ in size are a stated limit.
- **Keep:** split alignment and the plan between two builders with one shared file each way. The merge had one conflict.

## #68 desk, shelf and lighting (closed 2026-12-25, #93)

- **Human step-in:** none.
- **Slow:** four review rounds. Each found another way for something seen to leave the check: a label, a join, a shelf just above, a radiator taken for a back panel.
- **Wrong:** I asked for everything uncertain to stay visible, and the after picture then showed the old desk inside the new one.
- **Fix:** the check and the picture now answer different questions, and each says so.
- **Wrong:** one camera in the reviewer's generator was faulty, so two findings of one round were false. The builder checked them before changing code.
- **Keep:** run the reviewer's scripts on the merged code yourself, all of them, before merging.

## #69 walk through a home (closed 2026-12-25, #95)

- **Human step-in:** none.
- **Faster:** it was built on the unmerged #68, and the review started on the first commit.
- **Wrong:** the pictures held up against exact truth from the start. The words did not: captions, a saved walk that lost its warnings, and "in no picture" about a desk in plain view.
- **Fix:** sentences are now made from what was drawn, for the state that is drawn.
- **Keep:** read every sentence of a private run beside its picture.

## #70 what changed (closed 2026-12-25, #96)

- **Human step-in:** none.
- **Slow:** four rounds. False "gone" was guarded from the first day, false "still holds" only after the review.
- **Wrong:** the shorter list of unsure places, which I asked for, let a removed router read as still there.
- **Fix:** name both worst mistakes, in either direction, before the first sweep, and count them side by side.
- **Wrong:** sweeps ran on the Mac and helped push its load past 350.
- **Keep:** paint a known change into real depth. It gives exact truth on real noise.
