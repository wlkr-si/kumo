# See what changed

“What changed since the last scan? Which parts of my plan are stale?” Scan the place again, all of it or a part. Kumo compares two recordings and says what moved, what is gone, what is new, what nobody looked at again, and which saved plans still hold.

```sh
./kumo changes Home
./kumo changes Home home-1 home-5 --plan plan.png --photographs pairs.png
./kumo changes home-1 home-5 --json
```

Give a [place](places.md), and Kumo takes its newest scan and the last one before it that walked through the same rooms. Name an earlier and a later one to choose, by room name, path or ID. In a place, a time such as `2027-01-05T09:30:00Z` takes the last scan made by then. The scans and everything you saved are only read. An AI app gets the same answer from `what_changed`.

## Read the answer

The first lines say what was **not** looked at. Read them before the rest: nothing is known about those things. Kumo says that nothing changed only about what both recordings saw.

| Word | Meaning |
| --- | --- |
| `moved` | Its old place was seen empty later, its new place was seen empty before, and only this thing has its size and colour. An identical one swapped in would look the same |
| `gone` | The later recording looked straight through the place where it stood |
| `new` | The earlier recording looked straight through the place where it stands |
| `same` | It stands where it stood, or the later recording saw the same shape and colour there |
| `not seen` | One of the recordings did not look there, or something was in front. `hiddenBy` names what. The thing may still be there |
| `unsure` | What was seen does not settle it. The answer names every candidate and why, the likeliest change first |
| `closed now`, `open now` | A door, a wall or an opening that differs |

**Unsure is spelled out only where something may have changed.** Where the two scans told things apart differently, but the same surfaces and colours still stand, one sentence gives the number. In the JSON those places have `stillThere`. The wall, the floor and the thing it stood on do not count as such a surface.

**A flat thing may be gone.** When a thing stands out from the wall or from what it stands on by less than the join and the depth can settle, about 5 to 9 cm, Kumo cannot tell it from what is behind it. It says that the thing may be gone, and every plan on it is `check again`. Compare the photographs.

**Gone needs seen empty space.** Kumo takes points on the surface of the thing and asks whether the later depth readings passed through at least half of them and met almost none. It asks again with the place moved by as much as the join and the scans may be off, and every answer must agree. A thing that is only out of view, or behind something, is `not seen`.

Each change has photographs in pairs, taken from close to the same camera, with the place marked in both. Look at them before you act on a change.

IDs such as `table-1` belong to the recording they are listed under. The `table-1` of the other recording may be another table.

## The picture

`--plan` draws the earlier plan with the changes on it, without colour, so it reads the same in grey.

| Mark | Meaning |
| --- | --- |
| Pale box | Unchanged |
| Dashed box, hollow number | Stood here. An arrow leads to where it stands now |
| Dashed box with a cross | Gone |
| Thick box, black number | New, or moved to here |
| Dotted box | Unsure |
| Pale box without a number | Listed differently in the two scans, and the same surfaces still stand |
| Thick double line in a wall | Closed now. A dashed line is open now |
| Hatching, grey walls and thin boxes | Not looked at again |

`--photographs` puts up to five pairs on one sheet, the earlier photograph on the left, with the numbers of the plan.

## What still holds

`standing` goes through what was saved: names given to things, [proposals](proposals.md) with their equipment, points and [routes](routes.md), [layouts](objects.md), sensor readings, the join itself and sizes you pass with `--size JSON_OR_FILE`. Each has a verdict, the reason, and what it rests on.

| Verdict | Meaning |
| --- | --- |
| `still holds` | What it rests on was seen again and is unchanged, and its own place was seen again and is free |
| `check again` | Nobody looked at it again, or only at part, or something may touch it, so it is **neither confirmed nor broken** |
| `no longer holds` | What it rests on moved or is gone, something stands in its place, or it runs through a door that is closed now |

- **One unseen stretch is enough.** When 10 cm or more in a row was not looked at again, the verdict is `check again`, with the length of the stretch and where it is.
- **Things beside it count.** A new, moved or unsure thing within 8 cm gives `check again`.
- **A size is measured again** from the same places in the later recording, and the answer says the new number. It holds only when both ends were found and the size changed by less than its own error, 2 to 5 cm. The answer says how small a shift would not show. A size whose ends cannot be found again is `check again`, and so is one on a thing that moved.
- **A planned move is done** when the thing stands within 3 cm of the plan, plus the error of the join. Otherwise it moved part of the way, and the answer gives both distances.
- **A rough join confirms nothing.** Where the join may be off by more than 15 cm, a plan is at best `check again`.
- **A marked point, the end of a cable and the end of a size** need the surface they were on. When that was not seen again at the same place, or stands out from the wall too little to be listed, the verdict is `check again`.
- **What was not checked is named.** `notChecked` lists plans on another copy or recording, hidden alternatives and damaged records, with what to do.

Nothing saved is changed or deleted. An earlier proposal, route or home plan opens exactly as before. Only plans made on the earlier recording are checked. For the others, the answer names the recording to give as the earlier one. Kumo looks for changes along a route and does not work out its clearance again. Run `./kumo route` on a new scan for that. A plan drawn from the scan each time, such as [`plan`](plan.md), is not saved and is not listed.

## How the two are joined

In a place, Kumo uses the space mappings you saved. Without one it [fits the two scans together itself](align.md) and saves nothing. That fit is strict, so a short scan of a room where much has changed can be refused with `unknown_alignment`. Then point out landmarks.

### Landmarks

A landmark is one fixed place that both recordings show, such as a corner of a door frame, a window, a hung picture or a socket. Look at both with [`picture --grid`](ask.md), and give the frame and upright picture pixel in the earlier recording, then in the later one:

```sh
./kumo changes home-1 home-5 --landmark 3,111,59/7,41,61 --landmark 3,144,93/7,82,99 \
  --landmark 4,227,26/7,247,49 --landmark 3,171,192/7,116,210
```

- Give 3 to 12. With four or more, Kumo can name a wrong one. Five on two walls are better.
- Mark sharp corners just inside the edge, at least 0.8 m apart, some higher than others. Do not use furniture, because it may have moved.
- Kumo reads each point from the depth and fits heading and position. It does not change the scale or the tilt. `join` gives how far each pair is off and the error that follows from it. A wider error leaves more `unsure`.
- Walls alone never confirm landmarks, because a room can look the same turned half round. At least two things that did not move have to stand where the fit puts them, and they must not fit as well with the room turned or mirrored. Without them nothing is called gone, new or moved, no plan holds, and `--save` is refused. Then mark places beside something that is only on one side of the room.
- The fit is used for this answer only. In a place, `--save` keeps it as a `stated` [mapping](places.md) with the pairs as its evidence, and `--save --dry-run` shows what would be saved. The earlier recording must already have its place there.

An AI app does this by itself: it looks at both recordings, marks the places and asks again.

### When a join is wrong or old

- **A wrong join is refused.** When walls and unchanged things all seem shifted or turned the same way, the join is off and not the things: `join_in_doubt`. When too little agrees with the join, Kumo calls nothing gone, new or moved.
- **A join that is a little off** is believed only as far as unchanged walls and things agree with it. What is left over widens its error, and the answer says how much. A join turned by 2 or 3 degrees leaves more to check again and calls nothing moved.
- **A corrected mapping** makes home plans, routes and distances across recordings that used the old one stale. They are listed with the version they used. A proposal stays right inside its own recording, and the answer says how far its place in the home moved. `./kumo places show PLACE RECORDING --time S --space VERSION` still reads the old one.
- **A camera that moved** ends the validity of its mapping. A mapping used outside that time is refused with `outside_validity`.

## Sensor readings

```sh
./kumo readings add Home door.csv --source "Door sensor" --recording home-1 --point=-0.05,1,0
./kumo readings clock "Door sensor" --zone=-05:00 --ahead 90 --within 5 --by measured --evidence "Compared with the kitchen clock"
./kumo readings show "Door sensor"
```

A CSV file names its columns in the first line. A JSON file holds a list of objects with the same names.

| Column | Meaning |
| --- | --- |
| `time` | Required. A date and time with or without its zone, or plain seconds |
| `value` | Required. A number or a word |
| `unit` | Or `--unit` for the whole file. Without either it stays unknown |
| `recording` with `thing`, or with `x`, `y`, `z`, or alone | Where it was taken, in that recording's own metres. Or `--recording`, `--thing` and `--point` for the whole file |
| `second` | The second of the recording at which that point was seen. Needed when its mapping covers only part of it |

Kumo keeps the original file byte for byte with its checksum, and the mapping that placed each reading. The same file from the same source is added once. `remove` hides a set and `restore` brings it back.

**The clock is never guessed.** A time without a zone, seconds without a start, or a sensor clock nobody compared with the clock of the place is `clock unknown`. State what you know with `readings clock`:

- `--zone` for times without one, as hours from UTC. Kumo does not work out summer time.
- `--zero` for the moment at which plain seconds start.
- `--ahead` for how many seconds the sensor's clock is ahead, below zero when it is behind, and `--within` for the error of that.

Each statement is a new version and keeps the earlier ones. For every reading and recording the answer lists the `possible` orders: `before`, `during` and `after`. Only one means it is decided. With a stated error that overlaps a recording, more than one stays, and Kumo says so. The recordings need [`map-clock`](places.md) with `--within` as well.

## What it cannot tell

- A thing shifted by less than about 12 cm counts as unchanged, and so does one turned on the spot. With a join worse than 6 cm the limit is twice its error.
- Another thing of the same colour in the same place counts as unchanged when it is up to about a third bigger or smaller. So can one of another shape with the same colour and size, such as a small table in place of a box.
- Something new that Kumo did not list is noticed on a planned place only when it is about 10 cm or bigger there.
- Depth does not settle flat things such as papers, rugs and pictures. Kumo notices when the colour at their place differs and says `unsure`.
- Kumo lists things by shape. Things that touch may be listed as one, and very small ones not at all. See [the inventory](inventory.md).
- Depth passes through glass, so a glass thing can look gone. A mirror shows the room behind it, so a new one can look like an opening, and things in front of it can look gone.
- An opened door is missed when the depth sensor reaches nothing behind it, such as a wall more than 5 m away.
- Two scans are compared at a time. `notCompared` names the others in the place.

## How far to trust it

This was checked on generated rooms. No real home has been compared by someone who knew what had changed. Expect many `unsure` places in a cluttered real room: things that hang flat on a wall, lie against something or were told apart differently in the two scans often cannot be settled. Read them as "look at the photographs", not as changes.

400 random pairs of rooms had clutter, wrong and patchy labels, noisy depth, heights that drifted by up to 4 cm, a different light and a later scan of only part of the room. Some things were pushed by 2 to 20 cm, and some were swapped for one of another colour or size.

| Claim | Result |
| --- | --- |
| `gone`, 581 times | None was still there |
| `new`, 533 times | None had been there before |
| `moved`, 105 times | One was wrong, and five were another thing of about the same size and colour |
| 773 things that moved or went, with their place in view | 601 were named. 102 were never listed in the earlier scan, 35 were unsure and 35 were too flat |
| 141 doors opened or shut in view | 133 were noticed, and none was claimed that had not changed |
| `still holds`, 1,083 times | One was wrong. A leg of a new table that Kumo had not listed stood in the place |
| 102 places counted in one sentence as still standing | None had a real change that is spelled out nowhere else |
| 188 things swapped for another in place | One white cabinet swapped for a grey one was called `same`, and so were some of the 45 that differed only in size |

`still holds` is strict. It was given to 55% of the planned things, 47% of the routes and 13% of the sizes that were truly fine and seen again. The rest were `check again`, and 121 of 2,640 were called broken, mostly because something beside them had gone or arrived.

With joins turned by 1 to 3 degrees more than they stated, 8 of 120 pairs were refused. The others gave 314 `gone`, `new` and `moved` claims, and none was false. `still holds` was wrong once in 276, for a place that was seen again only in part.

Another 100 pairs with [landmarks](#landmarks) picked up to 1% of the picture width off, and 60 with up to 2%, gave 269 `gone` and `new` claims, and none was false. One `moved` was another chair of the same kind. In 37 of the 160 pairs a pick had landed on something else or the places were badly spread, and Kumo refused. With one wrong landmark among four, all 60 were refused, 58 of them naming exactly that one. Landmarks from two different rooms, on the corners of like door frames, gave no claim in 57 pairs.

About one thing in five was `unsure`. Of 120 pairs joined wrongly on purpose, by 0.3 m or 5 degrees, 115 were refused and nothing was called gone in the other 5.

## Refusals

| Code | What to do |
| --- | --- |
| `unknown_alignment` | Kumo cannot tell how the two fit. Give [landmarks](#landmarks) that both show. With `--save` it means that the earlier recording has no place yet |
| `landmarks_disagree` | One pair does not show the same place. The message names it and says how far off it is. Look again and correct it |
| `landmarks_too_close`, `landmarks_in_line`, `too_few_landmarks` | Add places further apart, off the line, or more of them |
| `landmarks_not_confirmed` | The room could be turned round, or too little agrees, so `--save` wrote nothing. Add landmarks beside something that is only on one side |
| `join_in_doubt` | The join is off by the distance in the message. Correct it, or pick the landmarks again |
| `stale_alignment` | The join rests on a mapping that was corrected. Align that recording again |
| `outside_validity` | The mapping holds for only part of the recording. Map the rest, or map it again with `--whole` |
| `wrong_order` | The later recording was made first. Give them the other way round |
| `nothing_to_compare`, `no_recording_then` | The place has no second scan, or none by that time |
| `invalid_readings` | The file cannot be read. The message names the line |
| `readings_damaged` | The kept original was changed. Add the file again |

Readings are kept in `readings` inside `~/Library/Application Support/Kumo`, or inside `KUMO_HOME` when that is set.
