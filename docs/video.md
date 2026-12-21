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

- `recordingId` is `video-` followed by SHA-256 over the track's codec, timescale, coded size, rotation, edit list, decoder configuration and each sample's decode time, presentation time, duration, size and sync flag. Renaming or copying the file keeps the ID. Moving the same encoded samples into another container keeps it too. It does not hash the sample bytes, so it cannot verify payload integrity.
- `encoding` is the sample entry fourcc such as `avc1`. `timeBase` is `1/timescale` of the track and `timescale` repeats it as a number.
- `frameTimes` lists presentation times in seconds in presentation order. Frame indexes and sample IDs count in that order from zero. `interval` gives the first and last presentation times.
- `orientation.rotation` is the clockwise quarter turn in degrees that the track transform applies to the coded image to display it upright, or null for any other transform. `orientation.width` and `height` give the upright size. ffprobe reports the same display matrix as counterclockwise degrees, so a clip that Kumo reads as 270 shows 90 in ffprobe.
- `durations` gives the media, track (after the edit list) and movie durations in seconds.
- `span` is the range accepted by `--time`: from the first sample's time up to, but not including, the end of the last sample. For a KUMO scan, the last frame lasts 1/hz.
- A codec other than `avc1` or `avc3` adds an `unsupported_codec` issue and makes `operations.image` unavailable with that reason. The description and time selection still work.
- `operations.metricLength` and `pointCloud` report `missing_metric_reference`. Measuring needs depth from a scan of the same place or an independent known length.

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
| 8 | `input_not_found`, `input_unreadable` (a directory, FIFO or unreadable file), `output_unwritable` (a missing or read-only output folder), `file_error` |

For container errors, `container` gives the demuxer code and byte offset. File errors never repeat the path you gave. `describe` and `frame` also return `invalid_argument` for a missing option value or a non-integer `--frame`. A negative value may follow `--time` or `--frame` with a space or `=`. The legacy scan commands keep their previous output and errors for KUMO/1 input.

## In code

`openRecording(source)` accepts KUMO/1 only and refuses a clip with `video_not_supported_here`, so the viewer keeps working unchanged. `openRecording(source, { video: true })` returns either `{ format: 'KUMO', index, timeline }` or `{ format: 'MP4' | 'MOV', video, timeline }` with the public description fields. Pass `timeline` to `selectTime(timeline, seconds)`. `describeRecording` and `operationAvailability` accept both.
