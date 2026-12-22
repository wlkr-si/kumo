# From a scan to a layout

## Capture

Start with a short pass. Keep the subject still and move the phone slowly, including an oblique view of each important edge. Use ambient light and surfaces with visible detail. Switch to **Signal** to find low-confidence patches. Change your angle and check the mesh again. End where you started if you want to inspect drift.

For an object, keep its surroundings static and walk around it. Include the top and sides. A separate close pass can make a desk, rack or chair easier to isolate. Each recording has its own origin. Use shared landmarks to align separate captures before combining them. A scan of a closed cabinet says nothing about the shape inside it.

Save the originals outside the repo. Each file contains photographs of the entire field of view. Cropping a derivative leaves the originals intact. Use the file size and frame counter on the phone to check progress.

## Decide which observations to trust

- `./kumo inspect FILE` reports source, duration, sample gaps, skipped samples, confidence distribution, observed extent and triangle counts by class. A point span includes everything selected and is axis aligned. It need not equal a wall length.
- `./kumo quality FILE` projects every fourth depth pixel along each axis into the next camera and compares its predicted axial depth with the nearest eligible pixel. Both observations must pass the range and confidence filters. Results include the fraction of eligible pixels compared, median and 90th percentile absolute differences in millimetres, and every adjacent pair. Empty comparisons return null. Use `--stride 1` for every pixel.
- Low agreement can reflect motion, occlusion, sampling across an edge, depth noise or pose error. High agreement can still miss a systematic scale error. Compare the same scene, path and filters across passes. Inspect the frames around the largest differences before deciding to rescan.
- If a capture ended early, use the complete frames first. A missing final mesh does not prevent point export. Keep the file with its partial status intact.

## Check a dimension

Measure a wall, opening or desk with a tape. Record which exact endpoints you used. Pick the same edges with **M** in the viewer. For answering size, fit and sighting questions from upright pictures, see [docs/ask.md](ask.md). For a reproducible numeric check, extract a frame and identify the endpoints on its native depth grid. Indices start at zero, and the stored image axes follow the sensor. Scale JPEG pixel coordinates to the depth dimensions before picking.

```sh
scan=dist/office.kumo
out=$(mktemp -d)
./kumo measure "$scan" --a 4,22,59 --b 4,93,56 --known 2
```

The example uses two samples near opposite edges of a synthetic 2 m desk. For your own recording, replace the file, pixel positions and reference length. Each argument is `frame,column,row`. The result gives both endpoints in world coordinates, their confidence, metres, inches and signed error relative to the reference. Repeat from another angle. Check low-confidence endpoints for a background hit before using the measurement for a cut or fit.

## Isolate and edit

Use bounds in metres, ordered `xmin,ymin,zmin,xmax,ymax,zmax`. A leading equals sign after the option name makes a negative first number unambiguous. This example isolates the reference desk.

```sh
./kumo mesh dist/office.kumo "$out/desk.obj" --class table --crop=-1.60,-0.01,-1.60,0.45,0.80,-0.70
./kumo blend dist/office.kumo "$out/layout"
```

The CLI keeps triangles wholly inside a crop. The web height cut splits crossing triangles at the cut plane. GLB and OBJ group triangles by ARKit class, so two desks may share one group. Use bounds or separate mesh components to isolate one object. PLY preserves color, best confidence and observation count per point. The mesh has no photographic texture. The original JPEGs, calibration and poses are available for later reprojection.

Baku opens a dedicated Blender session, imports the mesh in metres, converts Y up to Z up and creates one editable object per class. It writes `geometry.obj`, `scene.blend` and `preview.png`. The materials are for orientation. A ceiling stays in the file but is hidden for rendering. Save experimental edits as new scenes, and mark any filled holes or idealized furniture as inferred.

## Resolution

The CLI samples each depth pixel by default at 0.12–5 m and keeps medium and high confidence. It groups observations into 20 mm voxels, preferring the highest confidence within each cell. Use `--voxel 0` to keep separate observations, `--confidence 0` to include low confidence, or `--frame N` for one frame. A finer grid cannot recover missing measurements. The default cap is 2.5 million points. A limited inspection is marked and a limited PLY export is refused. Crop, use a larger voxel or change `--limit` up to ten million.

For an unfiltered handoff, use `./kumo extract FILE NEW_DIRECTORY`. For a large scan, select one frame first to estimate storage needs. The manifest includes the camera calibration and time for each extracted frame.
