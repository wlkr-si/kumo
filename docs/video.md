# Ordinary video

Kumo reads H.264 clips in MP4 and QuickTime (MOV) containers through the same reader as KUMO/1 scans. It detects the input from its content, never from the file name, and only reads the original file. A clip gives images and their presentation times. It has no depth, scale, pose, camera calibration, mesh or verified wall clock, so those appear as `missing` issues and are never synthesized.

```sh
./kumo describe dist/clip.mp4
./kumo describe dist/clip.mp4 --time 0.9
out=$(mktemp -d)
./kumo frame dist/clip.mp4 "$out/frame.png" --time 0.9
./kumo frame dist/office.kumo "$out/frame.jpg" --time 1.7
```

## Description

`describe` returns the same shape for both inputs. For a clip, `format` is `MP4` or `MOV`, `version` is null and there is one `image` stream from the first video track.

- `recordingId` is `video-` followed by SHA-256 over the track's codec, timescale, coded size, rotation, edit list, decoder configuration and each sample's decode time, presentation time, duration, size and sync flag. Renaming or copying the file keeps the ID. Moving the same encoded samples between progressive and fragmented layouts keeps the ID when all those fields match. The numbered clips are separate encodes with different keyframes and edit lists, so their IDs differ. It does not hash the sample bytes, so it cannot verify payload integrity.
- `encoding` is the sample entry fourcc such as `avc1`. `timeBase` is `1/timescale` of the track and `timescale` repeats it as a number.
- `frameTimes` lists presentation times in seconds in presentation order. Frame indexes and sample IDs count in that order from zero. `interval` gives the first and last presentation times.
- `orientation.rotation` is the clockwise quarter turn in degrees that the track transform applies to the coded image to display it upright, or null for any other transform. `orientation.width` and `height` give the upright size. ffprobe reports the same display matrix as counterclockwise degrees, so a clip that Kumo reads as 270 shows 90 in ffprobe.
- `durations` gives the media, track (after the edit list) and movie durations in seconds.
- `span` is the range accepted by `--time`: from the first sample's time up to, but not including, the end of the last sample. For a KUMO scan, the last frame lasts 1/hz.
- A codec other than `avc1` or `avc3` adds an `unsupported_codec` issue and makes `operations.image` unavailable with that reason. The description and time selection still work.
- `operations.metricLength` and `pointCloud` report `missing_metric_reference`. Measuring needs depth from a scan of the same place or an independent known length.

## Fragmented video and recovery

A self-contained fragmented MP4 has an initial `moov` with `mvex` and track defaults, followed by movie fragments (`moof`) and media data (`mdat`). Kumo combines any initial samples with the fragment runs, applies track edits and reads sync flags for decoding. It follows decode times and signed version 1 composition offsets across fragment boundaries. Optional seek indexes (`sidx` and `mfra`) are skipped. The movie duration uses `mehd` when available in a complete file. Time selection always uses the available samples.

```sh
./kumo describe dist/clip-fragmented.mp4 --time 0.9
./kumo describe dist/clip-fragmented-cut.mp4
./kumo describe dist/clip-fragmented-cut.mp4 --time 2.1
```

The first command selects frame 23. The cut copy reports `status: "partial"`, 47 complete images and a `truncated_fragment` issue. Its span ends at 2.1 s, so the last command returns `out_of_range`. A cut through metadata discards the unfinished box. When the run table is complete, Kumo retains every whole sample in a short final payload. `trailingBytes` counts bytes present but ignored, including an unusable fragment header when no sample from it survived. A cut between samples can leave zero trailing bytes. A clean stop between whole fragments can be indistinguishable from a complete movie. Exact frame extraction still depends on the decoder accepting the surviving file.

Try `./kumo describe dist/clip-interrupted.mp4 --time 1` to select frame 30 of 75 after an interrupted AVAssetWriter recording. The URL writer stores media before the fragment table that identifies the samples. Kumo counts a final unreferenced `mdat` box, including its header, in `trailingBytes`. When the last edit ends at the end of the initial samples and later fragments extend beyond an absent or shorter `mehd` duration, Kumo extends that edit for presentation and reports `partial` with `incomplete_edit_list`. The original edit list stays in the recording ID. A shorter intentional trim within the initial samples still applies.

If only the initialization segment survives, a fragmented clip reports `partial`, zero images and a null span. When the initial table precedes a cut media box, complete samples in that box are also recoverable. The reader caps fragment samples, media boxes and fragment boxes at two million each. It scans up to 10,000 other top-level boxes plus one per movie fragment. If it reaches that limit after indexing usable media, it reports `partial` with `box_scan_limit` and counts the unscanned tail in `trailingBytes`. Without usable media it reports a container limit error.

Use a single file with initialization metadata and media together. `unsupported_fragmented` covers fragments without `mvex` in their movie metadata, repeated or decreasing sequence numbers, encrypted runs marked by `senc`, and unrecognized fragment field versions or flags. A file missing the entire `moov` returns `truncated_container`. Invalid offsets, inconsistent tables and malformed fields inside complete boxes remain errors.

## Selecting by time

One function in `core/select.ts` selects samples for both inputs. Each sample is shown from its presentation time until the next sample starts. Video uses integer ticks of the track timescale. A requested time is read as an exact decimal, so `1.3333125` at timescale 24000 is exactly 31999.5 ticks. It is rounded to the nearest tick with integer arithmetic, halves rounding up, and the rounded time is checked against the span and boundaries. A request less than half a tick before zero therefore selects the first frame. Programmatic callers may pass a number, which is read through its shortest round-trip decimal (`String(n)`). KUMO uses the recorded seconds and compares the request as the nearest double, the same way the file's JSON times are read. `requestTime(time, scale)` in `core/select.ts` does this conversion for both inputs, and `selectTime` uses it.

- A time exactly on a boundary selects the later sample. Of samples sharing a timestamp, the last one in presentation order wins.
- The last sample ends after its container duration for video or 1/hz for KUMO. A time at or after that end, or before the first sample, gives `out_of_range` with the available span.
- A gap is time no sample covers. For video, this means a hole between one sample's end and the next sample's start. A sample held for more than 1.5 times the typical step also counts. The typical step is 1/hz for KUMO and the median sample duration for video. The gap starts one typical step after the held sample. A time inside a gap selects the preceding sample. `gap` then reports its `start` and `end` in seconds, plus `distance`, the reported requested time minus the selected sample's time in seconds, rounded to the nanosecond.

The selection has `requested`, `actual`, `sampleId` (`recordingId/streamId/index`), `sample`, the presented `interval` and `gap`. For video, `ticks` repeats the requested time, actual time and interval in track ticks. In the generated clips, frame 23 at 0.8 s is held until 1.3 s, so `--time 0.9` selects frame 23 and reports a gap from 0.8333 s to 1.3 s.

## Saving a frame

`./kumo frame FILE NEW_IMAGE --time S` writes the selected image to a new path. A KUMO scan writes its stored JPEG unchanged, in the camera's native orientation. A clip goes to `dist/kumo-frame` with `--type mp4` or `--type mov` from the detected container, so a renamed file or one without an extension decodes the same way. The helper decodes the frame presented at exactly the selected sample's tick time with AVFoundation and writes an upright PNG. The result repeats the selection and adds `image` and the operations available for that sample. The CLI refuses an unsupported codec before it starts the decoder.

## Errors

Structured reasons print `{"error":{"kind","code","message"}}` on stdout, sometimes with more fields, and nothing else.

| Exit | Codes |
| --- | --- |
| 1 | An operation the evidence cannot support, such as `missing_metric_reference` for `measure`, `inspect`, `quality` or `points` on a clip, `missing_mesh` for `mesh` and `missing_depth` for `extract` |
| 2 | `invalid_argument`, `output_exists` |
| 3 | `out_of_range`, `frame_out_of_range` |
| 4 | `unsupported_codec`, `unsupported_edit_list`, `unsupported_fragmented` |
| 5 | `missing_decoder` |
| 6 | `truncated_container`, `invalid_container`, `no_video_track`, `missing_samples` and KUMO/1 reader errors such as `invalid_magic` |
| 7 | `decode_failed`, `exact_frame_unavailable` |
| 8 | `input_not_found`, `input_unreadable` (a FIFO or unreadable file; a folder is read as a [continuous package](continuous.md#reading-in-kumo)), `output_unwritable` (a missing or read-only output folder), `file_error` |

For container errors, `container` gives the demuxer code and byte offset. File errors never repeat the path you gave. `describe` and `frame` also return `invalid_argument` for a missing option value or a non-integer `--frame`. A negative value may follow `--time` or `--frame` with a space or `=`. The legacy scan commands keep their previous output and errors for KUMO/1 input.

## In the viewer

The offline viewer opens a clip the same way as a scan. Choose **Open file** or drop an MP4, MOV or KUMO file onto the page. It reads the file with `openRecording(source, { video: true })` and selects with the same `selectTime`. Drag the timeline, open **Details** and type seconds into the **Selection** field, or use the arrow keys to step one frame. The viewer shows the image, the recording ID, the sample, the requested time, the time the sample is shown from and any gap. A clip frame is decoded with WebCodecs and drawn upright using `orientation.rotation`. A scan shows its stored JPEG. **Save frame** writes the same image as `./kumo frame`. Measuring a clip shows the `missing_metric_reference` reason instead of a number. Opening another file clears the previous selection, measurement points and picks.

An agent can do the same without clicks through the read-only `window.kumo`. Calls never throw. A failure resolves to `{ "error": { "kind", "code", "message" } }`, sometimes with more fields. A result has `error` only when that call failed, while `window.kumo.error` keeps the last failed open until the next one works.

| Field or call | Returns |
| --- | --- |
| `file`, `description`, `error` | The open file, `describe` output for the selected sample and the last open failure |
| `selection`, `requestedTime`, `selectionError` | The `selection` object from `describe --time`, the time exactly as it was requested, and the last refused request such as `out_of_range` |
| `image` | `status` plus `format`, `width`, `height`, `rotation` and `transformApplied` as in `./kumo frame`, or an `error` such as `unsupported_codec` or `image_undecodable` |
| `measurement`, `picked` | The last measurement result or refusal, and points picked on the scene in metres |
| `await kumo.select(time)` | Selects a time given as a number or decimal string and resolves after its image is ready. A request replaced by a newer selection or file resolves to `superseded` with its own `sampleId` |
| `await kumo.measure({ a, b, known })` | `a` and `b` are `[frame, x, y]` in the depth grid. A scan returns the same JSON as `./kumo measure`. A clip returns the same refusal as the CLI. A point without depth gives `missing_depth` and one off the grid gives `outside_depth_grid`, and either clears the previous length |
| `await kumo.pixels([[x, y], …])` | RGBA of the shown image at upright pixel positions, `null` for a position outside it |
| `await kumo.open(blob, name)`, `await kumo.openSample()` | Opens a file or the built-in synthetic office and returns the new state once its room is built |

The panel, the timeline and the stage caption number frames from zero, so `#23` is sample `…/image/23` in `./kumo describe`. [Rooms in 3D](view.md) lists the calls for the camera, the height shown and size answers. For a scan, the legacy `./kumo measure` keeps its earlier failure output, `{"error":"No depth at this pixel."}` on stderr with exit 1, while the viewer adds the code.

## Same frame from both clients

From a fresh checkout on a Mac:

```sh
npm ci
npm run build
out=$(mktemp -d)
./kumo describe dist/clip.mp4 --time 0.9
./kumo frame dist/clip.mp4 "$out/clip.png" --time 0.9
./kumo measure dist/clip.mp4 --a 0,1,1 --b 0,2,2
./kumo frame dist/office.kumo "$out/office.jpg" --time 1.7
./kumo viewer
```

The clip request selects `…/image/23`, shown from 0.8 s, with a gap from 0.8333 s to 1.3 s. `measure` exits 1 with `missing_metric_reference`. Open the path printed by `./kumo viewer` in a browser, choose **Open file**, pick `dist/clip.mp4`, open **Details** and type `0.9` into the Selection field. The viewer shows frame 23, the same sample ID and the same gap. Its background matches `clip.json` and the PNG in `$out`. **Measure** shows the same code and message. Then open `dist/office.kumo` and type `1.7`. The sample is `…/image/8`, and **Save frame** gives a JPEG identical to `$out/office.jpg`.

From the browser console, the same checks are:

```js
await kumo.select('0.9')
kumo.selection.sampleId
await kumo.pixels([[8, 8]])
await kumo.measure({ a: [0, 1, 1], b: [0, 2, 2] })
```

## In code

`openRecording(source)` accepts KUMO/1 only and refuses a clip with `video_not_supported_here`. `openRecording(source, { video: true })` returns either `{ format: 'KUMO', index, timeline }` or `{ format: 'MP4' | 'MOV', video, timeline }` with the public description fields. Pass `timeline` to `selectTime(timeline, seconds)`. `describeRecording` and `operationAvailability` accept both. `unavailableFor(recording, 'measure')` gives the refusal both clients show for an operation the evidence cannot support, and `pickPoint` and `lengthReport` in `core/measure.ts` compute a scan length for both.
