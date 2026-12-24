# Draw a room from above

```sh
./kumo plan office
./kumo plan office office.png
./kumo plan office office.svg --json > office.json
```

`plan` draws one scan to scale and measures its walls, openings, furniture and floor. `ROOM` is a name or ID from `./kumo rooms`, or a path to a scan. Without a picture path it only measures. It prints a short list, or everything as JSON with `--json`. The scan is only read. An AI app connected through `./kumo mcp` gets the same picture and numbers from `draw_plan`.

## Read the drawing

| Mark | Meaning |
| --- | --- |
| Black wall | A camera saw it and the depth agrees |
| Orange outline or edge | Worked out, not seen: a wall hidden behind a wardrobe, or the side of something that may go further |
| Hatching | No camera saw the floor or anything on it here |
| Arrow on a dimension, and "at least" | The scan stops there, or more was seen past a crossing wall. The real thing may be longer |
| "Up to" | The back of something was never seen, so it is drawn as far as the wall behind it |
| Shaded floor with a height | A second floor level, up or down from the first |
| Tick on a dimension | A corner, or an end or side that was seen |
| Thin grey outline | Something on a table or a wall, or the rectangle around an uneven shape |

A tall cupboard in front of a wall is furniture, and the wall behind it is orange. Loose pieces of wall that are thin or lie beyond a wall are left out and counted in `wall_fragments_left_out`.

Kumo draws only the walls it found. The generated office has two, so its plan has two. A gap the camera saw through stays open and is measured as an opening. The hatching follows the depth readings, and beyond the last thing seen it is a narrow band that means "unknown from here on".

Black, orange and hatching are `observed`, `inferred` and `unseen` in the JSON.

## Sizes

Every entry in `measurements` has an `id` such as `wall-1.length` or `table-1.width`, `metres`, a likely range from `low` to `high`, `how` it was measured, its ends in the world and in the picture, and its `source`: the mesh sections, label, triangles and the frames that saw it. The IDs stay the same each time the same scan is drawn by the same version of Kumo. Look at a source frame with `./kumo picture ROOM NEW.png --frame N`.

- `atLeast` is true when an end was not seen. Then `high` is null. Say "at least".
- `atMost` is true when the back was hidden against a wall. `metres` then reaches the wall and `low` starts at the part that was seen. Say "up to".
- A wall end is a `corner`, an `edge` the camera saw past, `open` where the scan stops, or a `crossing`, explained below.
- `floors` lists each floor level with its height and seen area. Every thing names the `floor` it stands on, and its height is measured from there.
- Width is the longer side of a thing and depth the shorter one. `sides` says whether each edge was seen, starting between the first two `corners`. An edge within 6 cm of a wall is drawn against the wall, marked `inferred` and listed in `wallSides`.
- The range is an estimate from the spread of the surface at each end and a 1% allowance for scale. Check with a tape before a tight fit. [`size`](ask.md) measures between two points you pick in the pictures and is the better tool for one exact question.
- `floor` is how far the floor was seen. It is not the size of the room.
- `issues` names what is missing, such as `open_walls`, `no_floor` or `missing_mesh`. `unlabelled` lists sizes that did not fit in the picture.

Names come from the labels the iPhone gave each surface. A shelf has no label, so it is an `object`. Things of the same kind that touch may be drawn as one.

## Mirrors, glass and further rooms

Depth from a phone cannot tell a mirror from a doorway. A mirror shows a second room behind the wall, and a window shows whatever is outside. Kumo uses where the camera went:

- What was seen only through a gap or past a wall is left out, unless the camera went past the line of that wall. The issue `seen_past_wall` names the walls. An alcove up to 1.5 m deep whose two sides were seen is kept.
- A wall that seems to run on past a wall crossing it stops there. That end is a `crossing`, not a corner, and the length says "at least".
- An `opening` has `walked` set to false when the camera only looked through it. It may be a doorway, glass or a mirror.

To include a real further room, walk into it while scanning. **Kumo cannot notice a mirror that covers a whole wall from side to side and top to bottom**, because no wall is left to show where the room ends. The plan then shows a room twice as long and gives no warning. Check a room with mirrors against what you can see.

## Position and scale

The plan looks straight down with no perspective, so a metre is the same length at every height. Right is +X and down is +Z in the recording's own coordinates, in metres with Y up. The scan does not record north. `origin` is the world X and Z at the centre of the top left pixel.

```text
x in the picture = (X - camera.origin[0]) * camera.pixelsPerMetre
y in the picture = (Z - camera.origin[1]) * camera.pixelsPerMetre
```

`camera.low` and `camera.high` are the heights the drawing covers. `reference` holds the recording ID and the camera. Give it back to draw the same picture again, or change its size, scale or origin. The camera must still hold the whole plan, and its heights cannot change, or it is refused with `invalid_reference`:

```sh
./kumo plan office again.png --ref office.json
```

## When there is less to work with

| Input | Result |
| --- | --- |
| Depth without a mesh | A plan from shape alone. Table, seat, window and door names are lost, touching things become one and furniture sizes are only "at least" |
| A mesh without camera frames | A plan, but Kumo cannot check what a camera saw, so both faces of a wall may appear |
| No floor in view | A plan without heights |
| A damaged mesh | Triangles over 12 m across and unreadable sections are left out and counted in `issues`. A mesh far too large to draw is refused as `mesh_too_large` |
| Camera positions that jump | `scan_too_wide` or `positions_out_of_range` |
| An ordinary video | `missing_metric_reference`. A video has no scale or camera positions. Scan the place with Kumo on iPhone |
| A continuous recording | `unsupported_format` |

## For code

`roomThings` in `core/plan.ts` takes a scan and returns each separate thing with the same ID as in the plan, its corners, heights in the recording's coordinates and mesh triangles. Triangles are numbered as in `surface(scan)`, and none belongs to two things.

`answerPlan` in `core/drawplan.ts` returns the result and a `Drawing`. A `Drawing` in `core/drawing.ts` is a list of areas, lines, dots and text in picture pixels, with an optional photograph or render behind it. `svg` writes it as SVG, and `drawMarks` in `cli/draw.ts` turns the same list into PNG, or JPEG for an AI app.
