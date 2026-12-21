# KUMO/1

A recording begins with the seven ASCII bytes `KUMO/1\n`. It contains a sequence of records. Each starts with two little-endian unsigned 32-bit integers giving the JSON header length and payload length in bytes. Read exactly that many UTF-8 JSON bytes, then that many binary bytes. There is no padding or delimiter. Numeric payloads use little-endian order. Header fields are unordered.

| Header kind | Fields | Payload |
| --- | --- | --- |
| `info` | `source` is `arkit` or `synthetic`, plus `device`, ISO 8601 `created`, target `hz`, `coordinates` | Empty |
| `frame` | `time` in seconds from start, `width`, `height`, `imageWidth`, `imageHeight`, `intrinsics`, `pose`, `jpegBytes` | Depth, confidence, RGBA, JPEG |
| `mesh` | `vertices`, `faces`, `pose` | Positions, indices, classes |
| `end` | `reason`, `frames`, `meshes`, `skipped`, `elapsed` in seconds | Empty |

The first record is `info`. Complete recordings end with a matching `end` record. If a file ends during a record, ignore its incomplete tail and mark the capture partial. The reader validates lengths and counts. It does not search through corrupt bytes for what looks like another header. The capture writer limits a header to 64 KiB and a payload to 64 MiB.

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

The encoder is [Recording.swift](https://github.com/wlkr-si/kumo/blob/main/shared/Recording.swift). The reference reader is [capture.ts](https://github.com/wlkr-si/kumo/blob/main/core/capture.ts). The `offset` values in extracted frame manifests are absolute payload offsets into the original file.
