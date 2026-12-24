# Align two recordings

Two scans of the same home each start from their own origin. `align` works out how one fits onto the other from what both of them saw. Nobody has to label anything, pick points or measure.

```sh
./kumo places create Home
./kumo places link Home dist/home-1.kumo
./kumo places link Home dist/home-2.kumo
./kumo places align Home dist/home-2.kumo --to dist/home-1.kumo
```

This prints the answer and writes nothing. To keep it, one recording has to set the place frame first. Then add `--save`:

```sh
./kumo places map-space Home dist/home-1.kumo --yaw 0 --within-metres 0 --within-degrees 0 \
  --by stated --evidence "This scan sets the place frame"
./kumo places align Home dist/home-2.kumo --to dist/home-1.kumo --save
./kumo places combine Home dist/home-2.kumo dist/home-1.kumo --point 0,1,0
```

`--save` goes through [`map-space`](places.md) as `inferred`. The evidence it stores names the method, the held-out residual and the clearest frames. Saving again after a change adds a version and keeps the earlier one. The evidence also names the version of the other mapping it stands on, so align again if that one is corrected. The same answer again returns `changed: false`. `--dry-run` shows what would be saved. `--mapping ID` picks the mapping to correct when there are several. The scans themselves are only read.

Both recordings must be KUMO/1 scans with depth. A clip has no camera pose and gets `no_recording_frame`.

## What comes back

| Field | Meaning |
| --- | --- |
| `transform`, `yawDegrees` | From the first recording's frame into the frame of `--to`, in metres, column-major |
| `uncertainty` | Metres at `pivot` and degrees about it, as [places](places.md#how-far-off-a-point-can-be) stores them. The pivot is the middle of the shared part, in the frame of `--to` |
| `residual.heldOut` | How far apart the two recordings put places that were kept out of the fit. This is the check |
| `residual.fit` | The same for places the fit used. It is usually smaller and proves less |
| `residual.*.disagreeing` | Places where the recordings contradict each other more than they agree. They are not in the median |
| `places` | Separate places, 0.8 m apart or more, that fix the position in all three directions |
| `overlap` | Share of each recording's surface that the other one confirms |
| `disagreeing` | Points in the frame of `--to` where one recording saw a surface and the other saw through it or saw something else. `seenIn` says which recording has it. A moved object often gives one of each |
| `tilt` | How far apart the two gravity directions look. It is corrected only when the data clearly supports it |
| `runnerUp` | The next best placement and how much worse it is |
| `frames` | The three frames of each recording that show the shared part best |
| `sampled`, `cost` | Frames and samples used, seconds and peak memory |

## When Kumo refuses

A wrong join is worse than none, so Kumo refuses unless the evidence is strong. Each refusal has a code, exits with status 1 and has `nextView`, the extra view that would settle it.

| Code | What it means | What helps |
| --- | --- | --- |
| `no_overlap` | No placement satisfies both recordings | Film from the doorway so both rooms are in one shot |
| `ambiguous_alignment` | It fits two or more places about equally well. `candidates` lists them, and `look` gives a frame and a point that only one of them has | Film the same part again until that point is in the recording too |
| `weak_overlap` | One placement looks right, but too few separate places support it. `candidates` has it, unproven | Walk slowly past the shared part |
| `unknown_alignment` | `--save` needs a place frame and `--to` has none | Run the `map-space` command in the message |
| `circular_alignment` | `--save` would place a recording against one that was itself placed from it | Align the other way round |
| `missing_depth` | Too little usable depth | Scan again, one to three metres from walls and furniture |

`no_overlap` does not prove that two rooms are apart. It says that these recordings do not show how they meet.

## How it works

1. Up to 96 frames of each scan are chosen to cover as many positions and directions as possible, and read one at a time. They become small surface patches with a position, a facing direction and a colour. Low confidence depth is left out.
2. Gravity already agrees, so what is left is a turn and a shift. The turn comes from the directions the walls face and the height from the floor and other level surfaces. Edges, corners and colour changes then vote for shifts, and a second pass tries every shift on a grid. Nothing starts from a guess.
3. The best hundred or so placements are refined against surfaces and colour together, so a picture on a flat wall can stop it sliding. Changes of light are estimated and removed.
4. Each placement is judged both ways. A patch counts for it when the other recording has the same surface there, and against it when the other recording looked straight through that spot. A match that many placements share, such as bare floor, counts for little.
5. A third of the shared area is kept out of the fit, in columns 0.8 m wide. Afterwards each of those columns is matched on its own, and the distance it wants to move is the held-out residual. These places never move the transform. They do count when Kumo compares it with rival placements.

A scan of any length costs about the same. Two scans of 700 frames, 310 MB each, took 8 seconds and 272 MB of memory on an M1 Max.

## How far to trust it

The rules were tuned on 600 made-up homes and then scored once on new ones, with noisy depth, drifting poses, tilted gravity, changed light and missing frames.

| Scored blind | Result |
| --- | --- |
| Wrong joins accepted | 0 of 559 pairs |
| Pairs sharing at least a quarter of the second recording | 200 of 213 joined, 13 refused although they do meet |
| Pairs sharing less than that | 5 of 50 joined, 45 refused |
| Recordings from different homes or rooms with nothing in common | 153 of 153 refused |
| Recordings that fit two places equally well | 61 of 61 refused |
| Rooms that nearly repeat themselves | 1 of 82 joined, 81 refused |
| Error at the pivot | Median 4 mm, 95 in 100 within 38 mm |
| Errors inside the stated metres and degrees | 97 in 100 and 99 in 100. With drift, 93 and 97 |


- Everything was measured on generated scans. No real phone recording has been checked. Real depth has holes, soft edges and glass, so treat the first real joins as unproven until you have compared one distance with a tape.
- If the recordings drift as the phone moves, no single rigid placement is exact. The uncertainty is for the shared part. It cannot see drift that both recordings have in common, or drift further along one of them.
- If a home has two identical corners and one recording saw only the wrong one, nothing in the data can show the mistake. Kumo only knows about places it was shown.
- The uncertainty is a bound tuned to hold about 19 times in 20, not a guarantee.
