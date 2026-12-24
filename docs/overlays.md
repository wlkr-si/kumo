# Show a proposal on the room

“Show me exactly where you mean.” One command marks one revision of a [proposal](proposals.md) on three pictures: the [plan from above](plan.md), a [3D view](view.md) and an original photograph.

```sh
./kumo proposal create dist/office.kumo router-layout --file layout.json
./kumo overlay dist/office.kumo router-layout desk pictures
```

`layout.json` is the example in the [proposals guide](proposals.md). `pictures` is a new folder that will hold `plan.png`, `view.png` and `photograph.png`. The answer is JSON. The scan is only read, and the photograph in it stays as it was.

| Option | What it does |
| --- | --- |
| `--revision N` | An earlier revision. Without it, the latest |
| `--only plan`, `view` or `photograph` | One picture. Repeat it for two |
| `--frame N` | Use this photograph instead of the one Kumo would choose |
| `--view JSON_OR_FILE` | Use this 3D view: the result of `./kumo view`, or its `reference` |

## Read the pictures

| Mark | Meaning |
| --- | --- |
| Pink solid, thick pink line, pink dot | Proposed. It is not in the room, and nothing scanned is in front of it here |
| Thin pale line, faint faces, ring | Proposed, and behind something in this picture |
| Hollow pale line | Proposed, and Kumo cannot tell whether something is in front |
| White label | The item's name, the same in every picture |
| White number | An item whose label did not fit, named in the list below the picture. It is the same number in every picture. A pale number belongs to something hidden |

Under the name, equipment has its width × depth × height, a path has its length with every rise, and a point says whether its place was seen in the scan or assumed. Only proposed things are pink. The strip at the bottom names the proposal, the alternative and the revision, and anything that is outside the picture. Long names are shortened there, never the revision. With more than 12 items every mark gets a number. At most 90 are listed, and the strip says how many marks have no name.

A plan is drawn from above through everything, so it never shows a thing as hidden. If something is proposed outside the scanned room, the plan makes room for it. Something that covers a large part of the plan is drawn see-through, so the room stays readable. Plan labels that a mark would cover are left out.

## The answer

`pictures` has one entry for each picture, with:

- `id`, such as `alt-1a2b3c4d@2/photograph-16`, `recordingId` and `proposal`, which names the alternative and revision.
- `kind`: `drawn`, `rendered` or `photograph`.
- `camera`, the one mapping from metres in the scan to pixels, explained in the [plan](plan.md#position-and-scale) and [view](view.md#draw-the-same-view-again) guides. The strip lies below the area the camera covers, so `height` is larger than `camera.height`.
- `items`: for each item its `label`, its place in `image` pixels and its `share`, the parts of it that are `visible`, `hidden`, `unknown` and `outside` the picture. They add up to 1. For equipment it is the area of the sides that face the camera. For a path it is the length. They are counted from the same shapes that are drawn. `because` says what is in front. `labelled` is false when it has neither a label nor a number, and `number` is there when it has one.
- `sharesWithin`, how far off a share can be because it was sampled. It grows for tiny items and when there are many. `unnamed` counts the marks without a name.
- `reference`, the arguments that draw this picture again.

`omitted` lists each picture that could not be made, with a `code` and the reason. Kumo never fills in for a missing one.

## How the photograph is chosen

Kumo looks at the position of every frame. It keeps those whose camera points at part of the proposal and stands outside everything proposed, reads the depth of the most promising and compares the best of those closely, against the scan and their own depth. If something is in front in all of them, it compares more, spread over the walk. It takes the one that shows the most of the proposal with the least in front, large, level and taken while the phone moved slowly. That is the best of the frames it compared, not always of every frame. `chosen` gives the frame, how many look at the proposal, how many were compared closely (`framesComparedClosely`), the tilt and how fast the view was turning. Sharpness is judged from that movement, not from the picture itself.

`original` holds the picture's true size and a reference for `./kumo picture`, which shows it without marks.

## How the 3D view is chosen

Kumo tries 36 directions around the proposal and prefers one that shows the most of it, face on, from near where the phone stood. The angles are tried on fewer points, but the picture is drawn from all of them, the same as `./kumo view` with that camera. It draws depth colours when the scan has them. For the labelled surfaces instead, make a view with `--look surface` and pass it:

```sh
./kumo view dist/office.kumo desk.png --look surface --eye 1.4,2.2,1.6 --target=-0.5,0.7,-1.0 > desk.json
./kumo overlay dist/office.kumo router-layout desk marked --only view --view desk.json
```

## Hidden, visible and unknown

At each pixel Kumo compares the distance of the mark with the distance of the scanned surface and of the other proposed equipment, so thin things such as desk legs stay in front. In a photograph it also compares the depth recorded with that frame, so a thing that the finished scan missed still counts as in front.

- When the scan and the photograph's own depth disagree, for example because something was moved, the part is `unknown`.
- When nothing was scanned along the line, in front or behind, the part is `unknown`.
- A part within 3 cm behind a surface counts as on it.
- In a 3D view, walls that face away are not drawn, so they hide nothing. In a photograph they do.

Seeing a clear line to a place does not mean the equipment fits there.

## When a picture cannot be made

| Code | Meaning |
| --- | --- |
| `proposal_outside_frames` | No photograph looks at the proposal |
| `proposal_hidden` | Something is in front of it in every photograph Kumo compared closely. Name a frame to see it drawn as hidden |
| `proposal_outside_frame` | The frame you named does not show it. The message suggests one that does |
| `camera_inside_proposal` | The camera of the frame or view you named is inside something proposed, so there is nothing to see it from |
| `frame_out_of_range` | The scan has no such frame |
| `missing_pose`, `missing_calibration` | That frame has no usable camera position or lens data, so nothing can be placed on it |
| `nothing_scanned_there` | Nothing was scanned around the proposal, so there is no 3D view |
| `proposal_outside_view`, `proposal_outside_plan` | The view you passed looks elsewhere, or the proposal is too far away for the plan |
| `wrong_recording`, `changed_copy` | The proposal or the view belongs to another scan, or to another copy of this one |
| `missing_scale` | A video has no scale. Make the proposal on a scan |
| `empty_proposal`, `proposal_too_large` | The revision holds nothing, or more than 200 items or 2,000 path points |

With several pictures asked for, one that cannot be made is listed in `omitted` and the others are returned. A mistake in the request, such as a frame that does not exist, refuses the whole command and writes nothing.

## From an AI app

[Connected apps](connect.md) call `show_proposal` with a room, a proposal and an alternative. It returns all three pictures, or those named in `pictures`. Each comes with the `file` that [Kumo keeps for the reply](connect.md#where-the-pictures-go) and a `say` that tells what is visible, hidden or outside in it. The answer is shorter than the command's: it gives the shares and the camera, not the pixels of each item, and above 24 items only counts.

Three pictures together stay under 210,000 bytes each and one alone under 650,000, because some apps refuse a reply over 1 MB in total. If a crowded picture would be larger, it is made smaller and `shownScale` says by how much. Ask for one picture to look closely.

## For code

`answerOverlay` in `core/drawoverlay.ts` returns the results and their drawings. `core/overlaylabels.ts` places the names and numbers. `core/overlay.ts` holds what the pictures share: `uprightCamera` turns a stored frame into a camera for its upright picture, `sightFrom` answers whether a place can be seen, `traceAll` cuts each item into its visible and hidden parts, and `chooseFrame` and `chooseView` pick the pictures.
