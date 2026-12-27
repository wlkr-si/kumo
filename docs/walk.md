# Walk through a home

Ask “Walk me through the home as it is and with the proposed changes.” Kumo joins the recordings, walks along floor a camera saw and draws every stop from one camera: from the scan and simplified, as it is and as proposed.

```sh
./kumo walk dist/home-1.kumo dist/home-2.kumo --from "Room 1" --to "Room 2" --pictures walk
./kumo walk home-1 home-2 --proposed "changes/new desk" --open
```

Give a [place](places.md) or the rooms to join, as in [`home`](home.md). The recordings and proposals are only read.

| Option | What it does |
| --- | --- |
| `--from SPOT --to SPOT` | The [route](home.md#route-and-distance) to walk. `--through SPOT`, repeated, gives several places in order. Without either, the walk visits every room. A room nobody saw a way to gets its looks at the end, off the path, and `say` names it |
| `--proposed PROPOSAL/LAYOUT` | Adds the home with that [layout](fit.md) or [proposal](proposals.md) in it. `@2` picks a revision and `ROOM/` in front says whose proposal it is. Repeat it for up to four, drawn together |
| `--cameras JSON_OR_FILE` | Your own cameras instead of a path: `[{"eye": [x, y, z], "target": [x, y, z], "fov": 62, "name": "From the sofa"}]`, in metres as in the home plan. With `"recording": "home-2"` they are in the coordinates of that recording |
| `--pictures NEW_FOLDER` | `strip.png` with every stop, and each stop alone |
| `--station N` | Only that stop, with `--look detailed`, `architectural` or `photograph` and `--state now` or `proposed` |
| `--page NEW.html` | One offline page to step through. `--open` makes it and opens it |
| `--ref JSON_OR_FILE` | Draws a saved walk again from its `reference`. Kumo finds the recordings through the place or the room folders. If it cannot, it names the file to give |

## Stops

Each room gets one to four looks, from at most two places, until the things listed in it and most of its seen walls are in a picture. After the first, a look that would show only bare wall is left out. There is a stop before and in each doorway or other opening, and more along the way, 1.5 m above the floor and looking where one walks. When a proposed thing would show in none of them, a stop that looks at it is added. `say` names a thing as in no picture only when next to nothing of it shows in any stop. It does not mention a thing that is cut off by the edge of a view.

The strip holds up to 12 stops. When there are more, `notInStrip` lists the ones to ask for by number.

## The two looks

| Look | What it is |
| --- | --- |
| `detailed` | The coloured depth points of all joined recordings. Where two recordings saw the same surface, the one that saw it more finely is drawn. They are never blended |
| `architectural` | Flat walls, floor and ceiling from the home plan, with their openings, and plain blocks for each thing. A table with air under it is a top on the legs that were seen. Where the height differs across a thing, it gets a block for each level: a desk and the screens on it, or the seat and the back of a chair |
| `photograph` | The nearest original photograph, when one was taken within 1 m and 35 degrees. It is from another place, so it does not line up exactly |

Both looks use one camera and one scale. Only the last is a photograph, and every picture says which it is.

| Mark | Meaning |
| --- | --- |
| Grey hatching | No recording saw this, in both looks |
| Blue with dots | Seen only from the other side, such as the back of a wall. What is behind it is not shown |
| Orange line | Worked out: where the seen part of a wall or block ends though the thing may go on, or an opening nobody walked through, which may be glass |
| Orange hatching | A wall Kumo worked out from what is beside it |
| Orange wall | It may be an open door |
| Violet | Something was seen here that the simple drawing leaves out |
| Pink | Proposed, and not in the home. A thin pale outline is behind something |

**The two looks agree on what was seen.** At every pixel the recorded points decide: where they show nothing, both looks are hatched, and where nobody saw whether a wall or a side is there, neither look shows what lies beyond it. A place counts as seen up to about 10 cm past the last recorded point, and gaps smaller than that are not hatched. A place that only a frame or two caught can be hatched, because stray points are left out.

A block is a box round what was seen, so its sides are straighter than the real ones and it can cover a little air. A thing that is not a box, such as an L-shaped counter, is cut into up to eight, so that none stands on floor that was seen. Things too small or unclear for [the home plan](home.md) get a block too when they stand free, with an ID such as `seen-1`. `simplified` lists the blocks, how many parts each has, and the small things left out. A doorway whose top was never seen is drawn open up to 1.95 m.

What a layout takes out or moves is cleared from every recording that saw it. What it hid is hatched, unless a camera saw it from elsewhere. The picture clears what stands on it too, and `say` names each of those with its size and height. [The fit check](fit.md#the-pictures) decides whether it can really go. A moved thing is drawn as a plain block at its new place.

When recordings are joined, `say` and the caption give the error of the join once it is over 3 cm: walls and things from two recordings can be that far out of line in one picture. A caption names only the recordings that show in it.

When a later recording looked through most of where a thing stood, it is gone: it is left out and `say` names it. A door that stood open is a tan panel where the scan saw it. It is left out where another recording looked or walked through that place, as on the home plan.

## The answer

`say` is ready to pass on. Each entry in `stations` has its camera, a sentence, the nearest photograph with its recording, frame and time, and:

- `share`: for each state and look, the part of the picture that is `notSeen`, `otherSideOnly` or `leftOut`. `apart` is the part drawn in both looks whose distance differs by more than 10 cm and 3%.
- `agreement`: door jambs, wall corners, wall ends and the top corners of tables and other things that show in the scan. Each is measured again from the depth points and compared with the simple model, in `pixels` of the 1200 × 900 picture and in `centimetres`. `metres` has both places in the home. `agrees` is false when one is more than 5 cm off, and `say` names the stop. It is `null` when no landmark shows, and when a single one does and the join is no better than those 5 cm.

Sentences name a room and a kind of thing, and the JSON has the IDs. They mention what was never recorded only when it is more than 5% of the view.

`reference` holds the title, the place, the recordings and how they were joined, the path and what was said about it, every camera and the revision of each layout. In a home with several floors, `recordings` identifies the scans drawn in the pictures and `anchors` identifies the other scans joined to that home. The anchors keep the walk in the same coordinates. Both lists use recording IDs, names, marks, transforms and a SHA-256 digest of each file. A reference stores no file paths.

Pass the whole answer or its `reference` to `./kumo walk --ref FILE`. The agent can pass `reference` back to `walk_home` on its own. You can supply the original files in any order if Kumo cannot find them. Kumo checks their identity and joins before drawing. The same version on the same Mac draws the same bytes. Earlier references still work when their recordings or saved place reproduce the original joins. They can only check what was saved, which may be limited to recording IDs, first-frame metadata and placement. If an older walk left out the floor that located it, ask for the walk again with all the recordings.

The first walk reads the complete files. Copies with identical bytes work, including renamed copies. A change to a picture, depth sample or other content makes a new walk necessary. The [local home cache](home.md) keeps up to 24 checksums in `walk-sums` for up to 90 days. Changing the file identity, size, modification time, status change time or Kumo build starts a fresh check.

When you ask `walk_home` for another stop, the agent server can reuse the most recent floor in memory. It checks the files, room identities and placements again. Adding equipment or a path uses the same recorded surfaces. Moving or removing a scanned object makes Kumo check those surfaces again for that layout. The [room points](view.md#reusing-room-points) can also be reused after restarting. Kumo builds the combined scene and any proposals from the current sources each time a new process opens the walk.

## How far to trust it

This was checked on generated homes against their exact shapes, with noise, half open doors and clutter, not on a measured real home. No walk drew a doorway shut or a wall where there was none, apart from edges: the side of a doorway can be a few centimetres off, and about 1 in 14 was more than 5 cm off, 32 cm at worst. The answer says so whenever the scan shows that side. A sparse part of a wall can be hatched although a frame saw it from a flat angle.

- Glass and mirrors are drawn as the phone saw them, so a mirror can look like an opening.
- Taking out a desk also clears a wall shelf or the top of a bookcase that the scan joined to it. They are hatched although they were recorded.
- A ceiling and the space round wall cabinets can have hatching where a camera did see them, up to about 7% of a view.
- A screen, a shelf over it and a bookcase beside it can be one block when the scan joins them, and a table with things under it can be drawn solid.
- A sloped ceiling is violet, because the simple model only has flat ones.
- Colours in the simple look are the average of what was scanned. Proposed colours and light are illustrative.
- A route is for walking and does not promise that the way is clear at every height.

## The page

It holds its pictures and needs no server. Step with the arrow keys, the slider or the dots on the path. Keys 1, 2 and 3 choose the look and P switches between as it is and proposed. It shows a real home, so treat a copy like the scans.

Agents use `window.kumo`: `stations`, `current`, `await kumo.show({ station, look, state })`, `next()` and `previous()`. Calls never throw. A failure resolves to `{ "error": { "kind", "code", "message" } }`.

## Refusals

| Code | What to do |
| --- | --- |
| `rooms_not_joined` | Two stops, or a layout and the walk, are in recordings that could not be joined. `nextView` says what to film |
| `no_route`, `door_in_the_way`, `no_floor_seen`, `join_in_doubt` | As for a [route](home.md#refusals) |
| `wrong_recording` | The layout was made on a recording that is not in this walk |
| `stale_join` | A saved walk rests on a join that has changed since. Ask for a new walk |
| `other_recordings` | You gave a recording that is not in the saved walk, or another one has been joined to its place since |
| `recording_needed` | Give the files it names beside the reference |
| `place_not_found` | The place of the saved walk is gone |
| `changed_recording` | The file is another copy of the recording than the one the walk was drawn from |
| `camera_inside` | A camera you gave stands in something that was scanned |
| `station_out_of_range` | Use a stop from the answer |

## From an AI app

[Connected apps](connect.md) get `walk_home`. It returns the strip, or one stop with `station`, and with `page` the file of the offline page. Pictures together stay under 1 MB. The strip takes 5 to 20 seconds and the page about 2 more for each stop. `seconds` says how long it took. If an app gives up first, ask for the page in a second call with `reference`: what was read is kept.

## For code

`core/massing.ts` makes the simple model and decides for every 5 cm of it whether a recording saw it, looked through it or never saw it. `core/walk.ts` joins the points, places the stops and compares the looks. `core/drawwalk.ts` draws the pages.
