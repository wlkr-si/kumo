# List every thing and follow a cable

“What is connected to my computer and where is everything?” Kumo lists the separate things in a scan, with a size, a place and photographs for each, and follows cables between them. It does not know what a computer is. It shows a labelled picture of each thing, and you or your agent say what they are. The scan is never changed.

```sh
./kumo inventory list dist/equipment-1.kumo --picture things.png
./kumo inventory name dist/equipment-1.kumo thing-5 Computer --by person
./kumo inventory trace dist/equipment-1.kumo --thing Computer --pictures cables
```

Give a scan's path or its [room name or ID](rooms.md). Answers are JSON. [An AI app](connect.md) does the same with `list_things`, `trace_cable`, `match_things` and `correct_things`.

## List and look

| Command | Answer |
| --- | --- |
| `list ROOM [--picture NEW.png] [--page N]` | Every thing, and one crop of each on a sheet |
| `show ROOM THING [--pictures NEW_FOLDER]` | One thing, on the plan and in its photographs |
| `show ROOM THING OTHER [--frame N]` | The distance between two, and which is in front in that photograph |
| `show ROOM THING OTHER --eye x,y,z --target x,y,z` | The same from any place |
| `which ROOM --pixel frame,x,y` | Which listed thing is at an upright picture pixel |

- Tables and seats keep [the plan's](plan.md) IDs. Everything else is `thing-1` onwards. IDs stay the same each time the same version of Kumo reads the same scan. `plan` names the object it belongs to in the plan, where there is one.
- `size` has a likely range for each side. `at least` means an end was not seen, and `hiddenSides` says which. Sizes come from depth, so they can differ slightly from the plan's, which come from the mesh.
- `support` is what it stands or hangs on, with the gap. `worked out` means the floor under it was hidden and Kumo used the plan's floor, because its sides or legs reach down to it. `unknown` means nothing was seen under it.
- `photographs` holds up to three views from clearly different directions, each with an inclusive box in upright pixels. `confidence` is lower with few views, one direction or few readings, and `why` says which.
- A distance is the shortest between surfaces that were seen. `at most` means the side facing the other was hidden. `space` says whether the camera saw the gap empty.
- A side that stops where a touching neighbour begins was not seen to end. The size says `at least`, `hiddenSides` names the side, `mayBeOneWith` names the neighbour and `confidence` is never high. A seat that seems to stand on a table gets the same doubt.
- `mayBeOneWith` names listed things it touches closely. Look at both before you count them. Two things that touch are listed apart when their colour and shape say so. When Kumo cannot tell, `why` says it may be more than one thing and `confidence` is never high. Two touching things of one colour and one height can still be listed as one.
- Small, flat, shiny or hidden things can be missing. `leftOut` counts what is not listed and `leftOutAs` says why: seen too poorly, or a piece of wall, ceiling or other part of the building.
- When part of the mesh cannot be read it is left out and `note` says so, because a table or seat there may be missing or listed as something else.

## Follow a cable

```
./kumo inventory trace ROOM --thing THING | --pixel frame,x,y [--picture NEW.png] [--pictures NEW_FOLDER]
```

Start from a thing, or from a pixel in the middle of a cable. Kumo follows its colour and depth through every photograph and returns the path in metres. `--picture` saves the photograph with the cable marked.

Most real cables are too thin for the depth sensor. From a pixel, Kumo then follows the cable in [the full photographs](#follow-a-thin-cable) instead.

| End | Meaning |
| --- | --- |
| `contact seen` | At least two photographs show it meet `thing`, with nothing in front of the join. `join` says how: `ends at its side`, `lies on it` or `unclear` |
| `disappears` | It goes behind `hiddenBy`. Where it goes from there is unknown. |
| `lost` | It stops short, stops in plain view or leaves every photograph. `why` says which. |

**Only `verified` is a connection.** It needs one unbroken seen path and both ends seen to stop at the side of a different thing. An end that lies on a thing touches it and proves nothing. Everything else is `unproven`, with the reason. A cable that goes behind a cabinet and one like it that comes out on the other side are two cables. The second is in `notJoined` with the length of the gap that Kumo could not follow. If two cables that look alike meet or cross, neither is verified, and `meetsLookAlikes` says where. A path over something of the cable's colour that is wider or flatter than the cable is not proven either, because a gap there would not show. A table or seat a cable ends on is never a connection.

In the pictures a cable that was seen is blue with a white edge. A filled dot is an end at a thing's side, a ring is where it goes out of sight and a cross is where it was lost or only lies on something. Pink is kept for proposals and orange for what was worked out. A photograph shows only the part of the cable visible in it.

### Follow a thin cable

**What to expect:** in an ordinary room a trace is a help for your eye, seldom proof. You get a photograph with the cable marked, how far Kumo could follow it and where it lost it. `unproven` is the usual answer, and often only part of the cable is followed. Look at the marked picture before you rely on it.

```sh
./kumo picture ROOM look.png --frame 12 --grid
./kumo inventory trace ROOM --pixel 12,830,687 --picture marked.png
```

When you start from a pixel and the depth way does not prove the connection, Kumo follows the two edges of the cable in the photograph you picked. It places the cable in the room from the depth beside it and carries on in up to about 20 photographs that show the same stretch. The answer has `followed`:

| Field | Meaning |
| --- | --- |
| `say` | How far it was followed, and what happened at each end |
| `onlyInPicture` | `true` when nothing shows how far away the cable is, or only a short piece shows. Then `seenLength` has no numbers and `path` is empty. Each end gives its pixel in `photograph` and, where it can be told, the thing that begins there. |
| `betterPhotograph` | Another photograph and pixel that show more of it, when there is one |
| `together` | `true` when two or more cables run together there. Kumo cannot say which one goes where. |
| `stretches` | Each part of the path, and in how many photographs it was seen there |
| `withinMetres` | How far off the path may be where the cable lies on a surface. It is wider than for the depth way. |
| `notPlaced` | The share that was followed in a photograph but not placed in the room, because the depth jumps beside it or other photographs show it hangs in front of what is behind it. |
| `crossings` | Where a strand that looks the same meets it or runs beside it, something covers it for a short way, or there may be a gap |

- The marked photograph has a thin blue line on each side of the cable, so you can check it by eye. A jump to another cable is easiest to see there. It can happen where a cable ends beside one that looks the same.
- It goes straight on where two cables cross at a clear angle. It stops, and says so, where they meet at a small angle or run against each other, where the cable gets too faint or blurred, where its colour or one side of it changes so that it looks like an edge, and at the edge of the last useful photograph.
- Two cables that touch and look alike can still be followed as one when no line shows between them.
- `verified` also needs photographs from different places that agree on all of it, no crossing, and both ends seen at the side of a different thing.
- Kumo refuses only when it finds nothing like a cable: less than about 30 pixels, something far too wide, or an edge. A line as straight as a ruler, or one with a different background on each side, is refused as an edge or a groove. If your cable is pulled tight or lies along an edge, pick a place where it bends and the same background shows on both sides.

What it cannot tell:

- A gap or a loose end closer than about 2 cm can look like a join. From a pixel Kumo looks closer and wants a photograph of the join from the side, but a gap of a few millimetres can still look whole.
- A flat strip or seam of the cable's colour and width can hide a long gap. Before Kumo says `verified` it looks along the whole path, in depth and in the photographs, for a stretch that lies flat or changes width. It then says `unproven` and names the photograph to look at. A strip that is as wide as the cable and too thin a cable for the depth sensor cannot be told apart.
- A cable about the colour of what is behind it, or less than about 3 pixels wide in the photograph, is not found. Neither is one much thinner than a depth reading, about 1 cm wide at 2 m, when you start from a thing instead of a pixel. Finding nothing does not prove that nothing is connected.
- Where many strands that look alike run together Kumo refuses with `cables_too_tangled`. Start again from a pixel on one cable where it runs alone. `notFollowed` says when an answer leaves out tangles or shorter cables.
- A connection shows that a cable reaches both things, not that it carries power or data.

## Match a later scan

```
./kumo inventory match EARLIER LATER [--place PLACE] [--pair EARLIER_THING,LATER_THING]
```

Both scans must be [aligned in one place](places.md). Without that Kumo refuses, because looks alone do not decide.

- `same`: it is at the same place, with a size and colour that fit.
- `moved`: it is the only unmatched thing of that size and colour, and the later scan saw its old place empty. An identical one swapped in would look the same.
- `uncertain`: more than one fits, two later things fit the same earlier one, or the old place was not seen. One earlier thing is matched to at most one later thing. `alternatives` keeps each with its evidence.
- `not listed before`: nothing earlier fits. The evidence says whether the earlier scan saw the place empty.

`missing` lists earlier things that were not found: `no longer there` if the place was seen empty, `not seen` if it was hidden or outside every photograph. `--pair` checks one match, and refuses two things that only look alike.

## Name and correct

```
./kumo inventory name ROOM THING NAME [--what TEXT]
./kumo inventory merge ROOM THING THING...
./kumo inventory split ROOM THING --above HEIGHT | --box x0,y0,z0,x1,y1,z1
./kumo inventory reject ROOM THING --recording OTHER_RECORDING_ID --other THING_THERE
./kumo inventory undo ROOM EDIT
./kumo inventory edit ROOM --file JSON_OR_FILE
./kumo inventory history ROOM
```

Each needs `--by person` or `--by agent`, and takes `--as NAME`, `--why TEXT`, `--dry-run` and `--revision N`, which refuses if someone changed the notes since. Heights and boxes are in the scan's own metres, Y up. `edit` takes a list and saves all of it or none:

```json
[
  { "name": "thing-5", "as": "Computer", "what": "desktop computer" },
  { "merge": ["thing-8", "thing-13"], "why": "One printer on its stand" },
  { "undo": "edit-1a2b3c4d" }
]
```

- Corrections live in the `things` folder beside Kumo's settings, one file for each recording. They never change a scan or a measured value. A merged or split thing gets its own measurements from the same readings, and undoing it brings back the old ones.
- Every correction keeps who made it and when. `undo` adds to the history and removes nothing.
- A correction remembers where its thing was and how big. If that thing was since merged, split or undone, or a later version of Kumo finds something else there, the correction is kept, not applied and listed in `notApplied`.
- A rejection needs both scans, because Kumo checks that the other thing exists. If the other thing is later merged or split, the rejection is listed in `notApplied` and no longer bars a match.
- Repeating a correction succeeds with `changed: false`. Notes made on a copy with other bytes are not applied.

AI apps get one writing tool for all of this. It can only add to these notes, it is always marked as made by an agent and everything it adds can be undone.
