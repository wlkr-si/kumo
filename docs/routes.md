# Measure a route and see what is in its way

“How much cable would that route take?” `route` takes any path in a [proposal](proposals.md), adds up its length and checks it against the scan. It works the same for a cable, a pipe or a duct. The only thing it knows about them is a radius.

```sh
./kumo route dist/office.kumo router-layout desk ethernet --slack 10%
./kumo route dist/office.kumo router-layout desk@1 ethernet --compare desk@2
```

Give the scan's path or its [room name or ID](rooms.md), the proposal, the alternative and the path. The answer is JSON. Nothing is saved and the scan is never changed.

| Option | Meaning |
| --- | --- |
| `--radius METRES` | Half the thickness. 0.003 unless you say otherwise, at most 0.15. |
| `--clearance METRES` | Free space wanted around it. 0 unless you say otherwise, at most 0.2. |
| `--slack METRES` or `--slack PERCENT%` | Extra length for bends, drops and mistakes. None unless you choose some. |
| `--sold 1,2,3,5` | The lengths you can buy, in metres. |
| `--compare ALT[@REVISION][/PATH]` | A second route beside the first. Without a path it uses the same one. |

The limits are what the check can support. It looks at the space in points no more than 0.04 m apart, and a wider tube would leave too many of them unseen.

## Length

`length.totalMetres` is the sum of every straight segment in 3D, rises included. Each entry in `segments` has its own `lengthMetres`, `riseMetres` and `levelMetres`. The sum is exact for the places in the proposal. A real cable also bends, so choose some slack.

`plusMinusMetres` says how far the same places in the real room may differ, at 95 percent, using the depth error of each picture reading as [`size`](ask.md) does. It is never added to the total. It is `null` when any place on the path is assumed, comes from the mesh, was picked on an edge or has low depth confidence. `unknownFrom` names those places and why. A vertex listed twice in a row counts once.

## What to buy

`purchase` keeps the arithmetic apart from the length:

```text
4.5 m path + 0.45 m slack, 10% = 4.95 m, bought as 5 m
```

The length to buy is the next one sold that is at least as long, never a shorter one. The list starts as `0.5, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 20, 25, 30, 50` metres, which is a guess at common lengths, so give your shop's own with `--sold`. If nothing is long enough, `purchaseMetres` is `null`. The uncertainty is not included, so compare it with `spareMetres`.

## What is in the way

Every segment is cut into `stretches`, in metres from its start:

| State | Meaning |
| --- | --- |
| `clear` | The whole radius and clearance is free: recorded depth rays passed through it and went on, and nothing scanned is inside it. |
| `touching` | It rests on a surface, runs along one or passes within about 0.03 m, on the side the cameras saw. Up to 0.06 m away it can also say this, where depth cannot tell the two apart. |
| `blocked` | The centre line goes through a surface, something is inside the radius, or something is nearer than the clearance. `hits` gives the surface, its class, the place, and the frame, time and pixel that show it. |
| `unknown` | No camera showed this space to be free. `reason` is `outside_view`, `no_depth`, `hidden`, `too_close`, `leaving`, `sampled` or `uncertain`, and `hiddenBy` names what stood in front of the longest hidden stretches. |

Space inside a wall, behind furniture or outside the scan is `unknown`, never `clear`.

**Going through a surface.** A path whose centre line goes from one side of a surface to the other is `blocked`, at any angle and however thin the thing is. The mesh and the depth readings are checked separately and either one is enough. Three readings that agree make a surface. Fewer make the stretch `unknown`. So does a leg of 1 or 2 cm that is missing from the mesh and only a few pixels wide in the depth, quite often. Stray readings that ten times as many others contradict are left out.

**Resting on one.** A path rests on a surface when it stays in front of it, within 0.03 m, for at least 0.05 m. A pipe may sink up to 0.03 m into it, because scans are out by that much at times. Bumps up to 0.02 m above the surface are then part of it, or 0.03 m where the readings are rough or few, and so is the surface itself when you ask for clearance. What lies behind it does not count either, because the surface is in between.

This holds only where the path really rests: right in front of scanned surface, at most 0.005 m past its edge, and no deeper than that. A pipe that dips further in, or is sunk into the edge of a board, is `blocked`. So is one that comes too near something once it has passed the edge, such as a post beside a table. A thick pipe, about 0.03 m in radius or more, that runs along the edge of a board and is sunk less than 0.03 m into its face can still read `touching`. Check such a run on site.

Two more things can be missed when you ask for clearance: something below a cable where it crosses a gap of 0.03 to 0.04 m, because it still counts as resting there, and something the mesh has but no depth reading confirms.

**Meeting and leaving a surface.** Where a path goes over an edge or comes down to a floor, that surface is nearer than the clearance for a moment. This is not an obstruction, but the space is not free either, so the stretch is `unknown` with the reason `leaving`. Going straight round an outside corner reads `touching`.

**Too close to tell.** Scans are out by about a centimetre. When the path dips up to 0.01 m behind a surface and comes back out of the same side, or starts or stops there, the stretch is `unknown` with the reason `too_close`. A path drawn through points picked on a surface often does this. Move it out by 0.02 m.

**Ends.** A path end sits on its port or wall. Contact with that one face is allowed for the first and last 0.03 m, or a quarter of the path if that is shorter, and reads `touching`. Everything else near an end counts as usual. The tube itself stops square at the end, so a pipe may leave a wall. Clearance is measured in every direction, so a path that leaves a wall is `blocked` until it is as far from the wall as the clearance you asked for, and `endFace` says that the wall is the one it starts from.

**Many pictures.** When too many pictures show a long or wide path, Kumo checks an even share of them. If those do not settle a stretch, its reason is `sampled`. Check a shorter part to use them all.

## Reading the summary

`summary.result` is `blocked`, `partly_unknown` or `no_obstruction_found`. `summary.metres` adds up each state. `summary.attention` lists everything a person should hear about: blocked and unknown parts, ends that are assumed, weakly seen or joined to nothing, a length whose real error is unknown, and a purchase no shop length covers.

When part of the mesh cannot be read, it is left out and `damaged_sections_left_out` says how much, because something there may be missed. `clearance_near_surface` says that the clearance you asked for can be why a run near a surface is unknown.

**`no_obstruction_found` does not mean the run can be installed.** Only scanned surfaces and recorded depth were checked. Glass, mirrors, shiny things and anything thinner than the gap between depth readings, about 0.01 m at 2 m, can be missing from a scan. Proposed equipment is not checked against the path, and neither are bend radius, building rules or what is inside a wall.

`--compare` returns `from`, `to` and a `comparison` with the length, purchase, blocked and unknown amounts side by side and the change in each. The two routes share the work one is allowed, so a very long pair may be refused where each alone is not. Move the path with `./kumo proposal move`, then compare the two revisions.

## Refusals

| Code | Meaning |
| --- | --- |
| `path_not_found` | The alternative has no such path. The answer lists the ones it has. |
| `missing_geometry` | The scan has no readable mesh and no usable depth. |
| `invalid_number` | A radius, clearance, slack or length sold is out of range or not a number. |
| `empty_path` | Every vertex is the same place. |
| `path_too_long` | More than 100 m. Split it. |
| `too_much_work` | This path, radius and clearance meet more scanned surface or space than Kumo checks at once. Give a smaller clearance or radius, split the path, or check two routes one at a time. |

A missing proposal, alternative or revision is refused as in [proposals](proposals.md).

## From an AI app

[Connected apps](connect.md) get `check_route`. It makes the same check and returns a short answer: lines ready to say, the totals, the longest blocked and unknown stretches and what needs attention. It takes room names only and writes nothing.
