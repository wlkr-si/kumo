# Inspect a room or a close-up in 3D

Pick a spot in an upright photo from a KUMO/1 recording. Kumo builds a local surface in metres and paints it with camera pictures. Start with the area around the camera to see how things sit together. Use a close-up around the point for a shelf, a desktop or the back of a router. Use a [home](home.md) for the relationship between recordings.

Try the generated office after [building](build.md). Choose new output paths.

```sh
./kumo detail dist/office.kumo desk.glb --pixel 9,79,45 --radius 1.75 \
  --picture desk.png --page desk.html --probe 626,391 --probe 0,0 --json
```

Use the same pixel to see the surrounding space.

```sh
./kumo detail dist/office.kumo room.glb --pixel 9,79,45 --scope room --radius 4.5 \
  --picture room.png --page room.html --probe 560,420 --json
```

Open `desk.html` or `room.html` offline in a browser with WebGL 2. Drag to orbit, pinch or scroll to zoom, and select a point to see its source. With the canvas focused, use the arrows, +, − and Enter. In a room view, **Face the starting point** puts the 3D camera where the recorder was and aims at the selected surface. Use **Photo** to check the original. The model has a different lens and can have gaps. **Reset** restores the opening angle. **Save GLB** exports the embedded model.

If part of the recording reaches into another space, a room model can open with **Nearby** selected. Switch to **All surfaces** to see what was hidden from the same angle. Choose **Fit view** to frame the active surfaces. **Reset** goes back to the opening view. The saved GLB always includes the whole reconstruction.

The opening view favours surfaces close to the selection that the starting camera saw. It checks a small patch around the point as well as the point itself. An obstruction or a gap can still hide the selection. Use **Face the starting point** and compare with **Photo**.

| View | What to look for |
| --- | --- |
| Model | The reconstructed shape with camera colour. Grey means no matching photo. Empty space may be unobserved. |
| Shape | The same surface without the photos. A line visible only in Model might be a cable lying on a desk, a reflection or a printed mark. |
| Support | Mint vertices have at least two agreeing depth frames. Grey vertices have fewer. Violet means only adjusted views support a vertex. Orange takes priority wherever a frame saw through the surface. Colours blend between vertices. |
| Photo | The full original frame. The page starts with your requested photo even when other pictures supplied all the colour. The small copy marks the pixel. Click the large photo to zoom and press Escape to return. |

**Keep the outputs private.** The page embeds full original camera pictures, including areas outside the selected radius. The GLB includes cropped, masked textures, frame references, camera calibration and poses. Neither is a redaction tool. The MCP preview goes to the connected app. The model and page are local files.

## Check the same point in a close-up

A home model can look through a desk edge or show a cabinet open at a time when it was closed. Run a [home check](model.md#check-the-model-against-reserved-views). Add `--close-up` or set `closeUp: true` to [compare both models in one picture](model.md#compare-a-close-up-at-the-mark). At a point with usable depth, pass `shown.sample.measured.buildDetail` directly to `build_detail`. Add `page: true` to open the close-up offline. With the CLI, take the original recording and the returned `pixel` and add `--hold-out`.

Try a point in a generated walk with fresh output paths.

```sh
.build/fixture office-walk walk.kumo
./kumo detail walk.kumo checked.glb --pixel 9,80,90 --hold-out \
  --picture checked.png --page checked.html --probe 560,420 --json
```

Kumo keeps the selected camera pose and calibration. It leaves that frame and all frames reserved by the home out of the shape and colour. The selected photo stays on the page for comparison. The opening model view aims at the chosen ray. Its field of view can differ from the photo.

Kumo takes up to 32 connected frames within two seconds on either side, favouring those closest in time. It projects their depths into the selected camera, keeps the closest reading within 1.5 depth cells in each of up to nine views, and uses the median projected depth to locate the crop. It stops at conflicting views. See `anchor.centreFrom` for the readings that placed the crop and `timeWeights` for each contributing frame's time weight. The local radius can cut off distant surfaces.

- Match `anchor.depthId` to `shown.sample.measured.id`. Compare `anchor.check.depthMetres` and `shown.sample.modelDepthMetres` with the same `anchor.depthMetres`. The depths use the camera axis. World positions use different coordinate systems in the two models.
- Compare `anchor.patch` with `shown.sample.patch`. Both use a 33 by 33 square on the sampled depth grid, clipped at its borders. Match the bounds, stride (`step`) and number checked before comparing counts. A missing surface counts as a miss. A cell without reliable depth goes in `noDepth`. Look at both directions of differences over 8 cm, even if more readings fall within 3 cm.
- `no_check_depth` means the marked cell lacks reliable depth. Kumo does not move the mark to a better cell. `few_views` means fewer than three consistent views support the ray. Pick another point or omit `--hold-out` for an ordinary reconstruction. This check is only available for close-ups.

Both models share a recording and can share tracking errors. Agreement within 3 cm is a comparison with the sensor. Verify a tight fit with independent measurements.

## Fill in a room from a second walk

When a wall or the far side of a desk is missing, try a recording that sees it from another direction. Pick the starting pixel in the **first** walk. Kumo keeps the first walk's coordinates, in metres with Y up, and checks the second one near that camera. Neither recording nor a saved home changes.

```sh
./kumo detail dist/home-1.kumo pair.glb --scope room --pixel 9,79,45 --radius 4 \
  --with dist/home-2.kumo --surfaces all --picture pair.png --page pair.html --probe 560,420 --json
```

With `build_detail`, add `"scope": "room"` and set `withRoom` to the second name or ID from `list_rooms`. Use `surfaces: "all"` to include the parts beyond the nearby view. To compare the same view with the first walk alone, omit the second recording and reuse the camera and probe pixels. `cost.alignmentReused` describes the automatic join. `cost.reused` describes the entire model.

In **Support**, blue means only the second walk supports that corner. Orange still marks a conflict. Select a point to see the depth counts from each walk. The selected photo can come from either walk. Check the name in the frame menu before using a timestamp. The recordings have separate clocks.

- `recordingId` and `frames` identify the first walk. `companion.recordingId` and `companion.frames` identify the second. `surface.byRecording` counts vertices seen only by the first, only by the second or by both. `conflicting` counts vertices where one walk sees through a surface supported by the other and can overlap any of those counts.
- At a probe, `point.position` stays in the first walk. Under `point.observations`, `primary` and `companion` give the count ranges and the recording IDs. `supportingFrames` and `conflictingFrames` give examples from the three corners. Each corner contributes the closest depth relative to tolerance and the largest clear gap, if available. Use the counts for totals. `recorded` and `adjusted` split only the first walk when it crosses a tracking break.
- Pass **both** `point.photo.recordingId` and `point.photo.frame` to the next photo request as `room` and `frame`. In the page, call `await window.kumo.select({look: 'photo', recordingId, frame})`. If the same frame number appears twice, omitting the ID returns `ambiguous_frame`. The page includes the starting picture and the photos that supplied colour. A depth example may require opening the original recording.

### How Kumo checks the placement

The [automatic join](align.md) supplies an initial placement. Kumo divides the second walk into short stretches without crossing a tracking break. For each stretch it fits depth surfaces to the first walk by rotating around gravity and translating. Nearby frames can help constrain the fit. Separate views check agreement within 4 cm along the surface normal and look for unobstructed lines of sight through the proposed surface in both directions. At least two views from each side must support the placement. A stretch can keep its starting placement if that passes and the fit offers no clear gain.

`companion.training` and `validation` are first-walk frames for the local fit and check. The initial automatic join and the model can also use those frames. For each accepted stretch, `companion.sections[]` lists second-walk `fit`, nearby `context`, separate `check` and contributing `frames`. Compare `initial` and `verified`. Left-multiply each contributing camera pose by the section's column-major `transform` to place it in the model. The overall `companion.transform` is only the starting join. When available, `localTransform` is a more specific starting estimate. `rejected` records the skipped fits.

If the walks overlap elsewhere but the room cannot be checked, `unconfirmed_room` asks for another area or a single walk. An unrelated pair can fail earlier with `no_overlap`. Use two different recordings and keep generated examples separate from camera recordings. A confirmed placement is still an estimate. Look at the originals for changes between visits.

In a paired GLB, `_KUMO_OTHER` stores the second walk's agreeing and conflicting counts within `_KUMO_VIEWS`. The four lanes of `_KUMO_EXAMPLES` give one-based positions in the corresponding frame lists, in order of first agreement, first conflict, second agreement and second conflict. Zero means no example. Material metadata keeps the actual recording ID and frame number.

## Find another camera angle

When a surface looks wrong or a cable disappears, look for another **recorded** view. Pick a distinctive corner or label in the upright photo. Use the full photo coordinates even if you found it in a crop.

```sh
./kumo angles dist/office.kumo angles.png --pixel 9,79,45 --json
./kumo angles "office" comparison.svg --pixel 9,79,45 --in "second pass" --json
```

The first command works on the generated office. It shows two tentative views. In the second command, substitute two overlapping scans and a pixel from the first one. Omit the output path for data alone. Keep the comparisons private. They contain original photo crops.

Over [MCP](connect.md), call `find_angles` with `room` and `pixel` as below. Add `inRoom` to search a second recording. Without it, the search stays within the continuous stretch of the first recording. With it, Kumo needs a successful [alignment](align.md). A local comparison applies only to a point inside its checked region and frame ranges. The search does not change a saved placement.

1. Compare the starting photo with up to three suggestions. A ring marks the selected region. `scale` compares pixels per metre at the two depths. Motion blur and viewing angle can still hide details.
2. Pass a view’s `lookCloser` to `look_closer` for a larger crop. Check the surrounding objects. An orange ring means `tentative`. See `cautions` for weak or repetitive patterns, mismatched surroundings, depth edges or too few supporting views. `different_locations` means the point lies over 12 cm from a stronger or better-ranked match. Check for similar objects and tracking shifts.
3. If the subject checks out, pass the view’s `buildDetail` to `build_detail`. This starts a new model at the suggested pixel in that recording. The suggestion is `null` for tentative matches. Always check the returned surface and photos.

`ray.recordedDepthMetres` is the starting reading. If several nearby frames favour another depth, `ray.shifted` is true and `searchDepthMetres` guides just this search. The support lists exclude the starting frame. `views[].match.support` lists other camera positions that found a similar point in the target recording. Frames can share the same tracking error. These scores do not establish identity or dimensions.

`no_other_view` means no candidate passed inspection. The search considers up to 160 nearby views with a compatible camera angle. A plain surface, an obstruction or a turn away from the subject may leave no match. An object can still be there. Choose a more distinctive point or use the original photo.

## For an agent

Start from a frame and a full-resolution upright photo pixel, with the top left at `0,0`. In the default `detail` scope, the radius is 1.5 m around the selected point. With `--scope room`, it is 3 m around the camera. Both start at a minimum of 0.2 m. The maximum is 3 m for a close-up and 4.5 m for a room. Larger radii have coarser grid spacing. The point must be inside the radius. A room view can miss part of a room or show adjacent spaces. The three CLI outputs are optional. With no paths the command returns the facts and any requested probes.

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

To see more of this example, send the same request with `"scope": "room"` and `"radiusMetres": 4.5`. The desk is beyond the default camera radius. Both exports use the coordinates of this recording. A repeated request for a different scope has a different ID, even at the same radius.

The tool returns a rendered preview, a GLB path, the requested page path and structured evidence. A second angle takes `eye` and `target` together as triples in the recording frame, Y up. The vertical `fov` is in degrees. CLI equivalents are `--eye X,Y,Z --target X,Y,Z --fov DEG`. The GLB retains its default camera in `extras.kumo.camera`. The preview and page use the requested angle. The server can reuse the most recent selection for an unchanged open scan while memory permits. See `cost.reused`. A new process can reconstruct it from the recording.

- Check `anchor.check.status` first. It compares the first visible triangle through the requested photo pixel with the local depth reading. A `missing` surface has no difference. Otherwise `differenceMetres` is model depth minus recorded depth along the camera axis. Positive means `farther`, negative means `nearer`, and a difference smaller in magnitude than `toleranceMetres` means `agrees`. The ordinary reconstruction can include the starting depth. With `holdOut: true`, `agrees` includes differences of exactly 3 cm and `anchor.patch` covers neighbouring rays. Inspect `anchor.edge`, `anchor.weak` and another frame before trusting small details.
- A room result has `scope: "room"`. `centre` is the camera position. `anchor.position` gives the selected point. `context.bounds` encloses the reconstructed surface in `[minX,minY,minZ,maxX,maxY,maxZ]` order. `context.firstTime` and `context.lastTime` give the first and last depth inputs from the first recording in seconds. Copy `context.focus` into the request as `eye`, `target` and `fov` to face the starting point.
- `anchor.photo` gives the starting camera's time, pose, calibration, stored dimensions and clockwise turn to upright. Compare this image with the surface if the model seems to show a wall behind the object you picked.
- `view.probes` samples the centres of up to 100 pixels of the **1120 × 840 preview**. A miss returns `point: null`. On a hit, `position` is a reconstructed point. The range of supporting counts and the highest conflicting count refer to the triangle's three vertices.
- `point.photo` identifies the original frame, time in seconds, upright pixel and picture size. Pass that frame to `look_closer` and crop around the pixel. An unpainted point has no photo. In the example the first probe points to frame 9 and the second misses.
- `frames` lists the depth inputs. `sources` lists the photos, their poses, intrinsics and texture crops in stored image coordinates. The GLB carries this result in `extras.kumo`, the source on each painted material and the two counts in the vertex attribute `_KUMO_VIEWS`. The selection ID identifies the recordings, photo pixel, scope, tracking mode, radius and algorithm version. Compare file contents to tell exports apart.
- An offline page exposes `window.kumo.list()`, `snapshot()`, `setCamera({eye, target, fov})`, `save()` and the asynchronous `select({look, frame, recordingId, enlarged, surfaces})`, `pick(x, y)`, `clear()`, `fit()`, `focus()` and `reset()`. Call `focus()` on a room model to face the starting point. Each selection field is optional. Choose `colour`, `shape`, `support` or `photo`. Use canvas CSS coordinates from the top left for picking. Read `snapshot().width` and `height` first. For a canvas of the same size and camera, probe `[x,y]` at `pick(x + 0.5, y + 0.5)`. The page and the preview can differ at triangle edges. Check `error.code` on refusals.

## Compare nearby surfaces with the full reconstruction

Use `--surfaces nearby` or `--surfaces all` with `--scope room`. In MCP set `surfaces` to `"nearby"` or `"all"`. To compare the same rays, reuse the first result's `view.eye`, `view.target`, `view.fov` and probe pixels in the other request. Without an explicit camera Kumo frames the requested surfaces. Both views share the model ID, GLB and source pictures. A close-up has no separate layers.

- Read `view.surfaces` and `view.hiddenTriangles` to see what was rendered. A point outside the active surfaces will not be picked. Ask for `all` before drawing conclusions about gaps.
- `context.all` is the camera for the full model. If `context.nearby` is present, it gives the contributing camera frames, bounds and triangle count for the nearby view. `frames` refers to the first walk and `companionFrames` to the second. The GLB has named nodes `Nearby` and `Surroundings`. The latter holds the other triangles. When there is no useful split, `context.nearby` is null and the room shows all surfaces.
- In the offline page, `await window.kumo.select({surfaces: 'all'})` changes the visible surfaces and keeps the camera still. Use `await window.kumo.fit()` to reframe. Read the active surfaces from `snapshot()`.

Kumo looks for camera positions within 2.4 m and within the chosen radius. It checks the line from the starting camera to each position for an intervening surface with repeated depth. Nearby keeps triangles with support from those positions. It also keeps a small area around the selected point and its viewing ray. A doorway can expose another room. A desk can screen off part of the same room. The split is a viewing aid. It does not identify walls, prove clearance or remove private information.

## Inspect a tracking correction

A tracking jump can leave one side of a room missing. In a room model Kumo can bring in views from across one nearby jump. The starting camera, selected point and photo stay in the original coordinates. The correction applies only to this model. It does not change the walk, home, source recording, measurements or close-ups.

The default for a room is `--tracking checked`. To compare, run the same request with `--tracking recorded` and new output paths. In MCP use `tracking: "recorded"` with `scope: "room"`. Reuse the same camera, surfaces and probes to compare the same sight lines. Omit tracking for a close-up.

Read `context.correction` before using a room model.

- `null` means no correction was attempted, including when you requested recorded tracking.
- `status: "unconfirmed"` means Kumo stopped at the break. `from` and `to` identify the frames on either side. Check `reason` for a shift without enough evidence, a distant region, an unstable fit, too little confirmation, conflicting views or too few usable frames.
- `status: "applied"` means the placement of the `earlier` or `later` views is inferred. `adjusted` names that side. `frames` lists its depth inputs. Multiply a recorded camera pose on the left by `transform` to obtain the pose in this model. Both are column-major 4 × 4 matrices. For a photo from this side `sources[].pose` is the adjusted camera and `recordedPose` preserves the original. The photo pixels are unchanged.

Kumo first checks a sudden change of camera position against matching features and picture edges. `shift` describes this initial observation from earlier to later. Its displacement alone is not the correction. Kumo fits a rotation around gravity and a translation to depth surfaces. `fit.frames` lists the views paired for fitting. `fit.landmarkMedianMetres` describes the remaining disagreement between matched features.

Other frames on both sides check the fit. `forwardDepth` and `reverseDepth` compare the same samples before and after alignment in each direction. A sample agrees when the two depths differ by less than 4 cm. At least 15% must agree after alignment, with a gain of over 2.5 percentage points and over a quarter more agreements than before. `support` names pairs that also improve picture edge agreement in both directions. At least two pairs must use different frames on each side. These checks use the same instrument. They do not establish physical accuracy.

An applied correction adds depth at one fifth the usual weight. These counts describe the first recording. See `surface.byPose` for the counts of vertices with support from recorded poses, adjusted poses or both. At a picked point, `observations.recorded` and `observations.adjusted` split the support and conflict counts by pose. Each range is across the three corners. The minima can come from different corners. `photo.adjustedPose` marks a source picture projected from an inferred camera. In the GLB, `_KUMO_ADJUSTED` gives the adjusted subset of `_KUMO_VIEWS` in the same order, agreeing then conflicting. A large number of frames on one side can all share the same error.

## What the scan supports

| Scope | Depth frames | Search before and after the selection | Colour photos |
| --- | ---: | --- | ---: |
| `detail` | Up to 112 | 20 seconds | Up to 16 |
| `room` | Up to 224 plus up to 112 adjusted and 96 from a second walk | 120 seconds or until the camera moves more than 4.5 m from the starting camera in the first walk | Up to 42 in total |

Both scopes start with one continuous part of a recording. A room can add views within 50 seconds of a checked jump. Kumo stops at an unconfirmed break or when nearby views strongly contradict the starting view. See `stoppedAt` and `notes`. A door opening during a scan can change what the camera sees. Inspect the original photos before deciding why surfaces disagree.

For a close-up, Kumo averages nearby depth readings and gives less weight to readings farther from the grid point. It uses a narrower range where the camera saw opposite sides of a surface, such as the top and bottom of a desk, or where a return visit has less than a quarter of its starting weight. The check for opposite sides uses local depth slopes. It can miss a slanted sheet or a thin edge.

Every corner of a close-up triangle must have depth support. At least two corners must each have two or more supporting views and at least as many supporting views as conflicting ones. Kumo drops collapsed triangles. In **Support**, check grey and orange patches against the original pictures. An object that appears in a texture can still be missing from the shape.

In a room, Kumo gives less weight to depth readings farther from each grid point. Their influence falls to zero at five grid steps, with a minimum distance of 2.2 cm and a maximum of 12 cm. Kumo then checks the surface against the recorded views. Each corner of a triangle must have a depth observation. At least two corners must each have two or more supporting views and more supporting views than conflicting ones. In a paired model, support from the first walk alone can meet this rule. Otherwise Kumo checks the combined counts and excludes corners where the first walk sees through the surface at least as often as it supports it. The second walk contributes depth at one tenth the usual weight. Kumo drops triangles with coincident corners. This can leave a gap where only one frame saw a thin edge. Check the photo for details such as cables.

After a gap in usable frames longer than both two seconds and three nominal frame intervals, observations farther along the camera path carry less weight in the reconstruction. `otherVisits` lists those frames and their weights. The weight halves at two metres of travel. Support and conflict counts still count individual frames.

Kumo adjusts colour near seams and extends edge colours inside each texture so shrinking the view introduces fewer dark lines. It leaves holes in the geometry open. A weak reading can guide colour where other frames support the shape. It cannot create geometry by itself.

In room mode, Kumo favours photos that cover parts of the surface still missing colour. The largest image size limits the number of photos to a combined 120 million source pixels. To keep the exported textures within 72 million pixels, Kumo can halve the resolution of crops covering fewer triangles first. It preserves the starting photo's resolution if that photo supplies colour.

On the Mac, a request reuses up to three local picture helpers. The number depends on image size, available memory and processor count. The helpers close when the model is ready or if a photo fails. A damaged photo returns `decode_failed`. A photo whose dimensions disagree with the camera calibration returns `image_size_mismatch`. When multiple photos fail, Kumo reports the first failure in texture order.

For a reduced crop, `sources[].reduced` gives the exported width, height and `step` of 2. Each texture pixel averages a two-by-two block. An odd last row or column repeats at the edge. The crop coordinates, calibration and pixels returned by `point.photo` still refer to the original picture. Use those pixels to inspect small labels or cables.

`surface.cellMetres` is grid spacing. It does not establish accuracy. Reflections, occlusion, motion and tracking drift can produce ghost edges or missing pieces. A hidden cable, an open port or an exact clearance needs separate evidence. Use the recording for measurements and check fit with an independent physical measurement.

For an example of an incomplete model, repeat the generated office command with `--pixel 9,80,60` and new paths. The starting photo has depth there but `anchor.check.status` is `missing`. The nearby desk still reconstructs.

`outside_room` means that the selected point is farther from the camera than the room radius. Increase the radius up to 4.5 m, pick a closer point or omit `--scope room` to centre the model on the point.

A pixel with no depth or only weak depth returns `missing_depth` or `weak_depth`. Choose another pixel on the same object. `few_views`, `missing_surface` and `missing_texture` mean the selection lacks usable observations. Try a different frame or a wider radius. `empty_view` means the requested angle shows no front-facing surface. Omit the camera to start again.
