# Inspect a home as one textured surface

Ask “Show me the desk from the doorway. Which parts of the shelf did the camera actually measure?” Build once, keep the GLB and use it for each new angle. A person can open the offline page and an agent can read the same surfaces and camera references from the GLB.

## Make the model

```sh
./kumo model dist/home-1.kumo dist/home-2.kumo home.glb --page home.html --previews --picture plan.png --json
./kumo model-view home.glb shape.png --look shape --floor 1
./kumo model-view home.glb support.png --look support --probe 640,400 --json
```

Use new output paths. Give one [place](places.md) or up to 12 rooms or recording paths. For each recording Kumo needs multiple views with usable depth and camera poses. All the recordings must fit into one connected group. On `separate_spaces` or `incomplete_home`, use [home](home.md) to see the groups and choose a connected set. No original is modified.

The GLB contains the surfaces, photo patches, camera information, recording identifiers and source hashes. It opens in a glTF 2.0 viewer. Keep the original GLB for Kumo. Editing or converting it in another program can discard its source references. A new `model-view` picture or `--page` needs only this GLB.

The optional HTML works offline. Drag to orbit and scroll or pinch to zoom. Pick a floor, use **Top view** or visit a viewpoint. Click a surface to see its position and sources. With the canvas focused, use the arrows to turn, + and − to zoom, Enter to pick the centre and Escape to clear. Add `--previews` at build time for reduced pictures of the wider scene around depth samples. These take extra space. Both files can reveal private details, even outside the opening view.

On a large first build, Kumo splits the surface across up to two local helpers and the main process. Each part sees the cameras in the same order. Smaller scans and machines with less available memory use the serial path for the surface. A page with previews reads the small camera images directly while the model is compressed. Preview pictures do not count as extra depth readings.

## Repeat a request

The next `model` or `build_home_model` request can use the previous export, including across processes. The JSON reports `model.reused` and, when requested, `page.reused`. A different opening view can reuse the shape and photos while building a new page. A changed list of named cameras changes the GLB. A fresh picture and probes always use the requested view.

Kumo checks the recording contents, placements, build and saved bytes. A missing or edited file can be rebuilt from the originals. New CLI outputs still need unused paths. To inspect an earlier version without consulting the current recordings, use `model-view`.

Kumo keeps up to 24 records per cache for 90 days in `KUMO_HOME` or `~/Library/Caches/Kumo`. The `model-refs` cache holds export references and the camera corrections used to build or check a particular GLB. It keeps no extra copies of models or photos. Removing a reference leaves your exports alone.

The `walk-sums` cache can reuse a recording's SHA-256 when its device, file number, byte length, modification time and change time all match. A changed file is hashed again. Kumo checks that the files are still current before returning the result. A new build uses new cache keys.

## Return to the same spot

```sh
./kumo model dist/office.kumo office.glb --json > office.json
id=$(node -p 'require("./office.json").viewpoints[0].recordingId')
./kumo model-view office.glb doorway.png --at "$id,0" --probe 640,400 --json
./kumo model dist/office.kumo tour.glb --stop "$id,0,Doorway" --at Doorway --page tour.html
./kumo model-view tour.glb doorway-shape.png --at Doorway --look shape
```

Use the recording ID and exact frame from `viewpoints` or a point's evidence. An unavailable frame returns `unknown_camera` with nearby choices for that recording. The picture uses the reconstructed camera position and direction with an upright view. Its framing can differ from the source photo.

Repeat `--stop` to name up to 48 distinct cameras. Names come from the caller. Give each a unique label of up to 64 characters without commas or control characters. A floor with no names gets up to four suggested views. A label identifies a viewpoint, without identifying any objects in the room.

Kumo gives the named cameras preference when choosing photos for colour and dividing the available pixels between them. This can keep a monitor or cable in one photo. It can also leave less detail elsewhere. Choose stops where the detail matters. A named camera still has to pass the colour checks. Each named entry in `viewpoints` reports `photoTriangles`, the number of triangles in the entire saved model that use that photo. Zero means the stop locates the camera but its photo supplied no colour. This count tells you neither how much is visible from the stop nor how many depth readings support it.

- `--floor 1` is the default. Use `--floor all` for the whole building. The default overview hides triangles centred more than 2.1 m above their floor. Use `--height full` to show them. The overview fits the low and high points across the selected floor area. Changing the photo choices alone keeps the same framing.
- `--at` chooses the floor and shows full height by default. Use `--height cut` to look inside.
- For a custom view, supply `--eye X,Y,Z --target X,Y,Z` in model metres, Y up. Choose either a floor and camera or `--at`. Set the field of view with `--fov DEG`. Keep the returned camera when comparing pictures.
- Use up to 100 `--probe X,Y` pairs in a 1280 × 800 picture, counting from the top left. The offline page uses its own canvas size.

## Open the surface an agent picked

Give the person the offline page with the probe's `fragment` appended to its URL. This opens the same triangle and source evidence even if the screen is smaller than the agent's picture. To try the generated office from the example above, run

```sh
./kumo model-view tour.glb --at Doorway --probe 595,352 --json > pick.json
node -e 'const p = require("./pick.json").view.probes[0]; if (p.point) console.log(require("node:url").pathToFileURL("tour.html").href + p.fragment)'
```

Open the printed address locally. Use a page built with `--previews` to see reduced source photos too. Keep the page, links and model private.

- `view.fragment` opens the camera with the same floor, height and look. Each entry in `viewpoints` also has a `fragment` for its default view.
- `view.probes[].fragment` adds a marker when the ray hits a surface. The viewer checks the original 1280 × 800 pixel against the saved triangles before framing the point. It can turn the view from the same eye to keep the marker clear of the controls.
- A miss has `point: null` and no marker link. A mismatched model, missing camera, bad pixel or gap leaves no marker and shows why. Clear the URL fragment to reopen the initial view.

## Read the evidence

**Model** (`--look colour`) draws cropped, balanced camera photos. Thin cables and lettering can appear on a surface even when the depth camera missed their shape. Grey patches can have depth without a matching photo. **Shape** removes the photos. **Support** shows repeated depth in mint, single observations in grey and conflicting depth in amber. A conflict means another camera saw farther through a surface. Movement, pose errors and depth boundaries can all cause this.

Read `view.probes[].point`. A null point means the ray missed the displayed surface. Hidden layers, gaps and unseen areas cannot establish clearance.

- `position` is the intersection in the model. `observations` describes the triangle's corners.
- `supporting` and `conflicting` identify original depth samples near a corner. Check `vertexOffsetMetres`, `recordingPosition`, the recording ID, frame, time, depth pixel and depth value. A nearby sample and a reconstructed intersection can differ.
- `texture` identifies the colour source separately. The photo can come from another camera. Use `lookCloser` to inspect the original picture or `findAngles` on a depth sample to [find another view](detail.md#find-another-camera-angle).

Kumo samples up to 4,096 depth frames across the recordings. It combines depth on a 3.2 cm grid. A single reading can suggest a surface. Before keeping it, Kumo projects the proposed corners into the contributing cameras. Interior corners need at least two agreeing readings and more support than contradiction. Where the surface ends, Kumo checks the new cut corners again and requires at least one agreeing reading.

Closer views have more weight. A depth step over 5 cm between adjacent valid readings gets extra weight when building the grid. Before counting support, Kumo adjusts each proposed corner along its surface normal using nearby depth readings from at least two construction frames. It accounts for where the corner falls between pixels on a slope. High-confidence readings carry double weight. If at least eight frames show a jump over 9 cm beside that corner, those readings get extra weight to preserve the outline. Kumo limits the movement to a quarter of a grid cell (8 mm) and cancels moves that would flip a triangle.

Read `surface.shapeFit` for the number of corners considered and moved before trimming (`inputVertices`, `movedVertices`) and the movement limit (`limitMetres`). That limit says how much the reconstruction could move. It does not bound the error in a measurement.

Kumo checks the adjusted corners against the original depth values. A view through a proposed surface counts less against it when the next pixel is missing depth or sees something closer. The reported counts still include every conflict. These weights never enter the [comparison against reserved views](#check-the-model-against-reserved-views).

The saved model is static. If a door opens during the walk, it may show the door, the space behind it or parts of both. Check the source pictures and [build a close-up](detail.md) at the moment that matters. Grid spacing alone cannot tell you the measurement accuracy. Use [independent measurements for fit](fit.md).

### When the model sees through an edge

A thin desk edge can disappear when several views become one surface. Kumo checks the surface from up to 640 of the cameras used to build it. When a camera saw something over 13 cm closer than the model or saw depth in a gap, Kumo tries a small patch. It joins three nearby samples from that depth image only if their depths are similar. All three corners need support from another frame. Each corner needs at least three times as many supporting readings as views through it, plus a margin in the distance-weighted check. Kumo leaves out the patch if any corner fails.

Read `surface.foregroundViews` for the number of cameras checked and `surface.foregroundTriangles` for the number of triangles added. If the patch search exceeds the model budget, both are zero and the notes explain why. The original fused surface remains available.

A probe with `foreground: true` hit one of these triangles. Choose **Depth** to see **Corner of a depth patch** in the viewer. The supporting example comes from the depth image that supplied the triangle. Look at `conflicting` too. Agreement can come from another frame of the same walk. The small surface between the corners is an estimate. Check an outline against reserved views before using it to plan a change.

### Where the colour came from

The builder selects up to 300 camera frames from the reconstruction. It favours steadier views and uses relative JPEG size as a rough indicator of detail. Where different photos can cover the same surface, it looks for a join with a small change in brightness. It samples triangles without colour, looks for those parts in other frames and checks each proposed triangle again at all three corners. It can use up to 48 extra photos on these triangles. Naming a stop does not add a camera to the reconstruction or change its depth readings. The search leaves the reserved frames alone. It never extends the surface or adds depth support.

To see which camera supplied a recovered patch, click the surface and choose **Colour**. The caption says **Extra photo for colour**. With a probe, read `texture.supplemental`, then follow `texture.lookCloser` back to the original frame. Look at the depth evidence separately. An apparent wire might lie on a much coarser surface, especially at an edge or where an object moved between visits.

The builder favours detailed parts of the photos within a 96 million pixel budget. It moves joins between neighbouring triangles towards places where the two photos agree. After a broad colour correction it compares the shared corners again and adjusts the remaining difference on a finer grid near each join. This changes the displayed colour. The original photo, pixel reference and depth evidence stay the same.

Kumo can use a weaker depth reading or a match within 1.5 depth pixels to colour a corner. These checks can still miss thin objects and reflections. Check the original photo before tracing a cable across a join.

In the JSON, `surface.supplementalPhotos` counts the extra photos in the export, `surface.recoveredTriangles` counts the triangles that got colour this way and `surface.unpainted` counts the ones that stayed grey. Earlier GLBs still open. They omit the two new counts. Update Kumo to read models with more than 300 photos.

## Check the camera placement

An automatically joined home can use two levels of correction. `refinement.applied` describes the [walk correction](home.md#compare-a-walk-with-and-without-camera-corrections). When that passes, `refinement.surface` reports a second check. If the field is absent, the model has no second correction. Both steps affect the reconstruction only. A point's `recordingPosition` still refers to the original capture.

The second step groups depth samples by position and facing direction. It fits small turns and translations to patches seen in several cameras. Each camera uses nearby fits from its own continuous part of the recording, within 1.05 seconds. This step moves a camera by at most 4 cm and turns it by at most one degree. Those limits describe the correction, not measurement accuracy.

- `surface.applied` tells you whether the model uses the second correction. Read `code` and `message` if it stayed with the first one. `fitted` counts cameras with enough support for their own fit. Nearby cameras may inherit a smoothed correction.
- `surface.comparisons` uses separate views to compare placement before and after the second step. Look at both directions of each join and each return visit. `total` adds only the joins. The model needs at least 30 additional agreeing samples and at least a 1% gain across the joins. A loss in any direction or a material rise in contradictions or missing evidence keeps the earlier placement.
- The placement check uses a 3.5 cm tolerance between patches. Use `model-check` for agreement with the saved triangles. Its `surfaceAdjusted` flag identifies a model with the second correction. A changed camera angle can improve agreement even where the surface has barely changed.

## Check the model against reserved views

Ask “Where does the model disagree with the camera near the desk?” Keep the original recordings available. Kumo projects the **saved triangles** into views held out from surface reconstruction, texture selection and camera fitting. It checks the input hashes, replays the camera corrections and verifies the contributing cameras against the GLB.

```sh
./kumo model-check home.glb --picture check.png --json
./kumo model-check home.glb --at Workstation --picture desk.png --json
./kumo model-check home.glb --at Workstation --pixel 420,620 --json
./kumo model-check home.glb first.kumo second.kumo --all --picture all.png --json
```

Use a viewpoint actually saved in your GLB and an upright photo pixel in bounds. Supply every original recording once, in any order, or let Kumo find them by ID in [your library](rooms.md). Use a new PNG or SVG path. Without a picture path the command returns the numbers alone.

To open the ring in the offline home, append `shown.sample.fragment` to the page URL or call `await window.kumo.open(fragment)`. The fragment carries the reserved camera projection and depth pixel. The viewer casts the same ray against the saved model, with all floors visible, and looks towards that point from the camera position. A nearby saved viewpoint can see a different surface.

The pin is the reconstruction at the ring. Its panel shows evidence from the frames that built the model. Read `shown.sample.measured` in the check for the independent reading from the reserved camera. A missing triangle has no link. The link itself contains no photo or depth reading.

- The default samples up to 12 reserved frames per recording. `--all` checks every reserved frame. The picture shows one example, favouring views with more large differences and gaps. The header totals cover the entire selection. The legend covers the frame shown.
- `--at LABEL` selects a nearby reserved camera from the same recording within 2 seconds, 50 cm and 25 degrees. Read `shown.near.offset` for the actual difference. To repeat a check exactly, use `--at RECORDING_ID,FRAME` from `shown` or a source's `checkedFrames`. A contributing frame cannot check itself.
- `--pixel X,Y` with `--at` moves the ring to the nearest sampled depth pixel in **that reserved photo**. Coordinates start at the top left of the full upright photo. See `shown.sample.photoSize` and `photoPixel`. Without a pixel, the ring highlights one location in a cluster of differences when available.

The JSON reports how many saved recording hashes were used in `reuse.recordingHashes` and whether `reuse.cameraCorrections` was used. Kumo checks the exact GLB bytes, matches every original recording and replays the corrections against its contributing camera poses. Missing or damaged cache entries cause a fresh calculation. Each check still reads the selected depth from the recording and renders the model again.

Kumo draws nearby groups of triangles first. It skips a group only when it is outside the camera or every pixel it could reach is already closer. Equal depths keep the original drawing order so the same point still leads to the same source. Both the depth check and the picture use the same geometry.

Read `counts` for the selection and `shown.counts` for the single frame. The denominator is `checked`, the number of readings between 0.15 m and 5 m with depth confidence 1 or 2. The grid samples up to 320 pixels on the long side. `noDepth` counts the excluded pixels. `within3cm`, `between3and8cm`, `nearerOver8cm`, `fartherOver8cm` and `missing` sum to `checked`. Direction describes the model relative to the recorded depth. A gap counts even if the rest of the surface agrees. Compare `edges` for the recording with `modelEdges` for the mesh. Both count checked samples next to a jump of more than 9 cm between two valid depths on that side. They can overlap. A missing reading or gap cannot cause a jump.

Use `byConfidence.medium` and `byConfidence.high` for the same counts by sensor level. These appear for the whole selection, each entry in `sources` and the frame in `shown`. Only checked readings have a level, so each group's `noDepth` is zero. Read the combined `counts.noDepth` for exclusions. The two groups include every gap with a valid reading.

At the ring, `shown.sample.measured` identifies the reserved depth reading. Its `level` and `confidence` are the camera's own flag, 1 for medium or 2 for high. The flag gives no probability or tolerance for the distance. When the camera has no reliable depth, `measured` is null. `shown.sample.model` traces the model hit to the original supporting camera and optional photo or conflicting example. Either side can be null. The signed difference is only available when both are present.

To check a questionable spot, pass `shown.sample.measured.buildDetail` to `build_detail`. This [close-up](detail.md#check-the-same-point-in-a-close-up) leaves the marked frame out. Compare its `anchor.patch.counts` with `shown.sample.patch.counts` on the same depth grid, including gaps. Keep the home result alongside it. Either model can fit the recording better at a given point.

### Compare a close-up at the mark

Use `--close-up` or pass `closeUp: true` to `check_home_model`. The extra check covers the one ring in `shown`, even when you sample several views. The picture shows the saved home, a close-up reconstructed from other frames, and the unused camera photo. All three show the same crop. The numbers under each model cover only the patch around the ring. The home totals, source links and outline warnings stay in the result.

```sh
./kumo model-check home.glb --at Workstation --pixel 420,620 --close-up --picture mark.png --json
```

- Read `closeUp.status` first. If it is `unavailable`, read `closeUp.reason`. You still get the home check and its usual depth map. Choose another point if the mark has no reliable depth or too few nearby views.
- For `compared`, read `closeUp.point`. It gives the three depths along the camera axis and a short summary. `within3cm` is `both`, `homeOnly`, `detailOnly` or `neither` according to which models match the measured depth. A gap is a miss. The separation between models is null if either surface is missing.
- `modelsAgree` means the model depths differ by at most 3 cm. `sharedMiss` means they agree and both miss the camera reading by more than 3 cm. `largeSharedMiss` means both miss by more than 8 cm while still agreeing. Consider another angle and measure the clearance independently.
- `closeUp.joint` counts these outcomes on the same patch. Only the four counts in `joint.within3cm` add up to `checked`. The three agreement counts overlap those four. Compare `shown.sample.patch.counts` and `closeUp.patch.counts` for gaps and the direction of errors. Both patches exclude the same unreliable readings.
- Compare `shown.sample.patchByConfidence` with `closeUp.patchByConfidence` to see which sensor levels account for gaps and disagreements. `closeUp.point.confidence` is the camera flag at the ring.
- `closeUp.otherViews` compares the reserved reading with nearby frames used to place and reconstruct the close-up. Each entry in `samples` gives the original depth ID, frame, time, depth pixel, sensor level and distance. `projectedDepthMetres` measures along the reserved camera axis. `differenceMetres` subtracts the reserved depth, so positive means farther away. The totals count readings within 3 cm, more than 8 cm nearer and more than 8 cm farther. The remaining readings lie between those bands.
- To inspect the close-up in 3D, use `shown.sample.measured.buildDetail` with `build_detail`. Its `id` should match `closeUp.detailId`. A comparison alone does not save a second GLB.

### Can another unused view check the mark?

Read `closeUp.crossCheck` when the comparison is available. Its last row in the picture uses the same additional cameras under all three panels. The counts say how many projected readings fall within 3 cm of the home, the close-up or the camera at the ring. More than one can match.

Kumo considers other cameras reserved from both models in the same continuous stretch of the recording, up to 4 seconds before or after the mark. It inspects the 12 nearest in time, or all of them when fewer are available. For each, it projects reliable depths into the marked camera with the recorded poses. It picks the sample that lands closest to the ring, strictly under 1.5 depth cells away. Neither the model depths nor the reading at the ring influence that choice.

- `available` counts eligible frames, `frames` lists the ones inspected and `noSampleFrames` lists those with no qualifying depth near the mark. The denominator is `samples.length`.
- `within3cm.home`, `.detail` and `.sensor` count matches. Null means the surface is missing or there are no other readings to compare. Zero means there were readings and none matched.
- Each sample includes `baselineMetres`, the distance between the two camera positions. A small move may give almost the same view. Read `offsetCells` as well. A small offset can put a ray on the other side of a desk edge.
- For either `crossCheck.samples` or `otherViews.samples`, pass a sample's `lookCloser` to `look_closer` for the source picture. `photo.pixel` uses upright photo coordinates, while `pixel` is in the original depth grid. `differenceMetres` compares the projected reading with the reference in both groups.

Only `crossCheck` uses additional reserved cameras. `otherViews` describes the frames that helped place and reconstruct the close-up. Keep these groups separate. All of them can share a tracking error or see a different surface. The extra check leaves the reconstruction, original comparison and patch counts unchanged.

### Does the ring sit on an outline?

Check `shown.sample.atDepthEdge` and `atModelEdge` separately. The camera can stay on a tabletop while the model shows the floor beyond it. Inspect `neighbours` for the adjacent grid samples above, below, left and right. Each includes its upright `photoPixel`, both depths in metres when available, and the jumps relative to the ring. To move the ring, use that pixel and the same reserved frame.

A non-null `possibleOutline` marks a possible switch between surfaces. At the ring the depths differ by more than 8 cm. One step away, either the model or the recording jumps by more than 9 cm while the other changes by at most 3 cm. The difference shrinks by at least 8 cm to at most 8 cm. The warning names the side that jumped and returns the qualifying neighbour with the smallest remaining difference. All four depths must be present.

Read `outlines.possible` for the number of distinct samples that qualify among `nearerOver8cm` and `fartherOver8cm`. Of these, `outlines.withoutDepthEdge` counts the subset with no jump in the recorded depth. The figures are available for the selection, each recording and the example frames.

This is a clue to inspect another angle. The difference across an outline cannot tell you the size of an object or how much space is clear. A null warning leaves the cause open. The check never shifts the ring, replaces a depth or removes a disagreement.

This check uses poses from the same walks. Nearby frames may share tracking errors, and an object may have moved. The percentages describe the sampled rays. They cannot tell you how much of a building was scanned or the physical accuracy of an installation.

**No reserved views.** Short walks may use all their cameras. `no_reserved_views` means the model has no spare camera for this check. `no_check_depth` means the selected views have no reliable depth. Use the support view and inspect the original pictures, or try a longer walk. When the original bytes differ, supply the exact recording or rebuild the model.

For a reproducible example, [build the Mac tools](build.md) and generate a longer office walk.

```sh
.build/fixture office-walk walk.kumo
./kumo model walk.kumo walk.glb --json
./kumo model-check walk.glb walk.kumo --all --picture check.png --json
./kumo model-check walk.glb walk.kumo --close-up --picture mark.png --json
```

## Drive it from an agent

Call `build_home_model` with `rooms` or `place`. Add `page: true`, `previews: true` or `stops: [{recordingId, frame, label}]` as needed. Keep the returned `id` and pass it as `modelId` to `inspect_home_model`. Both return a picture and structured results. Both accept `look`, `floor` (null for all), `cut`, `at` (a label or a recording and frame), `eye`, `target`, `fov` and `probes`.

Use `check_home_model` with `modelId` to get the comparison and counts. Pass `at` as a label or `{recordingId, frame}`. Add `pixel: [x, y]` to inspect a specific point, or omit `at` and pass `all: true` for the full comparison. Pass a returned `lookCloser` to `look_closer` to see its original photo crop.

In the open page, wait for `window.kumo`. The calls below choose a view and pick its centre. Page coordinates are CSS pixels relative to the canvas.

```js
const k = window.kumo
const { viewpoints } = k.list()
await k.visit(viewpoints[0])
await k.select({ look: 'support' })
const canvas = document.querySelector('canvas')
await k.pick(Math.floor(canvas.clientWidth / 2), Math.floor(canvas.clientHeight / 2))
k.snapshot()
```

To open a link, call `await k.open(fragment)` with the leading `#`. Try `await k.open(viewpoints[0].fragment)`. A refusal returns `error`, also available as `k.snapshot().linkError`. Pass `''` for the initial view. Changing the URL fragment or using browser history works offline too.

Use `k.evidence('supporting')`, `k.evidence('texture')` or `k.evidence('conflicting')` when available. Other actions include `setCamera({eye, target, fov})`, `fit(true)` for the plan, `clear()`, `reset()` and `save()` for the GLB.

For another reader, the GLB uses metres, Y up, unlit materials and separate floor and overhead nodes. The `extras.kumo` data identifies cameras and sources. At each vertex, `_KUMO_VIEWS` carries counts. `_KUMO_SAMPLE` and `_KUMO_THROUGH` carry a one-based camera index, depth-grid x and y, and depth in tenths of a millimetre. A zero index means no example. The encoding precision says nothing about sensor accuracy.
