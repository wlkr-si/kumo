# Video pipeline

As of 2026-12-21 (wlkr-si/kumo@1592a31).

- `openRecording(source, { video: true })` reads KUMO/1 or MP4/MOV by content (#18, #22). Video recording IDs hash sample tables, not bytes or paths.
- `core/mp4.ts` parses sample tables, edit lists and per-sample descriptions (#19). Apple files store signed composition offsets (#22).
- `core/select.ts` turns a decimal time into ticks exactly (BigInt, half up). Boundaries go to the later sample, equal timestamps to the last, gaps to the preceding sample with `gap` reported (#22).
- CLI images: KUMO stored JPEG, or `dist/kumo-frame` (AVFoundation, exact time, `--type mp4|mov`) for video (#20, #22).
- Viewer images: KUMO stored JPEG, or `web/video.ts` (WebCodecs, starting from the preceding IDR for open GOP) (#21, #23).
- Rotation is clockwise degrees to display upright, opposite sign to ffprobe.
- Measurement eligibility and refusal messages live in core (`unavailableFor`, `core/measure.ts`) so both clients say the same thing (#23).
- Viewer async work is owned by the open and selection generation that started it; replaced work resolves `superseded` (#23).
- 2026-12-21 · Fragmented and interrupted MP4 read in core (#26): a killed AVAssetWriter URL-output file presents every fragment like AVFoundation and ffmpeg, marked partial. Single-MCAP video decodes through `dist/kumo-frame --annexb` (#30). Continuous recordings select images on their exact capture timeline and report companion samples on their own timelines (#31).
- 2026-12-21 · Package frames decode through `dist/kumo-frame --annexb` like single MCAP, from the preceding IDR in `video.mp4`; clips still use AVFoundation (#35). Exact capture times for package images come from the `image` index in `sensors.mcap`.
