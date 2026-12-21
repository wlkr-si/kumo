# Log

- 2026-12-21 · Plow started on [milestone 01](https://github.com/wlkr-si/kumo/milestone/1) from wlkr-si/kumo@d7992d1. Frontier is #2 only (#3 blocked by #2, #4 by #3).
- 2026-12-21 · Split independent prep out of #3 so it runs beside #2: a synthetic numbered H.264 clip generator (AVFoundation, no ffmpeg) and a pure TypeScript MP4/MOV demuxer in core.
- 2026-12-21 · Decided workers commit locally only; the orchestrator pushes, opens PRs and writes to GitHub, so OpenCode workers never touch credentials.
- 2026-12-21 · Merged synthetic numbered clips as #17 (wlkr-si/kumo@64be63d), built by OpenCode DeepSeek V4.1 Flash, reviewed by Claude Sonnet 5.5: ship. macOS 27 prints AVFoundation deprecation warnings during build.
- 2026-12-21 · Merged #2 shared reader as #18 (wlkr-si/kumo@4c71e93). Built by GPT-6.3-Astra, reviewed by Claude Opus 5.5 over three rounds: argument-order errors, damaged length reported as truncation, a cut invalid last record failing the whole read, and the record-size cap moving behind recovery. #2 closed.
- 2026-12-21 · Merged the MP4/MOV demuxer as #19 (wlkr-si/kumo@f096495). Built by Gemini Neon, reviewed by GPT-6.3-Astra over three rounds: open-GOP decode ranges, edit-list mapping, per-sample descriptions, and durations running into an empty edit.
- 2026-12-21 · Decided a header that is not valid UTF-8 JSON reports its byte offset instead of echoing header bytes, so errors never quote recording contents (#18).
- 2026-12-21 · Started #3 as two parallel pieces with a fixed helper contract (core and CLI; AVFoundation `dist/kumo-frame`) plus #4 prep (WebCodecs decode in `web/video.ts`).
- 2026-12-21 · Ordinary camera clip proof uses a local H.264 export made with `avconvert` from a phone HEVC recording, kept outside the repo. The phone original serves as a real unsupported-codec case.
- 2026-12-21 · Added a run-local legacy output comparison (`kumo-legacy-diff BASE CANDIDATE`, kept in the run's scratch folder, not the repo, which carries no automated test suites). d7992d1 vs f096495: identical across 10 inputs except the intended non-UTF-8 header message.
- 2026-12-21 · Merged the AVFoundation frame helper as #20 (built by Claude Sonnet 5.5, reviewed by GPT-6.3-Astra: FIFO hang and umask-dependent PNG mode fixed). Rotation convention: clockwise degrees to display upright, opposite sign to ffprobe.
- 2026-12-21 · Merged WebCodecs sample decoding as #21 (built by GPT-6.3-Astra, reviewed by Gemini Neon: open-GOP clips need decoding from the preceding IDR, not a recovery-point sync sample).
- 2026-12-21 · #3 review found Apple files store negative composition offsets that core/mp4.ts read as unsigned; fix travels with #3.
- 2026-12-21 · Merged #3 as #22 (wlkr-si/kumo@2410d88). Built by Claude Opus 5.5, reviewed by GPT-6.3-Astra over three rounds: CLI error contract for negative times and file errors, extension-dependent extraction (helper now takes --type), gap distance, help tie rule, then exact decimal-to-tick rounding with BigInt. #3 closed.
- 2026-12-21 · Accepted the non-recording message change to "Choose a KUMO/1 recording or an MP4 or MOV video." since the CLI now reads both.
- 2026-12-21 · Merged #4 as #23 (wlkr-si/kumo@1592a31). Built by Claude Opus 5.5, reviewed by GPT-6.3-Astra over four rounds, all about async viewer state: stale measurement after a file switch, overlapping seeks, overlapping opens, then a stuck busy state. Final fix made every transient state owned by the open generation that set it. #4 closed.
- 2026-12-21 · Verified milestone 01 from a fresh clone of main: CLI and viewer agree on sample ID, actual time and gap; the clip refuses a length in both. Closed milestone 01. #1 stays open for later milestones.
