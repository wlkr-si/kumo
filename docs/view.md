# See a room in 3D

```sh
./kumo open office
```

Kumo builds the room in full colour from above, with the ceiling out of the way, and opens it in your browser. `ROOM` is a name or ID from `./kumo rooms`, or a path to a scan. Drag to turn, scroll or pinch to zoom, and use the slider to lower the height that is shown. Walls that face away from you are left out, so you can see in from any side.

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

To see every frame, the scanned surface or the depth signal, or to export, drop the original `.kumo` file on any Kumo page. A saved answer dropped on it appears in the room, once the scan has loaded.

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
