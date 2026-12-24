# Measure a route and see what is in its way

“How much cable would that route take?” `route` takes any path in a [proposal](proposals.md), adds up its length and checks it against the scan. It works the same for a cable, a pipe or a duct. The only thing it knows about them is a radius.

```sh
./kumo route dist/office.kumo router-layout desk ethernet --slack 10%
./kumo route dist/office.kumo router-layout desk@1 ethernet --compare desk@2
```

Give the scan's path or its [room name or ID](rooms.md), the proposal, the alternative and the path. The answer is JSON. Nothing is saved and the scan is never changed.

| Option | Meaning |
| --- | --- |
| `--radius METRES` | Half the thickness. 0.003 unless you say otherwise, at most 0.5. |
| `--clearance METRES` | Free space wanted around it. 0 unless you say otherwise, at most 0.5. |
| `--slack METRES` or `--slack PERCENT%` | Extra length for bends, drops and mistakes. None unless you choose some. |
| `--sold 1,2,3,5` | The lengths you can buy, in metres. |
| `--compare ALT[@REVISION][/PATH]` | A second route beside the first. Without a path it uses the same one. |

## Length

`length.totalMetres` is the sum of every straight segment in 3D, rises included. Each entry in `segments` has its own `lengthMetres`, `riseMetres` and `levelMetres`. The sum is exact for the places in the proposal. A real cable also bends, so choose some slack.

`plusMinusMetres` says how far the same places in the real room may differ, at 95 percent, using the depth error of each picture reading as [`size`](ask.md) does. It is never added to the total. It is `null` when any place on the path is assumed, comes from the mesh, was picked on an edge or has low depth confidence. `unknownFrom` names those places and why.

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
| `clear` | A recorded depth ray passed through this space and went on, and no scanned surface is within the radius and clearance. |
| `touching` | It lies along a surface or within 0.03 m of one, and a camera saw that surface. Within 0.06 m it can also say this, where depth cannot tell the two apart. |
| `blocked` | It passes through a surface or comes nearer than the clearance. `hits` gives the surface, its class, the place, and the frame, time and pixel that show it. |
| `unknown` | No camera showed this space to be free. `reason` is `outside_view`, `no_depth`, `hidden` or `uncertain`, and `hiddenBy` names what stood in front. |

Space inside a wall, behind furniture or outside the scan is `unknown`, never `clear`.

**Lying along a surface or passing through it.** A path lies along a surface when it stays within 0.03 m of its face for at least 0.05 m. Kumo then moves that part 0.03 m out from the face and tries again. If it still meets the surface, or meets something standing on it, it passes through and is `blocked`. If it comes free, it is `touching`. So a rug edge or a bump under 0.03 m is not an obstruction, and neither is depth noise of that size. A path that meets a face at more than 35 degrees without lying along it is `blocked`. A path that sinks into a surface at less than about 10 degrees may read `touching` and then `unknown`.

The first and last few centimetres touch their equipment or port, so contact there is not flagged. When a path ends on proposed equipment, neither is contact inside its box.

## Reading the summary

`summary.result` is `blocked`, `partly_unknown` or `no_obstruction_found`. `summary.metres` adds up each state. `summary.attention` lists everything a person should hear about: blocked and unknown parts, ends that are assumed, weakly seen or joined to nothing, a length whose real error is unknown, and a purchase no shop length covers.

**`no_obstruction_found` does not mean the run can be installed.** Only scanned surfaces and recorded depth were checked. Glass, mirrors, shiny things and anything thinner than the gap between depth readings can be missing from a scan. Proposed equipment is not checked against the path, and neither are bend radius, building rules or what is inside a wall.

`--compare` returns `from`, `to` and a `comparison` with the length, purchase, blocked and unknown amounts side by side and the change in each. Move the path with `./kumo proposal move`, then compare the two revisions.

## Refusals

| Code | Meaning |
| --- | --- |
| `path_not_found` | The alternative has no such path. The answer lists the ones it has. |
| `missing_geometry` | The scan has no mesh and no usable depth. |
| `invalid_number` | A radius, clearance, slack or length sold is out of range or not a number. |
| `empty_path` | Every vertex is the same place. |
| `path_too_long` | More than 500 m. Split it. |

A missing proposal, alternative or revision is refused as in [proposals](proposals.md).

## From an AI app

[Connected apps](connect.md) get `check_route`, which returns the same answer. It takes room names only and writes nothing.
