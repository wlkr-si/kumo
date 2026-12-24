# Draw a home from several recordings

Ask “Show me how my rooms connect, and where you need a better view.” Walk through the rooms while recording, in as many recordings as you like. Kumo works out how they fit together.

```sh
./kumo home dist/home-1.kumo dist/home-2.kumo dist/home-3.kumo dist/home-4.kumo home.png
./kumo home Home home.png --from "Room 1" --to "Room 2"
./kumo home Home --from home-1/table-1 --to home-2/object-1 --json
```

Give a [place](places.md), or two or more rooms or scan paths. Without a picture path it only answers. It prints a short list, or everything as JSON with `--json`. An AI app gets the same answer and picture from `draw_home`. The recordings are only read, up to 12 at a time.

## Read the drawing

The marks are those of [the plan of one room](plan.md): black walls were seen, orange was worked out and hatching was never seen. In addition:

| Mark | Meaning |
| --- | --- |
| A separate drawing under its own heading | These recordings could not be joined, and the heading says why. Where they are drawn on the page says nothing about where they are |
| Blue | Two recordings differ about this, such as a chair that was moved. The text below says how |
| Black circle with a number | A better view is needed here. The list below says what to film |
| Green line | The route. Orange on it is floor nobody saw |

Everything is at one scale. A wall or table that several recordings saw is drawn once, from the recording that saw it best. Kumo never averages two of them.

## How recordings are joined

`joins` has one entry for each recording.

| `join` | Meaning |
| --- | --- |
| `saved` | You saved where it goes in this place, with [`map-space`](places.md) or [`align --save`](align.md) |
| `computed` | Kumo [fitted it](align.md) to the recording in `to` just now. `heldOutResidual` is how far apart the two put places that were kept out of the fit |
| `sets the frame` | Its own coordinates are used for its group |
| `refused` | It is drawn apart. `refused` has the code, the reason and `nextView`, the view that would settle it. When it fits several places, `look` names the frame and the thing that only one of them has |

A recording is fitted against every recording already in the group. It joins only if at least one fit holds, none of them says it fits several places, and all of them agree on where it goes. `contradictions` lists places where one recording saw a surface and the other saw something else or looked straight through.

**A join can still be wrong**, for example between two rooms with the same furniture. When one recording saw a wall and another looked straight through it, `disagreements` says so, the wall is blue and the join carries a `warning`. The same goes for a corner that two recordings put apart by more than the join allows. Check one distance with a tape before relying on a join.

A computed join is not saved. Kumo keeps the result in `~/Library/Caches/Kumo/alignments/`, or in `alignments` inside `KUMO_HOME`, so the next answer is quick. It holds recording IDs and numbers, no pictures. It is used only by the same build of Kumo and is removed after 90 days. To keep a join, use `./kumo places align PLACE RECORDING --to RECORDING --save`.

A saved join that stands on a mapping you later corrected is [stale](places.md#correct-a-mapping). Kumo says so, does not draw it, and fits the recording again.

## Rooms

The floor is split where a wall has a doorway or an opening, and where a camera walked through a gap at the end of a wall. A wide passage with no wall end beside it stays one room.

Each room and floor level has an `id`, such as `room-844485`. It comes from the first recording that shows the room, in the order they were linked, or by date when you name rooms. It stays the same when you open the home again or add a later recording, for the same version of Kumo. If a later recording shows that one room is really two, the larger part keeps the ID. The number in “Room 1” follows the same order.

Each room gives the floor that was seen, its walls and things with the recordings that show them, `drawPlan` for [`draw_plan`](plan.md) and `viewRoom` for [`view_room`](view.md). Those two use the coordinates of that one recording. Everything else is in the shared frame of its group.

Each opening says which rooms it joins, its width, and whether a camera went through it. An opening nobody walked through may be glass.

Recordings whose floors are more than 1.6 m apart in height are drawn as separate storeys.

## Route and distance

`--from` and `--to` each take a room such as `Room 1` or its ID, a thing or opening ID such as `home-1/table-1`, or a point as `X,Z` in the first group.

- `route` runs over floor a camera saw and through openings it saw, kept 0.2 m or more from walls and furniture where there is room. It gives the length, the bends, which recordings saw the floor of each part, and every stretch nobody saw. Such a stretch may be up to 0.6 m long. The route is for walking or for a cable on the floor. It does not promise that the way is clear at every height.
- `distance` is straight and level, between the middles of two things. If one recording shows both, it is read there and the join adds no error. Otherwise `joinErrorMetres` is what the join adds at those two places, [through its pivot](places.md#how-far-off-a-point-can-be). To read a thing in a certain recording, use the ID with that recording's name.

A size inside one recording never carries the error of a join.

## Refusals

| Code | What to do |
| --- | --- |
| `rooms_not_joined` | The two ends are in recordings that could not be joined. `nextView` says what to film |
| `no_route` | No floor that was seen joins them. Walk from one to the other in one recording, with the phone tipped down |
| `no_floor_seen` | No floor was seen beside that end. Film it, or choose another place |
| `unknown_spot` | Use a room, an ID from the answer or `X,Z` |
| `too_many_recordings` | Name up to 12 |
| `home_too_large` | The recordings spread too far for one page. Name fewer |

A recording that cannot be drawn, such as a video, is named in `leftOut` with the reason, and the rest is drawn.

## How far to trust it

This was checked on generated homes, including copies that were turned, moved up and down, roughened and partly mislabelled. No real home has been measured. Rooms come from the walls, so a wall the scan missed can make two rooms look like one, and a curtain or a tall cupboard can look like a wall.
