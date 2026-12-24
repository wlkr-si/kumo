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
- `support` is what it stands or hangs on, with the gap. `unknown` means nothing was seen under it.
- `photographs` holds up to three views from clearly different directions, each with an inclusive box in upright pixels. `confidence` is lower with few views, one direction or few readings, and `why` says which.
- A distance is the shortest between surfaces that were seen. `at most` means the side facing the other was hidden. `space` says whether the camera saw the gap empty.
- Things that touch and look alike can be listed as one. Small, flat, shiny or hidden things can be missing. `leftOut` counts what was seen too poorly to list.

## Follow a cable

```
./kumo inventory trace ROOM --thing THING | --pixel frame,x,y [--pictures NEW_FOLDER]
```

Start from a thing, or from a pixel in the middle of a cable. Kumo follows its colour and depth through every photograph and returns the path in metres.

| End | Meaning |
| --- | --- |
| `contact seen` | At least two photographs show it meet `thing`, with nothing in front of the join |
| `disappears` | It goes behind `hiddenBy`. Where it goes from there is unknown. |
| `lost` | It stops short, stops in plain view or leaves every photograph. `why` says which. |

**Only `verified` is a connection.** It needs one unbroken seen path and a contact seen at both ends. Everything else is `unproven`, with the reason. A cable that goes behind a cabinet and one like it that comes out on the other side are two cables. The second is in `notJoined` with the length of the gap that Kumo could not follow. If two cables that look alike meet or cross, neither is verified, and `meetsLookAlikes` says where. A table or seat a cable ends on is never a connection.

In the pictures a cable that was seen is blue with a white edge. A filled dot is a contact, a ring is where it goes out of sight and a cross is where it was lost. Pink is kept for proposals and orange for what was worked out. A photograph shows only the part of the cable visible in it.

What it cannot tell:

- A gap or a loose end closer than about 2 cm can look like a join.
- A cable much thinner than one depth reading, about 1 cm wide at 2 m, or the colour of what is behind it is not found. Finding nothing does not prove that nothing is connected.
- A connection shows that a cable reaches both things, not that it carries power or data.

## Match a later scan

```
./kumo inventory match EARLIER LATER [--place PLACE] [--pair EARLIER_THING,LATER_THING]
```

Both scans must be [aligned in one place](places.md). Without that Kumo refuses, because looks alone do not decide.

- `same`: it is at the same place, with a size and colour that fit.
- `moved`: it is the only unmatched thing of that size and colour, and the later scan saw its old place empty. An identical one swapped in would look the same.
- `uncertain`: more than one fits, or the old place was not seen. `alternatives` keeps each with its evidence.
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
- A correction remembers where its thing was and how big. If a later version of Kumo finds something else there, the correction is kept, not applied and listed in `notApplied`.
- Repeating a correction succeeds with `changed: false`. Notes made on a copy with other bytes are not applied.

AI apps get one writing tool for all of this. It can only add to these notes, it is always marked as made by an agent and everything it adds can be undone.
