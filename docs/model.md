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

## Repeat a request

The next `model` or `build_home_model` request can use the previous export, including across processes. The JSON reports `model.reused` and, when requested, `page.reused`. A different opening view can reuse the shape and photos while building a new page. A changed list of named cameras changes the GLB. A fresh picture and probes always use the requested view.

Kumo checks the recording contents, placements, build and saved bytes. A missing or edited file can be rebuilt from the originals. New CLI outputs still need unused paths. To inspect an earlier version without consulting the current recordings, use `model-view`.

The local cache keeps up to 24 small references for up to 90 days under `model-refs` in `KUMO_HOME` or `~/Library/Caches/Kumo`. Each contains an output path, length and checksums. The cache adds no copies of the models or pages. Removing a reference leaves your exports alone.

## Return to the same spot

```sh
./kumo model dist/office.kumo office.glb --json > office.json
id=$(node -p 'require("./office.json").viewpoints[0].recordingId')
./kumo model-view office.glb doorway.png --at "$id,0" --probe 640,400 --json
./kumo model dist/office.kumo tour.glb --stop "$id,0,Doorway" --at Doorway --page tour.html
./kumo model-view tour.glb doorway-shape.png --at Doorway --look shape
```

Use the recording ID and exact frame from `viewpoints` or a point's evidence. An unavailable frame returns `unknown_camera` with nearby choices for that recording. The picture uses the reconstructed camera position and direction with an upright view. Its framing can differ from the source photo.

Repeat `--stop` to name up to 48 distinct cameras. Names come from the caller. Give each a unique label of up to 64 characters without commas or control characters. A floor with no names gets up to four suggested views. A label only identifies a viewpoint.

- `--floor 1` is the default. Use `--floor all` for the whole building. The default overview hides triangles centred more than 2.1 m above their floor. Use `--height full` to show them.
- `--at` chooses the floor and shows full height by default. Use `--height cut` to look inside.
- For a custom view, supply `--eye X,Y,Z --target X,Y,Z` in model metres, Y up. Choose either a floor and camera or `--at`. Set the field of view with `--fov DEG`. Keep the returned camera when comparing pictures.
- Use up to 100 `--probe X,Y` pairs in a 1280 × 800 picture, counting from the top left. The offline page uses its own canvas size.

## Read the evidence

**Model** (`--look colour`) draws cropped, balanced camera photos. Thin cables and lettering can appear on a surface even when the depth camera missed their shape. Grey patches can have depth without a matching photo. **Shape** removes the photos. **Support** shows repeated depth in mint, single observations in grey and conflicting depth in amber. A conflict means another camera saw farther through a surface. Movement, pose errors and depth boundaries can all cause this.

Read `view.probes[].point`. A null point means the ray missed the displayed surface. Hidden layers, gaps and unseen areas cannot establish clearance.

- `position` is the intersection in the model. `observations` describes the triangle's corners.
- `supporting` and `conflicting` identify original depth samples near a corner. Check `vertexOffsetMetres`, `recordingPosition`, the recording ID, frame, time, depth pixel and depth value. A nearby sample and a reconstructed intersection can differ.
- `texture` identifies the colour source separately. The photo can come from another camera. Use `lookCloser` to inspect the original picture or `findAngles` on a depth sample to [find another view](detail.md#find-another-camera-angle).

Kumo samples up to 4,096 depth frames across the recordings and applies [camera corrections](home.md#compare-a-walk-with-and-without-camera-corrections) where supported. It combines depth on a 3.2 cm grid and trims the surface where support runs out. Grid spacing alone cannot tell you the measurement accuracy. Check narrow edges and occlusions against the source pictures. Use [independent measurements for fit](fit.md).

## Drive it from an agent

Call `build_home_model` with `rooms` or `place`. Add `page: true`, `previews: true` or `stops: [{recordingId, frame, label}]` as needed. Keep the returned `id` and pass it as `modelId` to `inspect_home_model`. Both return a picture and structured results. Both accept `look`, `floor` (null for all), `cut`, `at` (a label or a recording and frame), `eye`, `target`, `fov` and `probes`.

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

Use `k.evidence('supporting')`, `k.evidence('texture')` or `k.evidence('conflicting')` when available. Other actions include `setCamera({eye, target, fov})`, `fit(true)` for the plan, `clear()`, `reset()` and `save()` for the GLB.

For another reader, the GLB uses metres, Y up, unlit materials and separate floor and overhead nodes. The `extras.kumo` data identifies cameras and sources. At each vertex, `_KUMO_VIEWS` carries counts. `_KUMO_SAMPLE` and `_KUMO_THROUGH` carry a one-based camera index, depth-grid x and y, and depth in tenths of a millimetre. A zero index means no example. The encoding precision says nothing about sensor accuracy.
