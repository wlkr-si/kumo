# Milestone 02 · Record continuous video with iPhone depth

As of 2026-12-21. Plan and status for [milestone 02](https://github.com/wlkr-si/kumo/milestone/2): #5, #6, #7.

| Piece | Issue | Status |
| --- | --- | --- |
| Seam `shared/Capture.swift`: stream IDs, clock, sample types, `CaptureWriter` | #5 | merged 2026-12-21 |
| Device proof tooling: signing that survives `xcodegen generate`, `npm run device` | #5 readiness | started 2026-12-21 |
| MCAP reader `core/mcap.ts` with recovery of a killed write | prep for #5, #6 | started 2026-12-21 |
| Fragmented MP4 reading in `core/mp4.ts` | prep for #5 | started 2026-12-21 |
| Swift MCAP and recording writers, synthetic generator | #5, prep for #6 | next |
| iPhone capture engine | #5 | next |
| Continuous reader and CLI | #5 | after the reader pieces and writers |
| Single-MCAP images and storage comparison | #6 | after the reader |
| Phone sessions | #5, #6, #7 | need Shane present |

## Decisions

- 2026-12-21 · Continuous capture is an experimental recorder beside KUMO/1. KUMO/1 stays the default until a real Files or AirDrop round trip (#7).
- 2026-12-21 · Every sample time is integer nanoseconds of `ARFrame.timestamp` (host uptime). The first video sample is the origin. The wall-clock creation time is not an alignment claim.
- 2026-12-21 · Streams `image`, `pose`, `calibration`, `tracking`, `depth`, `confidence`, `mesh` and `events` keep their own timestamps. Depth belongs to an image only when both share a capture timestamp.
- 2026-12-21 · Video is H.264 from VTCompressionSession without frame reordering and with a keyframe at least every second. The same encoded samples go to either writer.
- 2026-12-21 · Candidate A is a `.kumoc` package (manifest, fragmented MP4, sensor MCAP) declared as a package type so Files and AirDrop move one item. Candidate B is one `.mcap` with the video as `foxglove.CompressedVideo`.
- 2026-12-21 · MCAP chunks close at 1 s or 4 MiB and are synchronized, so a killed writer leaves every closed chunk readable. Small streams are JSON with JSON Schema. Depth and confidence are `foxglove.RawImage` protobuf. MCAP tools decode every channel without Kumo.
- 2026-12-21 · Agents drive phone captures with devicectl launch arguments, a Darwin stop notification and a status file in the app container, never a URL scheme. A capture starts only with Shane present.
- 2026-12-21 · The viewer is out of scope for milestone 02. The CLI and shared core read the new recordings.
