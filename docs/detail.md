# Inspect a small area in 3D

Pick a spot in an upright photo from a KUMO/1 recording. Kumo builds a local surface in metres and paints it with the best available camera pictures. Use a [room view](view.md) or a [home](home.md) for context. Use this view to inspect a shelf, a desktop or the back of a router.

Try the generated office after [building](build.md). Choose new output paths.

```sh
./kumo detail dist/office.kumo desk.glb --pixel 9,79,45 --radius 1.75 \
  --picture desk.png --page desk.html --probe 626,391 --probe 0,0 --json
```

Open `desk.html` offline in a browser with WebGL 2. Drag to orbit, pinch or scroll to zoom, and select a point to see its source. With the canvas focused, use the arrows, +, − and Enter. **Reset** restores the opening angle. **Save GLB** exports the embedded model.

| View | What to look for |
| --- | --- |
| Model | The reconstructed shape with camera colour. Grey means no matching photo. Empty space may be unobserved. |
| Shape | The same surface without the photos. A line visible only in Model might be a cable lying on a desk, a reflection or a printed mark. |
| Support | Mint vertices have at least two agreeing depth frames. Grey vertices have fewer. Orange takes priority wherever a frame saw through the surface. Colours blend between vertices. |
| Photo | The full original frame. The page starts with your requested photo even when other pictures supplied all the colour. The small copy marks the pixel. Click the large photo to zoom and press Escape to return. |

**Keep the outputs private.** The page embeds full original camera pictures, including areas outside the selected radius. The GLB includes cropped, masked textures, frame references, camera calibration and poses. Neither is a redaction tool. The MCP preview goes to the connected app. The model and page are local files.

## For an agent

Start from a frame and a full-resolution upright photo pixel, with the top left at `0,0`. The radius in metres defaults to 1.5 and can range from 0.2 to 3. The three CLI outputs are optional. With no paths the command returns the facts and any requested probes.

Call `build_detail` over [MCP](connect.md) with a room name or ID from your library.

```json
{
  "room": "office",
  "pixel": { "frame": 9, "x": 79, "y": 45 },
  "radiusMetres": 1.75,
  "probes": [[626, 391], [0, 0]],
  "page": true
}
```

The tool returns a rendered preview, a GLB path, the requested page path and structured evidence. A second angle takes `eye` and `target` together as triples in the recording frame, Y up. The vertical `fov` is in degrees. CLI equivalents are `--eye X,Y,Z --target X,Y,Z --fov DEG`. The GLB retains its default camera in `extras.kumo.camera`. The preview and page use the requested angle. The server can reuse the most recent selection for an unchanged open scan while memory permits. See `cost.reused`. A new process can reconstruct it from the recording.

- Check `anchor.check.status` first. It compares the first visible triangle through the requested photo pixel with the local depth reading. A `missing` surface has no difference. Otherwise `differenceMetres` is model depth minus recorded depth along the camera axis. Positive means `farther`, negative means `nearer`, and a difference smaller in magnitude than `toleranceMetres` means `agrees`. Even agreement covers just one ray and the starting depth can contribute to the model. Inspect `anchor.edge`, `anchor.weak` and another frame before trusting small details.
- `anchor.photo` gives the starting camera's time, pose, calibration, stored dimensions and clockwise turn to upright. Compare this image with the surface if the model seems to show a wall behind the object you picked.
- `view.probes` samples up to 100 pixels of the **1120 × 840 preview**. A miss returns `point: null`. On a hit, `position` is a reconstructed point. The range of supporting counts and the highest conflicting count refer to the triangle's three vertices.
- `point.photo` identifies the original frame, time in seconds, upright pixel and picture size. Pass that frame to `look_closer` and crop around the pixel. An unpainted point has no photo. In the example the first probe points to frame 9 and the second misses.
- `frames` lists the depth inputs. `sources` lists the photos, their poses, intrinsics and texture crops in stored image coordinates. The GLB carries this result in `extras.kumo`, the source on each painted material and the two counts in the vertex attribute `_KUMO_VIEWS`. The selection ID identifies a recording, centre pixel, radius and algorithm version. Compare file contents to tell exports apart.
- An offline page exposes `window.kumo.list()`, `snapshot()`, `setCamera({eye, target, fov})`, `save()` and the asynchronous `select({look, frame, enlarged})`, `pick(x, y)`, `clear()` and `reset()`. Each selection field is optional. Choose `colour`, `shape`, `support` or `photo`. Use canvas CSS coordinates from the top left for picking. Read `snapshot().width` and `height` first. The page and the preview can differ at triangle edges. Check `error.code` on refusals.

## What the scan supports

Kumo uses up to 112 nearby depth frames from one continuous part of the recording, within 20 seconds of the selection on either side. It stops when tracking breaks or nearby views strongly contradict the centre view. See `stoppedAt` and `notes`. After a gap in usable frames longer than both two seconds and three nominal frame intervals, observations farther along the camera path carry less weight in the reconstruction. `otherVisits` lists those frames and their weights. The weight halves at two metres of travel. Support and conflict counts still count individual frames.

Up to 16 original pictures supply the colour. Kumo adjusts colour near seams and extends edge colours inside each texture so shrinking the view introduces fewer dark lines. It leaves holes in the geometry open. A weak reading can guide colour where other frames support the shape. It cannot create geometry by itself.

`surface.cellMetres` is grid spacing. It does not establish accuracy. Reflections, occlusion, motion and tracking drift can produce ghost edges or missing pieces. A hidden cable, an open port or an exact clearance needs separate evidence. Use the recording for measurements and check fit with an independent physical measurement.

For an example of an incomplete model, repeat the generated office command with `--pixel 9,80,60` and new paths. The starting photo has depth there but `anchor.check.status` is `missing`. The nearby desk still reconstructs.

A centre with no depth or only weak depth returns `missing_depth` or `weak_depth`. Choose another pixel on the same object. `few_views`, `missing_surface` and `missing_texture` mean the selection lacks usable observations. Try a different frame or a wider radius. `empty_view` means the requested angle shows no front-facing surface. Omit the camera to start again.
