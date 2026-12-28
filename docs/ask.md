# Answer questions from one scan

[Connect an AI app](connect.md) or use the commands below. Start with a KUMO/1 scan and a plain question. Every command returns JSON and refuses to overwrite an existing output file. All pictures are upright, with `x,y` counted in whole pixels from the top left of the full-resolution image.

## Ask for a drawing

With an [AI app connected](connect.md), name the room and ask in one sentence:

> Draw my office to scale, show me two useful perspectives and tell me what you couldn't see.

You run no commands and pick no points. The app chooses the views and replies with:

| Picture | What it is | Made by |
| --- | --- | --- |
| The plan | **Drawn** from above, to scale, with sizes on it | `draw_plan`, the same as [`./kumo plan`](plan.md) |
| Two perspectives | **Rendered** from the scan, usually one from above and one from inside | `view_room`, the same as [`./kumo view`](view.md) |
| Photographs, when they help | What the phone's camera recorded | `look_over` and `look_closer` |

The plan and the views use the recording's own coordinates, so a desk on the plan is the same place in a view. `draw_plan` gives a place on each wall, window and thing as `point`. It is empty for an open gap, and where Kumo could not be sure which surface belongs to the thing, which happens more often without a mesh. The app passes it to `view_room`, which answers with its pixel in the view and whether something is in front. That is how one feature can be found in all three pictures.

Expect each size with its likely range and the frames it was read from. "At least" means the scan stopped or a side was hidden. Hatching means nobody looked there. The reply should list those gaps, and a wall, door or ceiling that was never recorded stays unknown.

For a walk, ask “Did the height change when I came back to the same spot?” or “Did the scan shift when I turned?” The app can [compare return visits and check for tracking shifts](align.md#check-a-return-visit) with `show_revisit` and point to the original frames. It can check a single walk even if the other scans could not be joined.

### See a room in the context of the whole home

Ask “Show me the office from the door and check the depth behind the desk.” Use [model and model-view](model.md) to move between floors, revisit an exact camera and inspect the observations behind each surface.

Use [model-check](model.md#check-the-model-against-reserved-views) to compare the saved surface against views set aside during the build. Check a location in an original photo with `--at` and `--pixel`.

### Find another view of a detail

Ask “Can you see the back of the router in a different photo?” An agent can start from a pixel in a photograph, [compare the views](detail.md#find-another-camera-angle) and show the best available evidence. There may be no clear view. A visible plug alone cannot tell you where the cable goes.

### What it can work from

| Recording | Plan to scale | Perspectives | Photographs |
| --- | --- | --- | --- |
| Kumo scan (`.kumo`) with depth and a mesh | Yes | Yes | Yes |
| Kumo scan with depth and no mesh | Yes, without names, and furniture sizes are "at least" | Yes | Yes |
| Kumo scan with a mesh and no camera frames | Yes, without checking what a camera saw | Surface look only | No |
| Ordinary video (`.mp4`, `.mov` or `.m4v`, H.264) | No | No | Yes, by time |
| Continuous recording (`.kumoc`) | Not yet | Not yet | [By command only](continuous.md) |

A video has no scale, depth or camera positions, so a plan drawn from it would have made-up sizes. The app is told so (`missing_metric_reference`), can still show frames with `look_closer` and should say what is missing. To get a plan, scan the same place with Kumo on iPhone. An app is offered a video only from [a folder you chose for videos](rooms.md#videos).

## Work with commands

Every command below runs on `dist/office.kumo` from the repo root after `npm run build`:

```sh
scan=dist/office.kumo
out=$(mktemp -d)
```

## 1. Look over the room

Make a contact sheet of the whole recording first so you do not open every frame one at a time. Each thumbnail is labelled with its frame number and time.

```sh
./kumo sheet "$scan" "$out/sheet.png"
```

The JSON reports `span`, `frames` (`index`, `sampleId`, `time`), `notShown`, and `largestStepSeconds`. Up to 60 thumbnails fit on one sheet (default 40), with the first and last stored frame of the span included in the overview. For consecutive frames, start with `--page 1` and continue through `pages` with the same count and span. Without a page, the sheet samples the whole span. On each page `notShown` counts the stored images elsewhere in the span. Check `missingImages` separately.

```sh
./kumo sheet "$scan" "$out/page1.png" --count 10 --page 1
./kumo sheet "$scan" "$out/page2.png" --count 10 --page 2
```

Narrow the span to inspect a moment more closely with larger thumbnails:

```sh
./kumo sheet "$scan" "$out/desk-span.png" --from 0.6 --to 1.2
```

Then save a full picture with a coordinate grid, and zoom in to read exact edges:

```sh
./kumo picture "$scan" "$out/desk-grid.png" --frame 4 --grid
./kumo picture "$scan" "$out/desk-zoom.png" --frame 4 --zoom 15,45,105,70 --grid
```

`--box` and `--zoom` take inclusive upright pixels `x0,y0,x1,y1`. Use `--time S` instead of `--frame N` when working from a timestamp.

## 2. How big

Pick both ends on zoomed, gridded pictures and pass them to `./kumo size`. Unlike `measure` (which uses the depth grid), `size` takes upright full-resolution picture pixels `frame,x,y`. Pick as close to the edge as you can while staying on the object, because stepping inside always makes the answer shorter (for an opening, stepping onto its surround makes it longer). A pick on the edge itself can belong to either surface, so the range widens to cover both, `reasons` says which pick to move and `plusMinus` is left out. If a pick is flagged, step in about one depth cell (8 px in a phone picture) at a time and no further than needed. Prefer pictures that face the object, since a steep angle magnifies every pixel. Repeat `--a` and `--b` from frames taken at different positions. Two or three pairs are enough. A long object can use a different frame for each end (`--a F1,x1,y1 --b F2,x2,y2`).

```sh
./kumo size "$scan" \
  --a 11,35,42 --b 11,85,56 \
  --a 4,22,59 --b 4,93,57 \
  --along level --picture "$out/desk-size.png"
```

- **More than one view.** A single frame gives `confidence: "low"` with reason `"single view"`, and neighbouring frames may not separate views enough. In `otherViews`, `shows` says which ends have matching depth. Prefer `addsView: true` for a pair that would increase `views`. Check the projected points with `picture --grid --zoom` and add a pair until `views` is at least 2.
- **Which axis (`--along`).** Default `line` is the straight-line distance between the two points. Use `--along up` for a vertical height and `--along level` for a horizontal span (such as a width across a desk or doorway even if the two points sit at slightly different heights).
- **Height to the floor.** Pick a visible floor point in front of the object (not straight underneath it where it is hidden). Use `--along up` so horizontal offset does not inflate the height, and repeat from a second frame (two view or floor picks) so `views` is 2 or more:

```sh
./kumo size "$scan" \
  --a 3,109,58 --b 3,106,84 \
  --a 17,94,56 --b 17,94,85 \
  --along up --picture "$out/desk-height.png"
```

- **Range and confidence.** Report the length with its `range` (`low` to `high`, `plusMinus`, in metres and inches). When `confidence` is `"low"`, state the `reasons` (for example `single view`, `low depth confidence`, `picks disagree`, `edge depth ambiguous`, or `far from the camera`) and do not present the number as exact.
- **Hidden ends.** Kumo cannot tell that something in front covers an end. Look for a view that shows it. If none does, say the end is hidden and what you marked instead, and do not call the answer good.
- **Wrong surface.** A mark can land on something behind the object without a warning. Compare `depthMetres` for both ends and the length of each pair in `picks`. A pair far from the others usually has a mark on something else. For `level`, a height difference over 8 cm triggers a warning. Smaller differences can still matter. An `edgeReason` explains when nearby pixels have different depths. Check the mark even if the closer surface has good support.
- **Check the evidence picture.** Always pass `--picture NEW.png`, open it to verify that `A` and `B` landed on the intended surface rather than the background, and keep the saved `references`. The image includes a close-up of every marked end.

## 3. Will it fit

Measure the space, such as the opening or the shelf, and pass the size of the thing going into it to `--fit` in metres. `yes` means a thing that long fits inside the measured length:

```sh
./kumo size "$scan" \
  --a 11,35,42 --b 11,85,56 \
  --a 4,22,59 --b 4,93,57 \
  --along level --fit 1.8 --picture "$out/desk-fit.png"
```

The `fit` object gives `answer` (`yes`, `no`, or `too_close`) and `clearance` (`low` to `high`, metres and inches). It returns `too_close` whenever the range covers that size. Report the clearance range and the marked picture alongside the answer.

For a box checked in several directions (width, depth, height), measure each direction with its own `--fit`:
- If **any** direction is `no`, the answer is **no**.
- Otherwise, if **any** direction is `too_close`, the answer is **too close to call**.
- Only when every direction is `yes` does it fit.

## 4. Where was it last seen

1. Start with a `sheet` over the whole recording.
2. If the overview skipped frames, work backwards from the final page through every frame after the latest apparent sighting. An object can leave view and come back for only a frame or two.
3. Open the last few frames that may show it with `picture --frame N`, zooming in, to settle which is the last. In the office the monitor is still in the final frame, 17.
4. Save a marked picture of the last frame that shows it, with `--box` around the object:

```sh
./kumo picture "$scan" "$out/monitor-last.png" --frame 17 --box 95,0,120,33
```

Give the frame time (`time`) and the full `reference` from the JSON output. A sighting only says where the object was visible **then**, not where it is now.

Before saying an object was **not seen in this recording**:
- Cover all pages of the whole recording, and zoom into any lookalike with `picture --zoom`. A sheet holds up to 60 frames, about 12 seconds of an ordinary scan.
- State what you looked over: how many frames, and any you did not see. Small objects can be hard to make out in a thumbnail, so say if that applies.
- Do not guess where it might be or claim it is absent from spans you did not inspect.

## Privacy

Pictures and contact sheets from a real room show everything in view, including objects outside any later crop. Keep them local unless the owner has agreed to share them with another person or cloud model.
