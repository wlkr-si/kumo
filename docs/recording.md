# KUMO/1

A recording begins with the seven ASCII bytes `KUMO/1\n`. It contains a sequence of records. Each starts with two little-endian unsigned 32-bit integers giving the JSON header length and payload length in bytes. Read exactly that many UTF-8 JSON bytes, then that many binary bytes. There is no padding or delimiter. Numeric payloads use little-endian order. Header fields are unordered.

| Header kind | Fields | Payload |
| --- | --- | --- |
| `info` | `source` is `arkit` or `synthetic`, plus `device`, ISO 8601 `created`, target `hz`, `coordinates` | Empty |
| `frame` | `time` in seconds from start, `width`, `height`, `imageWidth`, `imageHeight`, `intrinsics`, `pose`, `jpegBytes` | Depth, confidence, RGBA, JPEG |
| `mesh` | `vertices`, `faces`, `pose` | Positions, indices, classes |
| `end` | `reason`, `frames`, `meshes`, `skipped`, `elapsed` in seconds | Empty |

The first record is `info`. Complete recordings end with a matching `end` record. If a file ends during a record, ignore its incomplete tail and mark the capture partial. The reader validates lengths and counts. It does not search through corrupt bytes for what looks like another header. The capture writer limits a header to 64 KiB and a payload to 64 MiB.

## Reading a recording

Run `./kumo describe dist/office.kumo --frame 4` to inspect the synchronized samples at 0.8 seconds, or `--time 0.8` to select by time. Without `--frame` or `--time`, `operations` covers the recording and `samples` is null. Ordinary MP4 and MOV clips use the same description, as explained in [video](video.md). The viewer exposes the same description for its current frame through the read-only snapshot `window.kumo.description`. A failed open leaves the previous recording visible and sets `window.kumo.error` until the next successful open.

In the shared core, `const { index, ...recording } = await openRecording(source)` separates the validated v1 index from the public description. Pass `{ ...index, source }` to existing scan operations. Use `describeRecording(recording, frame)` for the CLI and viewer result, or `operationAvailability(recording, frame)` for just the decisions.

- `recordingId` uses SHA-256 over the UTF-8 JSON array `["KUMO/1", source, device, created, hz, coordinates]` from the info record. Renaming or truncating a file preserves the ID. Recordings with identical metadata share an ID. It cannot verify payload integrity.
- `sampleReference(recording, streamId, index)` returns the recording ID, stream ID, zero-based index, time and `sampleId` (`recordingId/streamId/index`). `span` is the range `--time` accepts. The last frame lasts 1/hz. Time selection and gap reporting are described in [video](video.md#selecting-by-time). The six frame streams share `frameTimes` in seconds from the start. Their intervals include the first and last actual sample times and may contain gaps. Mesh references use the section index with null time, time base and interval.
- A matching end record gives `complete` status even if capture stopped early. For `partial` recordings, `trailingBytes` counts the ignored tail. Missing evidence and unknown external clock alignment appear in `issues`. If a payload runs past the end of the file, the reader keeps all earlier complete samples. A contradictory length gives `invalid_record_length`. Other errors in the cut record’s complete header retain their own codes, such as `invalid_frame` for an out-of-order timestamp. A consistent but incomplete record gives `missing_end`. If no samples can be recovered or the reader encounters a fatal error, `describe` writes `{"error":{"kind","code","message"}}` to stdout and exits with status 6. See the [exit codes](video.md#errors).
- An unavailable operation includes a stable `reason` such as `missing_mesh`. Mesh export always refers to the recording's final sections. Metric length refers to measurements from depth pixels. Availability checks stream prerequisites. Pixel validity, image decoding and geometry filters still depend on the chosen data.

## Frame

Let `N = width × height`. Images are packed by row in the camera’s native orientation, with x right and y down. A portrait viewfinder rotates and crops the image for display. Apply no display transform to the stored data.

| Byte offset | Content |
| --- | --- |
| 0 | N Float32 axial depths in metres from ARKit scene depth. Reject nonfinite and nonpositive values. |
| 4N | N unsigned bytes of confidence. 0 is low, 1 medium and 2 high. |
| 5N | N sRGB RGBA8 pixels sampled to the depth grid. |
| 9N | One JPEG of `jpegBytes` bytes at `imageWidth × imageHeight`. |

These are processed ARKit observations. The app records `sceneDepth` without requesting temporal smoothing. A keyframe stores all fields from the same ARFrame. Gaps are possible when tracking or depth is unavailable or the writer is busy.

`intrinsics` contains `[fx, fy, cx, cy]` in full-image pixels. `pose` contains a 4 × 4 camera-to-world transform as 16 column-major numbers. Translation is at indices 12–14. World units are metres, Y points up and the camera looks down local negative Z. With integer depth pixel coordinates `x, y` and depth `d`, use the following calculation.

```text
u = x * imageWidth / width
v = y * imageHeight / height
camera = [(u - cx) * d / fx, (cy - v) * d / fy, -d, 1]
world = pose × camera
```

## Mesh

Each record stores one final mesh anchor. For V vertices and F triangles, read 3V Float32 values in XYZ order, then 3F unsigned 32-bit vertex indices, then F unsigned bytes of classification. Indices are zero-based within this anchor. Multiply each vertex by the anchor’s own column-major `pose` to place it in the recording’s world frame.

Classes in order from zero are `unknown`, `wall`, `floor`, `ceiling`, `table`, `seat`, `window` and `door`. Treat unrecognized labels as unknown. The final mesh and the depth observations are independent representations and may cover different surfaces.

The encoder is [Recording.swift](https://github.com/wlkr-si/kumo/blob/main/shared/Recording.swift). The reference reader is [capture.ts](https://github.com/wlkr-si/kumo/blob/main/core/capture.ts). The `offset` values in extracted frame manifests are absolute payload offsets into the original file. For the experimental continuous video and MCAP capture formats, see [continuous capture](continuous.md).
