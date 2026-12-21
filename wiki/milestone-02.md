# Milestone 02 · Record continuous video with iPhone depth

As of 2026-12-21. Plan and status for [milestone 02](https://github.com/wlkr-si/kumo/milestone/2): #5, #6, #7.

| Piece | Issue | Status |
| --- | --- | --- |
| Seam `shared/Capture.swift`: stream IDs, clock, sample types, `CaptureWriter` | #5 | merged 2026-12-21 |
| Device proof tooling: signing that survives `xcodegen generate`, `npm run device` | #5 readiness | merged 2026-12-21 in #27 |
| MCAP reader `core/mcap.ts` with recovery of a killed write | prep for #5, #6 | merged 2026-12-21 in #28 |
| Fragmented MP4 reading in `core/mp4.ts` | prep for #5 | merged 2026-12-21 in #26 |
| Swift MCAP and recording writers, synthetic generator | #5, prep for #6 | merged 2026-12-21 in #29 |
| iPhone capture engine, agent control, writer metrics | #5 | merged 2026-12-21 in #32 |
| Continuous reader and CLI | #5 | merged 2026-12-21 in #31 |
| Annex B frame helper | prep for #6 | merged 2026-12-21 in #30 |
| Single-MCAP images and storage comparison | #6 | merged 2026-12-21 in #34 |
| Package frames through VideoToolbox, storage decision | #5, #6 | merged 2026-12-21 in #35 |
| Phone sessions | #5, #6, #7 | done 2026-12-21, #5 #6 #7 closed |

## Decisions

- 2026-12-21 · The package (`.kumoc`) is the storage format, decided from phone measurements (#6, #35). Keyframes stays the app default until the other commands and the viewer read continuous recordings (#36).

- 2026-12-21 · Superseded the segment-restart plan below: the package movie keeps one continuous timeline at a microsecond timescale, exact capture nanoseconds live in an `image` index channel in `sensors.mcap`, and the sensor chunk holding a fragment's index entries is synchronized before that fragment is written (#29). AVFoundation collapsed the gap between restarted fragments, so a valid time decoded a different image.
- 2026-12-21 · The writer's `finish` writes the only `end` event; a refused sample is a `writer_refused` drop; a format change or timeline overflow ends the recording cleanly (#29, #32).
- 2026-12-21 · MCAP messages need not be in log-time order; plain `mcap doctor` passes and readers sort through indexes (#29).

- 2026-12-21 · Continuous capture is an experimental recorder beside KUMO/1. KUMO/1 stays the default until a real Files or AirDrop round trip (#7).
- 2026-12-21 · Every sample time is integer nanoseconds of `ARFrame.timestamp` (host uptime). The first video sample is the origin. The wall-clock creation time is not an alignment claim.
- 2026-12-21 · Streams `image`, `pose`, `calibration`, `tracking`, `depth`, `confidence`, `mesh` and `events` keep their own timestamps. Depth belongs to an image only when both share a capture timestamp.
- 2026-12-21 · Video is H.264 from VTCompressionSession without frame reordering and with a keyframe at least every second. The same encoded samples go to either writer.
- 2026-12-21 · Candidate A is a `.kumoc` package (manifest, fragmented MP4, sensor MCAP) declared as a package type so Files and AirDrop move one item. Candidate B is one `.mcap` with the video as `foxglove.CompressedVideo`.
- 2026-12-21 · MCAP chunks close at 1 s or 4 MiB and are synchronized, so a killed writer leaves every closed chunk readable. Small streams are JSON with JSON Schema. Depth and confidence are `foxglove.RawImage` protobuf. MCAP tools decode every channel without Kumo.
- 2026-12-21 · Agents drive phone captures with devicectl launch arguments, a Darwin stop notification and a status file in the app container, never a URL scheme. A capture starts only with Shane present.
- 2026-12-21 · The viewer is out of scope for milestone 02. The CLI and shared core read the new recordings.

## Outcome
- 2026-12-21 · Milestone closed. Merged: #25, #26, #27, #28, #29, #30, #31, #32, #33, #34, #35. Issues #5, #6, #7 closed with device evidence in their closing comments. Follow-up #36.
- Storage: the `.kumoc` package (see docs/continuous.md for the decision, tradeoffs and limits).
- Device numbers (redacted): 60 Hz images with depth, confidence, pose and calibration per frame, 0 lost in every run, about 956 to 970 MB per minute, thermal nominal over 5 minutes, killed write recovers every complete image with its exact time.
- Unverified: manual Record and Stop taps on the phone (inspected in code); seeking a 5 minute recording takes about 5 s per fresh CLI process (#36).
