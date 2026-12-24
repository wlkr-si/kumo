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
| `layouts` | 1 to 4, each with 1 to 3 routers. The first is wired to the entry. `backhaul` says how each other one reaches the first: `cable` or `wireless` |
| `walls` | What someone found a wall to be: `{"id", "is": ["brick"], "because"}`. `all` stands for every wall |
| `readings` | What a phone measured. See [readings](#readings) |
| `enoughDbm`, `receiverHeight` | The level to reach, -67 dBm, and the height of the phone, 1 m |

A place is a thing or a room from the home plan, a point `"x,z"` in that plan, or `{"recording", "at": [x, y, z]}` in the coordinates of one recording. A router placed on a thing stands on top of it. `height` is metres above the floor. At a bare point it is assumed to be 1 m unless you give it.

**Every layout gets the same targets, equipment and entry.** A layout may state its own, but if they differ the comparison is refused with `layouts_not_alike`, which names the difference.

## Read the picture

There is one map for each layout, all at one scale with one legend. Darker blue is a stronger estimated signal, in steps of 10 dB, which is about as fine as the method allows. Hatching was never seen and has no estimate. Pink is proposed: a disc is a router, a line is cable and a dashed line is a wireless link. A white diamond is a reading, with the estimate for the same router beside it. A black **A** and **B** are where to measure to settle an open question. A ring marks a target that is not a whole room.

The map shows the middle estimate over the wall materials. The text below it gives the level reached over 90% of the seen floor of each target, with the range that holds in 9 of 10 trials.

## How the signal is estimated

The power sent, less the loss of open space, less the loss of every wall, door and floor on the straight line from router to phone.

- **Distance** uses equation 2 of [ITU-R P.1238-13](https://www.itu.int/rec/R-REC-P.1238-13-202509-I/en) with a coefficient of 20, its value for a clear line and for large rooms. Closer than 1 m counts as 1 m.
- **Walls** are counted one at a time, as in a multi-wall model. The loss of each comes from the slab formula and the material table of [ITU-R P.2040-4](https://www.itu.int/rec/R-REC-P.2040-4-202509-I/en), straight on and averaged over the band. The thickness is the one scanned when both faces were seen, and otherwise 0.1 to 0.2 m. Plasterboard is taken as two 12.5 mm boards with air between them.
- **Floors** between storeys use the residential values of table 5 in P.1238-13, 5 to 13 dB. It gives none for 6 GHz, so those for 5 GHz are used.
- **The error of the method** is the spread in table 2 of P.1238-13: 3.68 dB in the open and 5.01 dB behind something. Those are from offices, because the table has none for homes.

The formulas were checked against their sources. Concrete 0.5 m thick at 1 GHz comes to 17.9 dB, where figure 6 of P.2040-4 shows about 18, and 1 m comes to 34.4 dB, where it shows about 34.5. Concrete 0.1 m thick comes to 8.1 dB at 2.4 GHz and 13.3 dB at 5.2 GHz, where P.1238-13 lists 10 and 13 for a concrete wall in an apartment.

## What it does not know

**A scan does not show what a wall is made of.** Kumo runs 4,000 trials. Each trial picks plasterboard, brick or concrete for every wall, open or shut for every doorway up to 1.2 m wide, and an error for each router place and room. In half of them every wall is of the same material. The materials count equally, because Kumo knows nothing about them.

Left out are reflections, signal bending round a doorway, metal, mirrors, foil, pipes, people and furniture beyond the general error. So the signal behind a heavy wall can be better than estimated, and behind metal much worse. A half wall counts as a whole one. Neighbouring networks, speed and the weaker transmitter in a phone are not estimated. Levels below -90 dBm are given as -90.

`missing` names what nobody has shown: the internet entry, power sockets, the walls, what is inside them, whether you may drill, and floor or space that was never seen. When the line to a target passes through space nobody recorded, a wall is tried there in half of the trials.

## The ranking

A layout is as good as its weakest target. `ranking.result` is `ranked` only when one layout comes out ahead

- in at least 90 of 100 trials,
- in at least 80 of 100 with any one wall held at any material it could be,
- by 3 dB or more, and
- also by the general office formula of P.1238, which does not count walls, unless every wall that matters is known.

Otherwise it is `cannot_rank`, with a `reason`:

| Reason | Meaning |
| --- | --- |
| `walls_decide` | The order changes with what one wall is made of, with a layout ahead in at least 55 of 100 trials either way. `decidedBy` names it and `settle` says how to find out: look, knock, or measure at the two marked spots, with the estimated drop for each material |
| `walls_matter` | One wall matters most: with one of its materials a layout comes out clearly ahead, and with the others none does |
| `too_close` | The difference is smaller than the method can tell |
| `methods_differ` | The general formula prefers another layout |
| `readings_contradict` | Readings do not fit the estimate |
| `join_unknown` | A recording is joined to the others with an unknown error |

When every layout is estimated to reach `enoughDbm` everywhere, the answer says so, because then cable and power matter more than the ranking. The default of -67 dBm is what [Cisco plans voice calls for](https://www.cisco.com/en/US/docs/solutions/Enterprise/Mobility/emob30dg/Voice.html).

A phone on a router with a wireless link is counted as no better served than that link.

## Cables

Each cable follows the shortest [route over floor that was seen](home.md#route-and-distance), with its rises at both ends, and the length says what joining the recordings adds. Round the edges of the rooms is longer. The answer names the doorways it passes and what to buy with 10% spare. When one recording shows at least 85% of the way, the same run is [checked for things in the way](routes.md). `drilled` gives the straight line instead, with each wall that would need a hole. Nothing inside a wall is known.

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
| `fits` | At most a quarter lie outside the estimated range. This says nothing about other places |
| `offset` | All differ by about the same, which points to another power or phone than assumed and leaves the order alone |
| `contradicts` | They do not fit the estimate, so the layouts are not ranked |

Layouts are compared by readings only when there are 3 in every target from every router place. Otherwise `rankLayouts` says what is missing.

## Refusals

| Code | What to do |
| --- | --- |
| `invalid_network` | The message names the field to fix |
| `layouts_not_alike` | Give the layouts the same targets, equipment and entry |
| `target_not_seen` | Less than 0.5 m² of floor was seen there. Film it |
| `place_not_seen` | A router, the entry or a reading is outside everything recorded. Choose a place inside the plan |
| `rooms_not_joined`, `join_in_doubt` | The recordings do not show how these places meet. `nextView` says what to film |
| `unknown_spot`, `unknown_recording`, `unknown_wall` | Use a name from the answer or from the home plan |

A cable with no route does not stop the comparison. It has no length and says why.

## From an AI app

[Connected apps](connect.md) get `plan_network`, with the same fields. It returns the picture and a short answer, and writes only the proposal you name.

## Reproduce the comparisons

```sh
npm run build
node --experimental-strip-types tools/network.mjs NEW_FOLDER
```

It runs the cases above on the generated home and writes each request, answer and picture: a longer cable that improves the estimate where it matters, a wall that changes the order, synthetic readings that fit and that contradict, and two refusals. The home, the signals and the readings are all made up. No real coverage has been measured.
