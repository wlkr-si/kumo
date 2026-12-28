# See a room in 3D

```sh
./kumo open office
```

Kumo builds the room in full colour from above, with the ceiling out of the way, and opens it in your browser. `ROOM` is a name or ID from `./kumo rooms`, or a path to a scan. Drag to turn, scroll or pinch to zoom, and use the slider to lower the height that is shown. Walls that face away from you are left out, so you can see in from any side.

To [explore a whole home](model.md), build a textured GLB and an offline page with `./kumo model PLACE home.glb --page home.html --previews`. Switch floors and select a surface to inspect the cameras behind it.

For a close look at part of the recording, [build a textured model](detail.md). Select a point on the model to see the original photo and check which details have depth.

## Put an answer in the room

Save a size answer, then open the room with it:

```sh
./kumo size office --a 11,35,42 --b 11,85,56 --a 4,22,59 --b 4,93,57 --along level --fit 1.8 > desk.json
./kumo open office --answer desk.json
```

`--answer` takes a file or JSON, either the whole result or just its `reference`. Repeat it for several answers. Kumo measures each one again from its picks, so the page shows the same points, length and range as `./kumo size`. An AI app connected through `./kumo mcp` gets this command back as `open` with every measurement.

The line joins the two marks. For a height or a level distance, the thick line is the part that was measured. Amber means low confidence, and the panel gives the reason. Select an answer to see its camera picture with both marks. **Pick 1** and **Pick 2** switch between the pictures that made it. An answer from another recording returns `wrong_recording`.

## The page

It is one offline file with the points, the answers and only the pictures behind them. It needs no server and opens no port. It is kept in `~/Library/Caches/Kumo/`, readable only by you, and replaced each time you open that room. It shows a real place, so treat a copy like the scan. `--page NEW.html` writes the page there and opens nothing.

The 3D view keeps the strongest surface where readings overlap. Use it to look, and use `size` to measure. **Measure** in the page gives a quick distance between two visible points without a range.

To see every frame, the scanned surface or the depth signal, or to export, drop the original `.kumo` file on the room page. A saved answer dropped on it appears in the room, once the scan has loaded.

An export holds the whole scan, the same as `./kumo points` or `./kumo mesh`, even though the view hides the ceiling. Moving the height slider limits it, and the button then says how high it goes. A scan with only low confidence depth exports those points and says so.

## For agents

`./kumo open` prints the path, point count, floor and cut heights and the answers it drew. In the page, `window.kumo` reads and drives everything on screen. Calls never throw. A failure resolves to `{ "error": { "kind", "code", "message" } }`, a call replaced by a newer one resolves to `superseded`, and one made while a file is still opening resolves to `not_ready`. A result has `error` only when that call failed. `window.kumo.error` is different: it keeps the last failed open until the next one works.

| Field or call | What it is |
| --- | --- |
| `answers` | Each answer with its `id`, length, `range`, `confidence`, `fit`, `picks`, `reference`, the `drawn` points in metres and the `label` text |
| `selectedAnswer`, `answerPictures` | The selected `id`, and its frames, times and marks in upright pixels |
| `camera`, `height`, `points` | Azimuth and elevation in degrees, distance and target in metres, the height shown above the floor, whether someone chose it (`height.chosen`), and the ceiling Kumo found |
| `await kumo.selectAnswer(id, { pick, focus, zoom })` | Selects an answer. `pick` counts from 0, `focus` moves the camera to it and `zoom` crops its picture to the marks. `null` clears it |
| `await kumo.answer(reference)` | Measures a saved answer in an open scan and shows it. In a page from `./kumo open`, it selects an answer the page already holds. While a file loads, it waits for it |
| `await kumo.setCamera(view)` | `'room'`, `'top'`, or any of `{ azimuth, elevation, distance, target }` |
| `await kumo.setHeight(metres)` | Metres above the floor, which also limits exports. `'auto'` returns to the opening view and `null` shows everything, and both export the whole scan |

A page from `./kumo open` returns `recording_needed` for `select` and `measure`, which read the original scan. [Video](video.md#in-the-viewer) lists the calls for frames, clips and files.

## Get a picture without a window

`./kumo open` is for a person at the Mac. `./kumo view` draws the room straight to a PNG, so an agent can look at it and put it in an answer. It opens no window, and it needs no browser, graphics card, upload or account. An app connected through `./kumo mcp` calls the same thing as `view_room`.

```sh
out=$(mktemp -d)
./kumo view dist/office.kumo "$out/above.png"
./kumo view dist/office.kumo "$out/inside.png" --preset inside --look surface
./kumo view dist/office.kumo "$out/desk.png" --eye 1.6,1.5,1.2 --target=-0.6,0.8,-1.1 --fov 45
```

| Option | What it does |
| --- | --- |
| `--preset overview` | From above, facing the side with the most to see, with the whole room in the picture. This is the default |
| `--preset top` | Straight down, with +X to the right and +Z down the picture. It has perspective, so do not read a scale from it |
| `--preset inside` | From the recorded phone position that takes in the most of the room. `view.frame` says which. Kumo does not know whether that is a doorway, so say where it is only if a picture shows it |
| `--eye x,y,z --target x,y,z` | From any place toward another, in metres in the scan's own coordinates, Y up |
| `--fov DEGREES` | Vertical field of view, 5 to 140. The presets choose their own, and an eye starts at 60 |
| `--look colour` or `surface` | `colour` draws the depth points in their recorded colours. `surface` draws the scan's mesh, coloured by what the phone labelled each part. Without this, Kumo uses colour when there is depth |
| `--cut METRES` or `none` | Leaves out everything higher than this above the floor. Without this, the ceiling goes only when the camera is above it |
| `--size WxH` | 960x720 unless you say otherwise. At least 64 on a side, at most 4096 on a side and 4.2 million pixels in all |

The result has `kind: "rendered"`, because this is a drawing made from the scan and never a camera image. For the original photograph use `./kumo picture`. It also gives the `recordingId`, the `camera` with its pose and intrinsics, the `clipping` that was used, and `units`.

**Grey hatching means there is no scanned surface to draw there.** It is unseen, not empty space, and `emptyFraction` says how much of the picture it covers. The colour look uses only depth Kumo could trust within 5 metres, so the surface look can fill places where colour shows hatching.

**Pale blue with dots means a scanned surface was left out.** Surfaces that face away from the camera are left out so you can look in through a wall, and so is anything above the cut. `leftOutFraction` counts these places, and `emptyFraction` never does. The 3D page leaves out colour points that face away in the same way, but its Mesh view draws both sides.

The surface look depends on which side of the mesh faces the room. Kumo checks that against what the recorded cameras saw and reports it in `meshFacing`. `kept` means they agree. `reversed` means the mesh was stored the wrong way round, so Kumo turned it. `mixed` and `unchecked` mean it could not tell, and `notes` says so. `agreement` is the share of the mesh those cameras saw from its front.

If the recording ended early, `recordingStatus` is `partial` and `notes` says so, because missing parts may be lost rather than never scanned.

### Draw the same view again

Every result has a `reference`. Pass it back, alone or as the whole saved result, and the picture is the same byte for byte with the same version of Kumo and Node:

```sh
./kumo view dist/office.kumo "$out/first.png" --preset inside > "$out/first.json"
./kumo view dist/office.kumo "$out/again.png" --ref "$out/first.json"
./kumo view dist/office.kumo "$out/labelled.png" --ref "$out/first.json" --look surface
```

The last line keeps the camera and changes only the look, so the two pictures line up. A reference from another recording returns `wrong_recording`, and one from a copy with more or fewer samples returns `changed_recording`.

### Find where a place lands

Repeat `--point x,y,z` for up to 100 places. Each comes back in `points` with its pixel, where a whole number is the centre of a pixel and y counts down from the top. Nothing is drawn on the picture. `state` is one of:

| `state` | Meaning |
| --- | --- |
| `visible` | A drawn surface is at that place, within `toleranceMetres`, with nothing drawn in front |
| `hidden` | Something drawn is in front. `drawn` says how far away it is, where, and what it was made from |
| `open` | Nothing drawn is in front, and no surface is at that place. `drawn` is the surface behind it, or `null` if none is drawn along that line |
| `left_out` | The surface at that place was scanned, but it faces away, so this view leaves it out |
| `cut_away` | It is above the cut |
| `outside`, `behind_camera` | It is not in the picture |

Kumo answers by following the line from the eye to the place through the scan, so the picture size makes no difference. `toleranceMetres` is 0.03. A place up to 3 cm from a surface counts as on it, even just behind it. A surface seen almost edge on does not hide a place on its own plane within 30 cm of where the line meets it.

This is about the picture. Walls facing away and anything above the cut are not drawn, so they never hide a point. `pastLeftOut` is true when one of them is in the way.

### In an AI app

`view_room` takes a room name or ID, the same choices, `points` and `reference`. Its picture stays under 650,000 bytes. If the size you asked for would be larger, Kumo returns a smaller one, says so in `notes`, and gives the camera, points and reference for the size you got. `bytes`, `width` and `height` are what was sent.

For several angles on the same room, send those requests together in one session. Kumo can reuse the prepared surfaces and camera framing while the same recording is open. Each view still checks the points from the requested eye. If the file changes while Kumo is working, `recording_changed` means to retry with the current recording.

### Reusing room points

`view`, `open` and `walk` can share a room's reconstructed points across processes. Kumo still needs the original recording. A new build or a change in file identity, size, modification time or status change time makes Kumo rebuild the points. Choosing a different camera or cut works from the same points.

The private `room-points` folder under `~/Library/Caches/Kumo` or `KUMO_HOME` holds up to 24 reconstructions totalling at most 128 MiB after cleanup. They include colours and surface positions and reveal what a room looks like. Keep them local. They contain no camera images or raw depth frames. Kumo ignores entries over seven days old and trims expired and excess entries on a new write. If space is low or a saved copy is damaged, Kumo can always draw from the recording.

### When it cannot draw

| Code | What to do |
| --- | --- |
| `damaged_mesh` | None of the mesh can be read |
| `missing_geometry`, `missing_depth`, `missing_mesh` | The scan has nothing to draw, or not for that look. The message names the look that will work |
| `unsupported_format` | A video has no shape. Use `./kumo frame` for its pictures |
| `missing_path` | The scan has no phone position that suits `inside`. The message says why. Use the overview or an eye |
| `invalid_point`, `eye_is_target`, `fov_out_of_range`, `invalid_camera`, `invalid_cut` | Correct the number the message names |
| `invalid_size`, `oversize_view` | Ask for a size within the limits |
| `renderer_unavailable` | The Mac is out of memory. Ask for a smaller size or close other work |
