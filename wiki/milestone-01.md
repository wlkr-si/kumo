# Milestone 01 · Open scans and ordinary video

As of 2026-12-21.

| Piece | Issue | Status |
| --- | --- | --- |
| Shared reader `openRecording` above the strict v1 parser | #2 | merged 2026-12-21 in #18, closed |
| Synthetic numbered clip (H.264, nonuniform timestamps, rotated and HEVC variants) | prep for #3 | merged 2026-12-21 in #17 |
| Pure MP4/MOV demuxer `core/mp4.ts` | prep for #3 | merged 2026-12-21 in #19 |
| Video adapter, frame by time, Mac decoder, structured reasons | #3 | merged 2026-12-21 in #22 with #20 helper, closed |
| Viewer and CLI parity, JSON commands, unscaled length refusal | #4 | merged 2026-12-21 in #23 with #21, closed |

## Decisions
- 2026-12-21 · Decode H.264 on the Mac CLI with AVFoundation built by `npm run build` (Swift is already required for the office fixture) and in the viewer with WebCodecs. Sample selection stays in core; decoders only turn a chosen sample into pixels.
- 2026-12-21 · Recording IDs come from content, never from file paths, so truncated copies and renamed files stay identifiable without leaking private paths.

## Outcome
- 2026-12-21 · Milestone closed after fresh-clone verification. Merged: #17, #18, #19, #20, #21, #22, #23.
- Unverified: real iPhone recordings and phones, Safari and Firefox, fragmented MP4, a real camera clip with an empty edit.
