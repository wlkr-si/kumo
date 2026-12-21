# Continuous capture format

Kumo's experimental continuous recorder writes H.264 video alongside asynchronous sensor streams in two candidate layouts so both can be measured on a LiDAR iPhone before choosing one default. Both layouts are written through the same `CaptureWriter` interface in [Capture.swift](../shared/Capture.swift) via `makeCaptureWriter(format:directory:name:info:)` in [Continuous.swift](../shared/Continuous.swift), backed by the standalone MCAP writer in [Mcap.swift](../shared/Mcap.swift). [KUMO/1](recording.md) remains unchanged.

## Layouts

| Format | Shareable item | Contents |
| --- | --- | --- |
| `package` | `NAME.kumoc/` (directory package) | `manifest.json`, `video.mp4` (fragmented MP4, H.264 `avc1`, omitted when no video frames arrive), `sensors.mcap` |
| `mcap` | `NAME.mcap` (single file) | One MCAP file carrying `image` (`foxglove.CompressedVideo`) and all sensor channels |

In `package` mode, `NAME.kumoc` is an Apple package directory intended to travel as one item. A real Files or AirDrop round trip still needs verification.

## Clock and timing

- **Capture clock.** Every sample timestamp is an unsigned 64-bit integer number of nanoseconds on the device host-uptime clock (`CaptureClock.nanoseconds(ARFrame.timestamp)`).
- **Recording origin.** `originNs` is the capture timestamp of the first valid video keyframe. It is recorded in `manifest.json` and in the `kumo.origin` MCAP metadata record only after the first video sample passes full AVCC and SPS/PPS validation.
- **Wall clock.** `created` is wall-clock ISO 8601 metadata for humans and is not an external clock alignment claim.
- **MCAP timestamps and message order.** Each MCAP message sets `log_time` to the sample's capture-clock nanoseconds and `publish_time` to the write time on the same host-uptime clock (`ProcessInfo.processInfo.systemUptime`). MCAP messages need not be in `log_time` order across or within channels: encoded video can arrive after later sensor samples, and gap or drop runs are stamped at their start. Readers sort by `log_time` through chunk and message indexes. Plain `mcap doctor` must pass; `--strict-message-order` is not required.
- **Package movie timeline and exact `image` index.**
  - `video.mp4` keeps **one continuous timeline with no writer restarts**, using `movieTimeScale = 1_000_000` and `mediaTimeScale = 1_000_000` (1 tick = 1 microsecond). Each video sample's movie presentation time is `pts_ticks = round((capture_time_ns - originNs) / 1000)` (half-up).
  - Because ISO BMFF `trun` sample durations are 32-bit unsigned integers, a microsecond timescale lets a held frame span up to `UInt32.max` microseconds (`4,294,967,295` µs ≈ 71.58 minutes) inside one continuous `AVAssetWriter` session, so `AVAssetReader`, `AVAssetImageGenerator` (`dist/kumo-frame`), QuickTime, `ffprobe`, `ffmpeg` and Kumo's MP4 demuxer all agree on every frame's presentation time and decoded pixels across long gaps.
  - `PackageWriter` uses `AVAssetWriter(contentType: .mpeg4Movie)` with `.mpeg4CMAFCompliant`, `preferredOutputSegmentInterval = .indefinite`, a segment delegate that writes and `fsync`s each `ftyp`+`moov` and `moof`+`mdat` segment directly to `video.mp4`, and a 1-sample lookahead buffer so every flushed frame carries its exact microsecond duration (`nextTick - tick`). A segment flushes on every keyframe regardless of how soon it follows the previous keyframe, so no fragment spans more than one keyframe interval and an abrupt kill loses at most the open fragment.
  - If a gap between consecutive video samples exceeds `UInt32.max` microseconds (≈ 71.58 minutes), `PackageWriter` refuses the sample with `ContinuousFault.timelineOverflow` without restarting or mutating prior state, so the recording can end cleanly with all earlier video intact.
  - **Exact capture nanoseconds in `package` mode.** While `video.mp4` stores microsecond-rounded movie ticks (`pts_ticks`), `sensors.mcap` carries an `image` channel (`kumo.ImageIndex`, JSON with JSON Schema) with one message per video sample: MCAP `log_time` and payload `time_ns` hold the exact capture-clock nanoseconds, mapped 1:1 to `video.mp4` by zero-based `sample`, `pts_ticks`, `timescale` (`1000000`), `keyframe`, and encoded AVCC `bytes`.
- **No fabricated pairs.** Each stream keeps its own observed timestamps. A depth or confidence sample belongs to a video image only when both carry the exact same capture timestamp (`log_time`).

## Manifest (`manifest.json`)

Present in `package` recordings (`NAME.kumoc/manifest.json`). Written atomically at start (`status: "recording"`, explicit `null` for `originNs`, `endTimeNs` and `reason`, `video` omitted), rewritten atomically on the first valid video keyframe (filling `originNs` and `video`), updated atomically on `preservePartial()` with flushed counts while keeping `status: "recording"` and explicit `null` for `endTimeNs` and `reason`, and rewritten atomically on `finish` (`status: "complete"`, or `status: "complete_no_video"` with `video` omitted when no video frames were recorded). On an abrupt `SIGKILL`, `counts` and `video.frames` reflect the last manifest write, so readers derive authoritative sample counts from `video.mp4` and `sensors.mcap` whenever `status` is `"recording"`.

| Field | Meaning |
| --- | --- |
| `format`, `version` | `"kumo.continuous.package"`, `1` |
| `status` | `"recording"` while open or interrupted, `"complete"` after `finish` with video, `"complete_no_video"` after `finish` with zero video frames |
| `source`, `device`, `created`, `coordinates` | From `CaptureInfo` |
| `clock` | `"host_uptime_ns"` |
| `originNs` | Capture timestamp (ns) of the first video frame, or `null` if none arrived |
| `endTimeNs`, `reason` | Completion timestamp (ns) and reason set by `finish`, or `null` when partial |
| `video` | `{ file: "video.mp4", codec: "avc1", timescale: 1000000, width, height, frames }`, omitted when no video frames were recorded |
| `sensors` | `{ file: "sensors.mcap", streams: [...] }` (includes `image` index plus all sensor streams) |
| `counts` | Per-stream message counts across all eight `CaptureStream` IDs (consistent with the `end` event and MCAP channel statistics) |

## Streams, topics, schemas and encodings

MCAP topics match `CaptureStream.rawValue`. Both `sensors.mcap` and `NAME.mcap` carry `kumo.capture` metadata (format, version, source, device, created, coordinates, clock) and, once the first valid video keyframe is accepted, `kumo.origin` metadata (`origin_ns`, `video_codec`, `video_width`, `video_height`, plus `video_timescale` in `package` mode).

| Topic | Message encoding | Schema name | Schema encoding | Units and authoritative fields |
| --- | --- | --- | --- | --- |
| `image` (`mcap` format) | `protobuf` | `foxglove.CompressedVideo` | `protobuf` | `timestamp` (`google.protobuf.Timestamp`), `frame_id = "camera"`, `format = "h264"`, `data` = Annex B H.264 access unit with SPS and PPS before every keyframe |
| `image` (`package` format) | `json` | `kumo.ImageIndex` | `jsonschema` | `time_ns` (exact capture ns), `sample` (0-based movie sample index), `pts_ticks` (movie time in microsecond ticks), `timescale` (`1000000`), `keyframe`, `bytes` (encoded AVCC bytes in `video.mp4`) |
| `pose` | `json` | `kumo.Pose` | `jsonschema` | `time_ns`, `transform` (16 column-major floats: ARKit camera to world, metres, Y up, −Z forward) |
| `calibration` | `json` | `kumo.Calibration` | `jsonschema` | `time_ns`, `fx`, `fy`, `cx`, `cy` in full-image pixels, `width`, `height` |
| `tracking` | `json` | `kumo.Tracking` | `jsonschema` | `time_ns`, `state`, optional `reason` (written at start and on every change) |
| `depth` | `protobuf` | `foxglove.RawImage` | `protobuf` | `encoding = "32FC1"`, `step = width * 4`, `data` = little-endian Float32 axial depth in metres on the native depth grid, `frame_id = "camera"` |
| `confidence` | `protobuf` | `foxglove.RawImage` | `protobuf` | `encoding = "mono8"`, `step = width`, `data` = UInt8 confidence (`0` low, `1` medium, `2` high) on the native depth grid, `frame_id = "camera"` |
| `mesh` | `protobuf` | `kumo.MeshSection` | `protobuf` | Final mesh anchors at stop: `timestamp`, repeated float `pose` (16 column-major), `vertices`, `faces`, `positions` (`12 * vertices` bytes Float32 LE XYZ), `indices` (`12 * faces` bytes UInt32 LE), `classes` (`faces` bytes UInt8, same class enum as [KUMO/1](recording.md#mesh)) |
| `events` | `json` | `kumo.Event` | `jsonschema` | `time_ns`, `kind`, optional `stream`, `count`, `detail` string map |

Every protobuf schema embeds a complete self-contained `FileDescriptorSet` (including `google/protobuf/timestamp.proto`) built deterministically in [Mcap.swift](../shared/Mcap.swift), so external tools decode every channel without Kumo.

### Event kinds and `end` ownership

Standard `events` `kind` values are `start`, `drop` (with `stream`, `count` and `detail.reason`, e.g. `queue_full` or `writer_refused`), `gap`, `reset`, `interruption`, `thermal` and `end`. `finish(reason:time:)` is the sole owner of the `end` event: calling `event()` with `kind == "end"` throws `ContinuousFault.invalidSample`. The `end` event carries `reason`, `outcome` (`"complete"` or `"no_video"`), and `count_<stream>` for every `CaptureStream`, matching `manifest.json` and MCAP channel statistics.

## Validation, error contract and interruption

- `McapWriter` writes the MCAP magic, `Header` (empty `profile`, `library = "kumo-swift/0.1"`), `Metadata`, `Schema` and `Channel` records at the start of the data section and synchronizes them to disk before chunking begins.
- Messages accumulate in a single uncompressed chunk in memory (`compression = ""`). A chunk closes and is written with its per-channel `MessageIndex` records and synchronized (`fsync`) whenever adding a message would span at least 1 s of `log_time` or exceed 4 MiB.
- `finish(reason:time:)` flushes remaining video, writes the single `end` event, flushes the final MCAP chunk, writes `DataEnd` (with IEEE 802.3 CRC-32 over the data section from byte 0), the summary section (repeated schemas, channels, `Statistics`, `ChunkIndex`es, `MetadataIndex`es), `SummaryOffset` records, `Footer` (with summary CRC-32) and the closing magic, then updates `manifest.json` atomically.
- `preservePartial()` flushes the held video frame and open video segment (if any) and open MCAP chunk, synchronizes and closes without writing an `end` event, `DataEnd`, summary, `Footer`, closing magic, or `"complete"` manifest status, and atomically updates `manifest.json` with flushed counts and explicit `null` for `endTimeNs` and `reason`.
- If the process is killed abruptly (`SIGKILL`), all previously synchronized MCAP chunks and per-keyframe CMAF `moof`+`mdat` video fragments remain on disk and are recoverable by a linear scan or `mcap recover`. Before flushing and synchronizing each movie fragment (on keyframe, `finish`, or `preservePartial`), `PackageWriter` closes and synchronizes the open `sensors.mcap` chunk holding that fragment's `image` index entries, so every readable movie frame on disk always has its exact capture timestamp in `sensors.mcap`.
- Writers are not thread-safe; callers drive one writer from one serial queue.
- **Error contract (`ContinuousFault`):**
  - `invalidSample`: malformed AVCC NAL length prefixes, non-keyframe first image, missing SPS/PPS on first image, non-monotonic video timestamp, video spacing under 1 microsecond in `package` mode, non-finite transforms, mismatched buffer sizes, or `event()` with `kind == "end"`. Validated before mutating writer state; callers such as the iPhone engine may count an `invalidSample` refusal as a `writer_refused` drop.
  - `formatChanged`: changed H.264 SPS/PPS parameter sets, NAL length width, or coded dimensions after the first video frame. Fatal for the active recording; earlier video stays intact and recoverable via `preservePartial()` or `finish()`.
  - `timelineOverflow`: gap between consecutive video samples exceeds `UInt32.max` microseconds (≈ 71.58 minutes) or relative movie time exceeds `Int64.max` microseconds. Fatal for the active recording; earlier video stays intact and recoverable without restarting the muxer.
  - `create`, `writeFailed`, `closed`: output creation, disk/muxer failure, or writes after close.

## External dependencies

Writing uses only Apple system frameworks (`Foundation`, `AVFoundation`, `CoreMedia`, `UniformTypeIdentifiers`, `simd`, and `VideoToolbox` in the generator). No third-party Swift packages are required.

Inspecting outside Kumo uses standard tools:

- [mcap CLI](https://mcap.dev/guides/cli) (`mcap doctor`, `mcap info`, `mcap list`, `mcap cat`, `mcap recover`)
- Python `mcap` and `mcap-protobuf-support` packages for programmatic protobuf decoding
- `ffprobe` and `ffmpeg` for inspecting `video.mp4` and comparing decoded frames against extracted Annex B H.264

## Synthetic reference recordings

`npm run build` compiles [Continuous.swift](../tools/Continuous.swift) to `.build/continuous` and writes:

- `dist/continuous.kumoc` and `dist/continuous.mcap`: 120 numbered 320×240 H.264 frames encoded once with VideoToolbox (no frame reordering, keyframes at least every second, ~30 Hz with sub-microsecond jitter and a 0.4 s gap at frame 60) fed identically to both writers, plus pose, calibration, a 1 s tracking lapse and world-origin reset, depth and confidence (`64×48`) with a missing stretch across frames 70–94, a `queue_full` drop run, thermal state changes, 3 final mesh sections and the `end` event.
- `dist/continuous-interrupted.kumoc` and `dist/continuous-interrupted.mcap`: copies stopped at 2.5 s via `preservePartial()` without finishing.
- `dist/continuous.json`: expected per-stream counts and first/last nanosecond timestamps for both complete and interrupted recordings.

Run `.build/continuous <output-dir> --stop-after <seconds>` to generate an interrupted pair at any finite cutoff in `(0, 3600]`. Non-finite or out-of-range cutoffs exit with status 2. The generator checks direct children's file types and refuses with status 2 to overwrite any existing file or directory that does not carry its synthetic generator markers.

## Reading in Kumo

The shared core and the CLI read both layouts. Kumo detects them from content: a package by its `manifest.json` and a single file by the MCAP magic and its `kumo.capture` metadata. Names and extensions do not matter.

```sh
./kumo describe dist/continuous.kumoc
./kumo describe dist/continuous.mcap --time 3.0
out=$(mktemp -d)
./kumo frame dist/continuous.kumoc "$out/frame.png" --time 1.0
./kumo frame dist/continuous.mcap "$out/single.png" --time 1.0
./kumo companion dist/continuous.kumoc depth "$out/depth.f32" --time 1.0
./kumo companion dist/continuous.mcap pose "$out/pose.json" --time 1.0
```

### Description

- `format` is `KUMOC` or `MCAP` and `version` is `1`.
- `recordingId` is `kumoc-` or `mcap-` followed by SHA-256 over content. For a package it covers the manifest format, version, source, device, created, coordinates, clock, origin, video codec, timescale and sensor stream list. For a single file it covers the MCAP header, the `kumo.capture` and `kumo.origin` metadata and each channel's ID, topic, encodings, schema and metadata. Renaming, moving or cutting a recording short keeps its ID. Counts and the end are not hashed, so an interrupted copy shares the ID of the recording it came from. The two layouts have different IDs.
- Times are seconds from the origin, the first video sample. `capture.originSource` says where the origin came from: `manifest`, `sensors` or `metadata` when recorded, else `first_image` or `first_sample` with an `origin_inferred` issue. A package with video but no recorded origin refuses with `missing_origin`. `capture.originNs` and every `captureNs` are exact host-uptime nanoseconds as decimal strings. `intervalNs`, `offsetNs` and `stepNs` are whole nanoseconds.
- `streams` lists all eight streams with `file`, `encoding` (`avc1` or `h264 Annex B`, `Float32LE`, `UInt8` or JSON), `message` (MCAP message encoding and schema), `units`, `sampling` (`continuous`, `on_change`, `at_stop` or `event`), `timeBase` `1/1000000000`, `clock`, `sampleCount`, `interval`, `intervalNs`, `rate` (median step and rate of a continuous stream), `drops` (the `drop` event counts by reason), `gaps`, `interruptions` and `status`. A stream gap follows the image selection rule: a sample held longer than 1.5 times the median step leaves a gap from one step after it to the next sample.
- `end` is the first `end` event whenever one was read, and null otherwise. `missing_end` appears only when there is none. Further end events add `extra_end`. `status` is `complete` only when every file finished, an `end` event is present and no consistency issue (`count_mismatch`, `end_mismatch`, `index_mismatch`, `inexact_video_time`, `index_without_video` or `inconsistent_status`) was found. Otherwise it is `partial`, and each unfinished file adds `unfinished_file`. `files` gives each file's status, valid bytes and trailing bytes, and `trailingBytes` sums them. A video stopped cleanly between fragments reads complete by itself, so the package status also uses the manifest and the sensor file.
- A finished manifest is checked against the files: its stream counts, `video.frames`, `endTimeNs` and `reason`, as are the `count_STREAM` details of the `end` event and the package's image index count. A movie with fewer images than the manifest records gives `count_mismatch` and `partial`. Only top-level manifest fields are read.
- `changes` lists tracking states, thermal changes, resets, interruptions and writer-reported gaps with their sample IDs and times.
- In a package, the `image` stream is the movie in `video.mp4`, and its capture times come from the `image` index channel in `sensors.mcap`: entry `sample` N gives the exact capture nanoseconds of movie sample N after checking its `pts_ticks` and `timescale`. Any disagreement between the index and the movie is treated as damage: a movie sample without an entry, a package with video but no index, a disagreeing, malformed or out-of-order entry and every entry of a repeated sample number make the affected samples use the movie's microsecond time with `inexact_video_time`, and `index_mismatch` names the cause. Index entries beyond the movie add `index_without_video`. Each of these makes the recording `partial`. Such a sample never shares a capture timestamp with depth or pose. An older package with a nanosecond movie and no index is read from the movie time exactly. `streams[image].message` names `kumo.ImageIndex` when the index is present.
- When video stops before the recording ends, as after a `timelineOverflow` fault, the last image lasts until the `end` event, `video_ended_early` reports both times and later `--time` values select the last image with a gap while sensor samples stay readable on their own timelines.
- Issues include `missing_end`, `extra_end`, `unfinished_file`, `inexact_video_time`, `index_mismatch`, `index_without_video`, `video_ended_early`, `missing_STREAM` for an empty stream, `truncated_chunk`, `truncated_fragment`, `count_mismatch`, `end_mismatch`, `origin_mismatch`, `origin_inferred`, `inconsistent_status`, `unknown_stream`, `missing_wall_clock` and `unknown_clock_alignment`.
- A stream's typical step is the median interval between its samples, measured before the last sample is extended. Its last sample lasts one step, or for images until the `end` event. A stream with one sample borrows the median step of the image, depth, pose or confidence stream, else it lasts 1 ns, so it is always selectable at its own time.

### Companion samples at a time

`--time` selects the image with `selectTime` at nanosecond ticks, as for [video](video.md#selecting-by-time). `describe --time S` or `--frame N` adds `samples`: the image, then every other stream. Pose, depth and confidence are located on their own timelines with the image rule at the requested tick: the latest sample at or before the time, with `gap` and `reason: "in_gap"` when the time falls in that stream's gap. A held image never carries its companions forward: after the video stops or pauses, the sample reported is the one in effect at the requested time, or a gap. The one allowance is a sample that shares the capture timestamp of an exactly timed image that is not itself held, which stays in effect while that image is shown. Calibration and tracking give their latest change, and `events` the latest event. The mesh has no time sample, so its entry is null with `final_sections_at_stop`. A time before a stream's first sample gives `before_first_sample` and one after its end `after_last_sample`.

Each entry has its own `sampleId`, `index`, `time`, `captureNs`, `offsetNs` from the image, `offsetBoundNs` and `sameCapture`. `sameCapture` is true only when the image's capture time is exact (from the index, a nanosecond movie or the single MCAP) and equals the companion's. For an image timed from the movie, the image entry has `captureExact: false` and `captureBoundNs` (500 ns at a microsecond timescale), `offsetBoundNs` repeats that bound and `sameCapture` is always false. Kumo never pairs samples that do not share a timestamp.

In the synthetic recordings, `--time 3.0` selects image 78 and depth 69 from 2.6668 s with a gap to 3.5335 s. `--time 0.7` selects image 20 in the tracking lapse: tracking is `limited` and pose 19 is in a gap. `--time 2.1` selects image 59 held through the 0.4 s video gap; pose 54 and depth 59 share its capture but are reported in their own gap, so `companion` refuses there.

A recording without images, such as a package whose manifest says `complete_no_video` (with no `video` entry and no `video.mp4`) or a package killed before its first keyframe, still describes and selects. `span` covers the sensor streams, `--time` reports `selection` with `image: null` and `reason: "missing_image"`, each stream is located on its own timeline and `sameCapture` is false. `frame` refuses with `missing_image`. A package's `sensors.mcap` opened by itself selects on its image index, and `frame` refuses with `missing_video` because the movie is not in that file. Counts and first and last times match `dist/continuous.json`.

### Saving a frame or a companion sample

`./kumo frame RECORDING NEW.png --time S` selects by capture time. For a package, `dist/kumo-frame` must return the selected movie tick. The result adds `captureNs`, `movieTime` and `captureExact`, false when only microsecond movie time is available.

For a single MCAP, `annexBFrames` walks the image index back to the preceding H.264 IDR keyframe and returns access units in decode order through the selected image. The CLI passes the sequence to `dist/kumo-frame --annexb`. A missing keyframe, a jump in MCAP image sequence numbers or a broken H.264 reference chain gives `missing_reference`. A camera can skip a capture before encoding, so a time gap alone does not break the chain. Preserve the original image sequence numbers during recovery. Renumbering after a loss can hide missing references when the codec counters happen to align. Decoding can resume at the next IDR. Before saving the PNG, Kumo verifies that the decoder found one picture per message and returned the requested zero-based frame within the sequence (`image.decoderTime.frame`). The recording-wide index stays in `sample.index`. The MCAP log supplies `captureNs`, `captureExact` is true and `movieTime` is null. Other MCAP image encodings give `mcap_image_unsupported`.

`./kumo companion RECORDING STREAM NEW_FILE --time S` writes the `pose`, `calibration`, `tracking`, `depth` or `confidence` sample in effect at that time to a new file. Depth is Float32LE metres and confidence UInt8 levels, row by row on the native grid. Pose, calibration and tracking are the original JSON message bytes. The result repeats the sample reference and adds `file` (format, width, height, step, units and bytes), the parsed `value` for JSON streams and the selected `image`. Kumo refuses with `missing_STREAM` instead of writing a stale sample when the time is in that stream's gap, before its first sample or after its end. The refusal reports the stale sample and gap. `describe --time` and `frame` use the same rule for `depthSample` and `pose`, so an operation they report available is one `companion` writes. `companion` checks STREAM and `--time` before reading the input, and a clip refuses with `missing_STREAM`.

Interrupted copies report `partial`, `missing_end` and `missing_mesh`. `frame` and `companion` still return every complete sample up to the cut.

### Operations

Image and companion reading are available. `metricLength`, `pointCloud` and `meshExport` give `unsupported_format` when the evidence is present, because Kumo does not yet measure continuous recordings. Otherwise they give the missing evidence: `missing_depth`, `missing_intrinsics`, `missing_pose` or `missing_mesh`. For a selected time, `depthSample` and `pose` are available exactly when `companion` would write that stream. `samples[].sameCapture` says whether it shares the image capture timestamp. `inspect`, `quality`, `points`, `mesh`, `extract` and `measure` refuse continuous recordings with the same reasons.

### Errors

Errors print `{"error":{"kind","code","message"}}` on stdout. Exit codes 2, 3 and 8 are as for [video](video.md#errors). A folder is read as a package.

| Exit | Codes |
| --- | --- |
| 1 | `missing_STREAM` from `companion`, `missing_image` and `missing_video` from `frame`, missing evidence such as `missing_mesh` from scan commands |
| 4 | `unsupported_format`, `mcap_image_unsupported`, `unsupported_recording` (an MCAP without `kumo.capture`), `unsupported_version` (manifest or `kumo.capture`), `unsupported_container` |
| 6 | `missing_manifest` (a folder without `manifest.json`), `invalid_manifest` (also a member that is a symbolic link or not a plain file name), `missing_package_file`, `missing_origin`, `invalid_metadata` (a `kumo.capture` clock other than `host_uptime_ns`), `invalid_container` with `container` and `file`, `invalid_sample` (also a negative event count) |
| 7 | `missing_reference` (interrupted H.264 sequence), `decode_failed`, `exact_frame_unavailable` |

### In code

`openRecording(input, { video: true, continuous: true })` returns an `OpenedContinuous` for a package or single MCAP and the earlier results for KUMO/1 and video. A single MCAP is an ordinary `Source`. A package is a `Directory`, `{ kind: 'directory', entry(name) }`, which resolves a file in the package by name or null. The CLI builds it from a folder and `asDirectory(files)` in `core/continuous.ts` builds it from dropped files keyed by name. `describeContinuous(opened, { index, timeNs })` with `index` null for a recording without images, `selectSensorTime`, `companionAt`, `companionAvailable`, `companionPayload`, `continuousOperations` and `continuousUnavailable` give the same results as the CLI. Without `continuous: true`, `openRecording` reads as before, so the viewer is unchanged.

## Inspecting outside Kumo

```sh
mcap doctor dist/continuous.kumoc/sensors.mcap
mcap doctor dist/continuous.mcap
mcap info dist/continuous.kumoc/sensors.mcap
mcap info dist/continuous.mcap
mcap list channels dist/continuous.kumoc/sensors.mcap
mcap list channels dist/continuous.mcap
mcap list metadata dist/continuous.mcap
mcap cat --format=ndjson --topics image dist/continuous.kumoc/sensors.mcap | head -n 3
mcap cat --format=ndjson --topics events dist/continuous.mcap
mcap cat --format=ndjson --topics mesh dist/continuous.mcap
mcap recover dist/continuous-interrupted.mcap -o /tmp/recovered.mcap
mcap doctor /tmp/recovered.mcap
ffprobe -v error -show_streams -count_packets dist/continuous.kumoc/video.mp4
```

## Draft storage decision for #6

Keep the package as the leading continuous format until we measure both writers separately on a phone. Its movie plays independently and remains useful if someone loses the sensor log. KUMO/1 stays the capture default pending the [share check](https://github.com/wlkr-si/kumo/issues/7). Existing scans still open directly.

### Repeat the comparison

Use a Mac with Node 22.6 or newer for TypeScript stripping, the [build tools](build.md) and `ffprobe` on PATH. Run from the repository root. The comparison leaves both originals intact. Both `compare` and single-MCAP frame extraction keep working files in private folders (mode 0700) under the system temporary directory. Set `TMPDIR` to a private location when handling sensitive material. The commands remove their working files on return and on SIGINT, SIGTERM or SIGHUP. SIGKILL and power loss bypass cleanup.

```sh
npm run build
npm run --silent compare -- dist/continuous.kumoc dist/continuous.mcap
npm run --silent compare -- dist/continuous-interrupted.kumoc dist/continuous-interrupted.mcap
./kumo describe dist/continuous.kumoc/video.mp4
./kumo inspect dist/office.kumo
```

The JSON reports member sizes and per-stream payload bytes. Package image bytes include the AVCC samples and the JSON index messages. Overhead covers everything outside the stream payloads, including the manifest and container indexes. Times are decimal strings in capture nanoseconds. Per-second rates divide by the image timeline span, including gaps. `observedHz` uses median spacing.

For synthetic inputs with matching creation times, the comparison pairs images by index over the common prefix. `--samples N` chooses reproducible pseudorandom indices without replacement until exhausted (default 10). Each seek measures a fresh `./kumo frame` process through PNG output. Hashing runs outside the timer. The median and nearest-rank p95 include process startup and file indexing, with no cache flush. For separate captures the report gives rates and skips cross-recording hash and timestamp comparisons. `writerMetrics` reads the `kumo.metrics/1` event or returns null when absent.

### One synthetic run

Both complete recordings held 120 images, 115 poses, 2 calibrations, 3 tracking states, 95 depth maps, 95 confidence maps, 3 mesh sections and 9 events. All 10 sampled PNG pairs matched byte for byte. Every package index timestamp matched the single MCAP log, and every MCAP log timestamp matched the protobuf timestamp. Movie ticks rounded by at most 498 ns. Both interrupted recordings returned 64 images with matching counts across all streams, 10 matching PNG pairs and at most 497 ns of movie rounding.

| Observation | Package | Single MCAP |
| --- | ---: | ---: |
| Complete bytes | 1,753,882 | 1,739,611 |
| Complete seek median / p95, ms | 220 / 236 | 205 / 218 |
| Interrupted bytes | 1,132,604 | 1,124,470 |
| Interrupted seek median / p95, ms | 217 / 220 | 201 / 204 |
| Images after SIGKILL at 25%, 50%, 75% of the complete timeline | 30, 59, 60 | 30, 30, 60 |
| Images retaining exact capture times | 30, 59, 60 | 30, 30, 60 |
| Depth maps at those stops | 30, 59, 60 | 30, 30, 60 |

`--cuts N` selects N evenly spaced capture times within the shared synthetic timeline (default 3). For each time, the comparison starts a fresh `.build/continuous` process per format. Each process reads the same compressed H.264 samples from the package movie without re-encoding, checks their movie ticks against the generator timeline and replays the original synthetic sensor sequence. Immediately after submitting all samples through the selected time, the process sends itself SIGKILL with the writer still open. It never calls `finish` or `preservePartial`. The comparison checks the termination signal, reads counts with `./kumo describe` and checks each recovered image timestamp against its source.

The 50% result comes from this fixture's extra keyframe immediately before the video gap. That keyframe flushed the preceding movie fragment while the single MCAP still held those images in an open chunk. With `--cuts 30`, recovered image counts tied at 26 of 30 points. The package recovered more images at 0.99, 1.97, 2.11 and 2.25 seconds.

The shorter fixture itself used `preservePartial`. Replaying it with SIGKILL at the same fractions recovered 0, 30 and 30 images in each format, all with exact timestamps. These are Mac process kills at sample boundaries. They do not measure phone crash loss during an in-flight write.

For separate phone captures, the comparison reads the supplied recordings directly. A partial input gets one recovery entry with counts and the number of images with exact timing available. Complete inputs have no recovery entry. No replay runs and `--cuts` has no effect.

**Package risk.** A transfer that splits the folder can lose exact timing and all sensor evidence. Open a surviving `video.mp4` directly as a clip with movie timing only. Kumo reports missing depth, pose and metric reference. AVFoundation decoded the first image and ffprobe identified MP4 with H.264 in both movies.

**Single MCAP risk.** One file keeps every stream together, but ordinary movie playback loses container support. AVFoundation refused both files. In this run ffprobe guessed raw H.264 with diagnostics on both files. A raw stream guess cannot establish MCAP timing. Use the MCAP tools above for external inspection.

Flipping one byte inside a finished MCAP chunk caused a CRC mismatch. Kumo refused the entire single MCAP. The same corruption in `sensors.mcap` caused Kumo to refuse the package, but `video.mp4` still opened on its own.

Switch the recommendation to single MCAP if Files or AirDrop separates the package, or if repeated phone runs show the package writer losing materially more images or depth under the same workload. The small synthetic size and seek differences alone do not settle the choice.

### Phone evidence pending

Run each writer separately on the same scene and duration. Publish aggregate numbers only.

| Phone observation | Package | Single MCAP |
| --- | --- | --- |
| Image and depth rates, drops, thermal changes | Pending | Pending |
| Per-stream writer calls, total and maximum ms | Pending | Pending |
| Queue peak items and bytes, image latency median and maximum ms | Pending | Pending |
| Bytes/s, seek median and p95, images and depth recovered after kill | Pending | Pending |
| One-item share, reopen and external playback | Pending | Pending |
