# Compare places for routers

“Where should my two routers go? Show me why.” Kumo estimates the signal over the floor you recorded for each layout, measures the cable, and ranks the layouts only when the ranking survives what nobody knows about the walls. Nothing here is a measurement of signal.

```sh
./kumo network dist/home-1.kumo dist/home-2.kumo --file layouts.json coverage.png
./kumo network Home --file layouts.json --proposal routers --json
```

Give a [place](places.md) or the rooms, as in [`home`](home.md). `layouts.json` says what to compare:

```json
{
  "targets": ["Room 2"],
  "equipment": { "band": "5", "powerDbm": 20, "antennaDbi": 0 },
  "entry": { "at": "home-1/table-1", "known": "told" },
  "layouts": [
    {
      "name": "Both in Room 1",
      "routers": [{ "at": "home-1/table-1" }, { "at": "home-1/object-4", "height": 0.5 }]
    },
    {
      "name": "One in each room",
      "routers": [{ "at": "home-1/table-1" }, { "at": "home-1/table-2", "backhaul": "cable" }]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `targets` | The areas that matter, up to 8. A room such as `Room 2`, or `{"at", "within", "name"}` for the floor within some metres of a place, 1 unless you say otherwise |
| `equipment` | `band` is `2.4`, `5` or `6` GHz. Without a value, 5 GHz, 20 dBm and 0 dBi are assumed, and the answer says so. The antenna is taken to send the same in every direction |
| `entry` | Where the internet comes in, and whether that was `seen`, `told` or `assumed`. Leave it out if nobody knows |
| `layouts` | 1 to 4, each with 1 to 3 routers. `backhaul` says how a router reaches the one that is wired to the entry: `cable` or `wireless`. Leave it out for that one. If several have none, Kumo wires the one that needs the least cable |
| `walls` | What someone found a wall to be: `{"id", "is": ["brick"], "because"}`. `all` stands for every wall that has no statement of its own. Two statements about one wall, through either of its faces, count as one when they agree and are refused when they do not |
| `floors` | What someone found the floors between storeys to be: `{"is": ["timber"], "because"}`, or `concrete` |
| `readings` | What a phone measured. See [readings](#readings) |
| `enoughDbm`, `receiverHeight` | The level to reach, -67 dBm, and the height of the phone, 1 m |

A place is a thing or a room from the home plan, a point `"x,z"` in that plan, or `{"recording", "at": [x, y, z]}` in the coordinates of one recording. A router placed on a thing stands on top of it. `height` is metres above the floor. At a bare point it is assumed to be 1 m unless you give it.

**Every layout gets the same targets, equipment and entry.** A layout may state its own, but if they differ the comparison is refused with `layouts_not_alike`, which names the difference. The order in which you list layouts, targets, routers and walls changes nothing.

## Read the picture

There is one map for each layout, all at one scale with one legend. Darker blue is a stronger estimated signal, in steps of 10 dB, which is about as fine as the method allows. Hatching was never seen and has no estimate. Pink is proposed: a disc is a router, a line is cable and a dashed line is a wireless link. A white diamond is a measured reading and a grey one a made-up reading, each with the estimate for the same router beside it. A black **A** and **B** are where to measure to settle an open question. A ring marks a target that is not a whole room.

The map shows the middle estimate over the wall materials. The text below it gives the level reached over 90% of the seen floor of each target, with the range that holds in 9 of 10 trials. Beside a cable it says how much of the run is blocked or unknown, or that nobody checked it.

## How the signal is estimated

The power sent, less the loss of open space, less the loss of every wall, door and floor on the straight line from router to phone.

- **Distance** uses equation 2 of [ITU-R P.1238-13](https://www.itu.int/rec/R-REC-P.1238-13-202509-I/en) with a coefficient of 20, its value for a clear line and for large rooms. Closer than 1 m counts as 1 m.
- **Walls** are counted one at a time, as in a multi-wall model. The loss of each comes from the slab formula and the material table of [ITU-R P.2040-4](https://www.itu.int/rec/R-REC-P.2040-4-202509-I/en), straight on and averaged over the band. The thickness is the one scanned when one recording shows both faces, or two that are joined to within 0.03 m. Otherwise it is 0.1 to 0.2 m, assumed. The error of a join never makes a wall thicker. Plasterboard is taken as two 12.5 mm boards with air between them.
- **Floors** between storeys are tried as timber and as concrete. For models that count floors one by one P.1238-13 gives one figure: 20 dB at 5.2 GHz for reinforced concrete with a suspended false ceiling. Kumo uses 17 to 23. Lamps in that ceiling raise it to 30 and air ducts to 36, which Kumo does not try. It gives no such figure for timber or for 2.4 GHz. So timber takes the value for a house from table 5, 5 dB at 2.4 GHz and 7 at 5 GHz, and concrete at 2.4 GHz runs from the 10 dB for an apartment there to 20. 6 GHz takes the values of 5 GHz.
- **The error of the method** is the spread in table 2 of P.1238-13: 3.68 dB in the open and 5.01 dB behind something. Those are from offices, because the table has none for homes. How far two routers in one home share an error is not known. So half of the trials let routers near each other share it and half give each router its own. The answer gives the shares of whichever half is less sure of the leader. How far a shared error reaches is the 6 m that [3GPP TR 38.901](https://www.etsi.org/deliver/etsi_TR/138900_138999/138901/14.00.00_60/tr_138901v140000p.pdf) table 7.5-6 gives for indoor offices behind something. Each router keeps its own place and its own walls. Routers within 0.5 m of each other with no wall between count as the better one of them alone, because the hard edge of a doorway in this method would otherwise reward standing side by side.

The formulas were checked against their sources. Concrete 0.5 m thick at 1 GHz comes to 17.9 dB, where figure 6 of P.2040-4 shows about 18, and 1 m comes to 34.4 dB, where it shows about 34.5. Concrete 0.1 m thick comes to 8.1 dB at 2.4 GHz and 13.3 dB at 5.2 GHz, where P.1238-13 lists 10 and 13 for a concrete wall in an apartment.

## What it does not know

**A scan does not show what a wall is made of.** Kumo runs 4,000 trials. Each trial picks plasterboard, brick or concrete for every wall, open or shut for every doorway up to 1.2 m wide, and an error for each router and room. It also moves and turns each recording with the walls, routers and sampled points it supplies. If B fits against A and C against B, a change at the first join carries B and C together. The second join adds only the movement of C relative to B. Saved placements vary independently. A fit that cannot be traced to a parent uses the full placement error. An unknown error still prevents ranking. In half of them every wall is of the same material. The materials count equally, because Kumo knows nothing about them.

Left out are reflections, signal bending round a doorway, metal, mirrors, foil, pipes, people and furniture beyond the general error. So the signal behind a heavy wall can be better than estimated, and behind metal much worse. A half wall counts as a whole one. Neighbouring networks, speed and the weaker transmitter in a phone are not estimated. Levels below -90 dBm are given as -90.

The walls that wireless links and readings pass through are tried and named in the same way. A wall that fewer than 1 in 20 places of a target look through is tried but not named.

`missing` names what nobody has shown: the internet entry, power sockets, the walls, what is inside them, whether you may drill, and floor or space that was never seen. When the line to a target passes through space nobody recorded, a wall is tried there in half of the trials.

`missing` also says when a wall the signal crosses may be an open door or glass, as [the home plan](home.md) marks it. Such a wall is tried like any other, as if it stays where it was seen. A recording that could not be joined to the others is named there with the reason, such as `heights_disagree`.

## The ranking

A layout is as good as its weakest target. `ranking.result` is `ranked` only when one layout comes out ahead

- in at least 90 of 100 trials,
- in at least 80 of 100 with any one wall held at any material it could be,
- by 3 dB or more,
- also by the general office formula of P.1238, which does not count walls, unless every wall that matters is known, and
- nothing the ranking rests on is unknown or contradicted: no recording has an unknown join error, no join is loose enough to change which walls stand in between, and no reading speaks against the estimate.

Less than 1 dB apart counts as no difference in a trial. When something is unknown or contradicted, the answer gives no shares at all.

Otherwise it is `cannot_rank`, with a `reason`:

| Reason | Meaning |
| --- | --- |
| `walls_decide` | The order changes with what one wall or floor is made of, or with one door, with a layout ahead in at least 55 of 100 trials either way. `decidedBy` names it and `settle` says how to find out: look, knock, or measure at the two marked spots, with the estimated drop for each material |
| `walls_matter` | One wall matters most: with one of its materials a layout comes out clearly ahead, and with the others none does |
| `too_close` | The difference is under 3 dB, less than the method can tell |
| `not_often_enough` | One is ahead by 3 dB or more in the middle trial, but in fewer than 90 of 100 |
| `methods_differ` | The general formula prefers another layout |
| `readings_contradict` | Readings do not fit the estimate |
| `equipment_differs` | Readings are all weaker or stronger by about the same, so the power, phone or band is not as assumed |
| `join_unknown` | A recording is joined to the others with an unknown error, whether or not a router or target was named in it |
| `join_loose` | A change within the placement error changes a wall crossing on a path to a target or between two wirelessly linked routers |

### Where to check a join

If you know the location in a particular recording, give the target as `{"name":"Desk","at":{"recording":"home-1","at":[1.2,0.8,0.4]},"within":1}`. During placement trials the sampled points follow that recording wherever it saw the floor. A point seen only in another walk still follows that walk. For a whole room, a target without recording coordinates or a point outside the named walk's floor, Kumo uses the recording with the smallest placement uncertainty among those that saw the point.

Check `targetSamples` to see the effect. Each target gives its name in `target`, the number of sampled points in `samples` and the full `requestedRecordingId`, which is null without recording coordinates. The counts in `byRecording` add up to `samples`. A shared point counts once. A null `recordingId` means the point could not be attributed to a recording. These are floor samples used for the estimate. No signal was measured there by Kumo.

The question mark on a layout marks a wall to check. `placementChecks` gives up to two examples, one for a wireless link and one for a target. These are checks of the plan. They cannot say how strong the signal is.

- Kumo tries 16 placements at the edges of the join errors. `trial` counts from 1 in this separate check. One changed wall on a wireless link is enough to stop a ranking. For a target, the share of points reached through the same wall must change by **more than 20 percentage points**. Kumo keeps the first trial that qualifies for each kind of path and the largest change for a target in that trial.
- `before` and `after` count crossings among the same `samples`. `from`, `to` and `crossing` include the original `at` and the `shifted` plan coordinates in metres, in X, Z order. For a target, the example shows one point that changed. `crossing.through` names the placement where that path went through the wall. The marker is on the original plan.
- `wall` identifies the combined wall. `crossing.recordingId` and `crossing.wall` identify the face used for that crossing. `seenIn` gives the recordings that cover this part of the wall. Their plans can disagree. One may show an opening. `outside` means the crossing falls just beyond a recorded section.
- When available, pass `seenIn[].lookCloser` to `look_closer`. `depth` counts up to 12 samples near that point in the chosen frame. `near` is within 11 cm of the wall plane and `beyond` is farther behind it. A sample can be missing, in front of the wall or too oblique. Several samples can share a depth pixel. Use the photo to inspect the area before changing the plan.

**Expect `cannot_rank` more often than a ranking.** On generated homes about 1 comparison in 8 was ranked. The walls usually matter more than the places compared, and telling Kumo what they are helps most.

**A router near the edge of a doorway can look much better or worse a few centimetres on**, because this method has no bending round corners. With every wall told to be concrete, moving one 0.15 m changed the estimate by 11 to 16 dB and was ranked. Compare a place a little to each side before you trust such a lead.

When every layout is estimated to reach `enoughDbm` everywhere, the answer says so, because then cable and power matter more than the ranking. It does not say so when a reading is lower, when readings speak against the estimate or when a join is unknown or loose. The default of -67 dBm is what [Cisco plans voice calls for](https://www.cisco.com/en/US/docs/solutions/Enterprise/Mobility/emob30dg/Voice.html).

A phone on a router with a wireless link is counted as no better served than that link.

## Cables

Each cable follows the shortest [route over floor that was seen](home.md#route-and-distance), with its rises at both ends, and the length says what joining the recordings adds. Round the edges of the rooms is longer. The answer names the doorways it passes and what to buy with 10% spare. An entry within 0.5 m of the router needs only a short lead, unless a wall or doorway is between them. When one recording shows at least 85% of the way, the same run is [checked for things in the way](routes.md). `drilled` gives the straight line instead, with each wall that would need a hole. Nothing inside a wall is known.

Between storeys Kumo knows no route, because it does not follow stairs. `drilled` then gives the way straight through the floor: the level distance plus the difference in height, the storey included.

`--proposal NAME` saves each layout as an alternative of a [proposal](proposals.md) in the recording that shows it, with the routers and the cables. Then [`overlay`](overlays.md) shows each place on the plan, in 3D and on a photograph. A router is drawn 0.22 by 0.15 by 0.05 m, which is assumed.

## Readings

```json
{
  "at": "1,-0.6",
  "router": "home-1/table-1",
  "time": "2026-12-24T18:12:00Z",
  "device": "Phone and app",
  "band": "5",
  "dbm": -58
}
```

`router` is where the router stood that the phone heard. A reading is returned exactly as given, drawn with its own mark, and never changes the map. `synthetic: true` marks a made-up one. Each comes back with the estimate for that router at that place, its range and the difference.

| `verdict` | Meaning |
| --- | --- |
| `too_few` | Fewer than 3 places, which settles nothing |
| `fits` | None is far out and at most a quarter lie outside the estimated range. This says nothing about other places |
| `offset` | All differ by about the same, on any band: 8 dB or more past what the walls could explain, or so many are outside the range that only a shift explains them. The equipment is not as assumed, so the layouts are not ranked |
| `contradicts` | At least one is far outside what any wall, door or usual error explains, or too many are outside the range. The layouts are not ranked |
| `made_up` | They lie near the estimate but were made up, so they confirm nothing |
| `other_band` | None is on the band of the layouts |

Made-up readings and readings on another band never count as a fit, but they block the ranking in the same way when they contradict or are offset. Another contradicting reading never makes the answer firmer.

**The test is strict on purpose.** Turning down a set of honest readings costs less than a wrong ranking. On generated homes it turned down 22 of 206 sets that were true, about 1 in 9. It noticed 166 of 200 sets taken from a router 20 to 32 dB weaker than stated. The rest looked like something the walls could explain.

Layouts are compared by readings only when there are 3 in every target from every router place. Otherwise `rankLayouts` says what is missing.

## Refusals

| Code | What to do |
| --- | --- |
| `invalid_network` | The message names the field to fix |
| `layouts_not_alike` | Give the layouts the same targets, equipment and entry |
| `wall_told_twice` | Two statements about one wall disagree. Both are named. Find out which is right and give only that one |
| `target_not_seen` | Less than 0.5 m² of floor was seen there. Film it |
| `place_not_seen` | A router, the entry or a reading is outside everything recorded. Choose a place inside the plan |
| `rooms_not_joined`, `join_in_doubt` | The recordings do not show how these places meet. `nextView` says what to film |
| `unknown_spot`, `unknown_recording`, `unknown_wall` | Use a name from the answer or from the home plan |

A cable with no route does not stop the comparison. It has no length and says why, for example `door_in_the_way` or `no_floor_seen`. A cable with a route repeats what the home plan notes about it, such as a narrow place, glass beside it or a door that stood in a doorway.

## From an AI app

[Connected apps](connect.md) get `plan_network`, with the same fields. It returns the picture and a short answer, and writes only the proposal you name.

## Reproduce the comparisons

```sh
npm run build
node --experimental-strip-types tools/network.mjs NEW_FOLDER
```

It runs the cases above on the generated home and writes each request, answer and picture: a longer cable that improves the estimate where it matters, a wall that changes the order, made-up readings that fit, that contradict and that are off on another band, two routers back to back, two joins that are not known well enough, three refusals, and cables up, down and on one floor beside sums by hand. The home, the signals and the readings are all made up. No real coverage has been measured.
