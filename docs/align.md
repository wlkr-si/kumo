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

Check `method` first. Both `places align` and [`home`](home.md) make the same pair decision. `kumo-walk/1` checks the shared part of two long walks or [a room pass and a long walk](#one-room-within-a-long-walk). `kumo-align/4` checks a room. Both return a single rigid placement.

| Field | Meaning |
| --- | --- |
| `transform`, `yawDegrees` | From the first recording's frame into the frame of `--to`, in metres, column-major |
| `uncertainty` | Metres at `pivot` and degrees about it, as [places](places.md#how-far-off-a-point-can-be) stores them. The pivot is the middle of the shared part, in the frame of `--to` |
| `walk` | On long walks, the evidence for the placement and the [independent depth check](#long-walks) |
| `residual.heldOut` | On walks, the check on frames left out of the fit. For rooms, a third of the shared area never touches the fit. `shiftMetres` is how far its walls and floor want to move once the fit is done. `places` counts the separate places there that should be findable, `found` and `share` how many were within 6 cm, and the median and worst distance include those with no match. A distance that could not be measured is `null` |
| `residual.fit` | On walks, the distances between matched landmarks or treads used in the fit. For rooms, the same measures as above for the places used in the fit |
| `places` | The number of shared depth regions on walks, or separate matched places at least 0.8 m apart in rooms |
| `walls` | For rooms, square metres of wall both recordings saw, how many `sides` of the room they are on, wall `ends` and doorway edges (`openings`) at the same place in both, and `marks`, things fixed flat to a wall, such as pictures. `floorMetres` and `ceilingMetres` are how much higher the floor and ceiling are in the first recording once it is in place. `notCompared` names the floor or ceiling when the recordings did not both film 1.5 square metres of the same part of it at a fair angle. Its height is then `null`, and a different height there would go unseen |
| `contents` | For rooms, square metres of furniture that agree, that do not, and that would still be allowed (`allowedSquareMetres`) |
| `moved` | For rooms, furniture that Kumo found again within half a metre, and how far it went |
| `overlap` | Share of each recording's surface that the other one confirms |
| `disagreeing` | Points in the frame of `--to` where one recording saw a surface and the other saw through it or saw something else. `seenIn` says which recording has it. A moved object often gives one of each |
| `tilt` | In rooms, how far apart the gravity directions look. On walks Kumo uses the recorded gravity and leaves `degrees` unknown |
| `runnerUp` | The strongest distinct alternative if there was one. Walks include the problems found when checking it |
| `frames` | Three examples from each recording. On walks these are held-out views of the shared part |
| `sampled`, `cost` | Frames and samples used, seconds and peak memory |

## Long walks

A walk needs at least 24 usable poses with camera positions spanning about 6 m horizontally or 1.6 m in height. A pair can share only part of a room or a turning staircase. You can walk in either direction. Film distinctive details from several positions, with some floor and walls facing different ways. For stairs, include both flights and the turn. A row of identical steps alone can fit in many places.

Kumo samples up to 240 views along each walk and sets aside every fourth one. On walks that change levels, it can reserve up to 48 more depth views. It chooses from the remaining cameras, favouring missing heights and viewing directions. In `sampled.from` and `sampled.to`, `frames` includes all the views used, `heldOutFrames` counts the ones reserved for checks and `extraDepthFrames` counts the extra views within that set.

Depth and camera pose locate image details in 3D. Matches must agree on a turn and a shift. If a few tentative placements have too few distinct landmarks, Kumo searches near the predicted positions for more matches in the fitting views. They must pass the same image similarity and distance checks. The depth of a turning staircase can also give a placement from the positions and facing directions of its treads. Neither method needs a mesh, label, starting position or saved mapping. Kumo uses camera positions and directions within each walk to divide the scene into regions, so the chosen origin and heading can differ between recordings.

Each candidate must explain depth in the views kept aside, in both directions. The check needs at least four supporting views from at least three separated camera positions in each recording. Shared level surfaces verify the elevation, and upright surfaces must constrain both horizontal directions. A nearer obstruction can hide a surface. Missing depth gives no evidence either way. Seeing clear space through a surface counts against the fit. Several separated cameras can together reveal that a placement puts a wall in measured free space, even when each one sees only part of it. Kumo refuses competing placements with credible support. If too many details repeat to check the alternatives, it also refuses with `ambiguous_alignment`.

Nearby fits can reflect drift. Kumo compares the turns and shifts at both centres. It also checks how far each solution would move the actual matches. For example, a placement based on one room can agree with a longer walk in the room they share. The longer fit must explain more regions, have more support and fewer conflicts in both directions, share exact landmark pairs across the room and cover the shorter fit within the measured uncertainty. A dense cluster of repeated details in one spot carries less weight when the depth check contradicts it. Distinct credible alternatives still prevent a join. The reported uncertainty includes the differences between accepted fits.

Kumo checks upward-facing and downward-facing surfaces separately. A ceiling can agree even when the floors are 13 cm apart. It compares level patches within 25 cm on the plan, excluding patches or camera heights a storey apart. A consistent offset over 8 cm seen from separated viewpoints on both walks counts against that placement. `structural.upwardOffsetMetres` and `downwardOffsetMetres` report the size of each median offset when supported. They can include other level surfaces such as countertops. A possible mismatch with fewer than five patch pairs or too few viewpoints appears in `unconfirmedLevelOffsetMetres` and calls for another view.

Kumo reports a specific height difference when the upright surfaces support the horizontal placement (`structural.uprightsAgree`). If the walls disagree too, check the full list in `check.problems` before attributing the gap to a change in floor height.

Check for conflicting heights even when the floors line up. For example, the same points on a door frame may put one floor higher than the other. When an equally strong or stronger set of landmarks agrees on the horizontal placement but disagrees about elevation by over 8 cm and the level surfaces confirm that difference, Kumo refuses with `heights_disagree`. See `heightDifferenceMetres` and `check`.

- `walk.basis` says which fit supplied the transform. `landmarks` and `steps` count matches that support it. `guidedLandmarks` counts the landmarks found in the second search, included in `landmarks`. `walk.from` and `walk.to` list supporting frame indices and counts of sampled, matching, hidden and conflicting patches in each direction. A patch can have both a match and a conflict in different views. `walk.contradictions` gives examples with the frame on each side, the point in the target recording and the clear distance beyond it. `overlap` gives the fraction of sampled patches that match.
- `walk.regions` counts 0.8 m cells supported from both sides. `structural` gives the level and upright checks. `walls` and `contents` are null because the room-wide survey did not run. An empty `moved` list gives no assurance about changes in furniture.
- `residual.heldOut` counts matches and conflicts in the check. Its median and worst gap and `walk.p90Metres` describe **matching surfaces only**. Read them together with `conflictShare`, `disagreeing` and `runnerUp`. Hidden areas and the far end of a walk can be much further off. `shiftMetres` is null.
- `walk.localGap` calls out a cluster of image details that consistently land apart, even when nearby walls match. It gives the median gap in metres, a count of separated landmarks and a representative pair of `from` and `to` observations. Each has a zero-based `frame` and a 3D point `at` in **its own recording**. Look at those frames before using that part of the plan. Drift, a moved object or repeating details can all cause a gap. A null field means no cluster was detected. Other parts can still be off.
- `uncertainty` estimates error around the shared part from the spread of the matches and depth residuals. It grows with distance from the pivot. A single placement cannot undo a changing tilt or drift along a walk. Check local disagreements and measure critical distances independently.

### One room within a long walk

Give `home` or `places align` a room scan and a longer walk, in either order. Use a moving pass with the floor, two wall directions and distinctive details visible. Kumo can place it even if the walk spent most of its time elsewhere.

The pass needs at least 24 usable frames. Kumo takes up to 96 views spread over the camera path and facing directions. Every fourth view is reserved. Only image landmarks can place a pass. The [walk checks](#long-walks) still apply, and at least half the reserved pass views and a fifth of their sampled surfaces must agree. Kumo also checks the reserved pictures for at least six matching details within 8 cm, spread over three locations at least 40 cm apart and two frames per recording. Those pictures never supply the transform.

On success, `walk.pass.recordingId` identifies the pass. `walk.pass.heldOut` reports the number of agreeing image details, distinct places and frames on each side. Its `pairs` lists up to three examples with zero-based `passFrame`, `walkFrame` and the number of matches. These counts describe support within the tolerance. For uncertainty, use the placement's bound at the point of interest.

Before accepting a pass, Kumo also searches for distinctive image details more than 60 cm from the proposed positions. It checks the images used for fitting and those set aside earlier. The extra depth views stay depth only. It can veto the placement, never supply a new one. Even a sparsely recorded second room can make a join ambiguous. Inspect `alternativePass.pairs` when present. The second location may have too little depth to place either room confidently.

A final check samples depth across both camera paths, including the views used to fit. If several separated views see through a substantial connected surface, Kumo can refuse with `contents_disagree`. Inspect `conflict.frame` in `conflict.recordingId` and `conflict.against` in the other recording. `conflict.at` gives the point in the coordinates of `conflict.recordingId`. A layout change, tracking drift or a different room could explain the disagreement. Smaller changes can pass this check. When the visual search finds too little to propose a placement, Kumo can still try the room survey. Its result also has to pass the search for a second location.

## Compare one part of a walk

Ask “Do these two recordings agree around this doorway?” A pair of long walks can line up well at one end and still show a double wall at the other. Start with the join from [a home](home.md). Give its `showOverlap` to the `show_overlap` tool, or give the same two scan paths or room IDs to the command.

```sh
./kumo overlap first.kumo second.kumo --json
./kumo overlap first.kumo second.kumo comparison.png
./kumo overlap first.kumo second.kumo detail.svg --view local-1
```

Omit the output to list available views. The default is the view that covers both observations of `walk.localGap`, then the first available view. `walk.local.gapView` is null when no view covers that gap. Each ID belongs to this pair of recordings. Reversing their order exchanges the two sides. An existing output is never overwritten.

**Read the picture.** Left and right show the same samples. Each photo pair uses a depth reading from the second walk to locate an image pixel in the first. Red and cyan separate where brightness differs. A change in light, a hidden surface or something that moved can leave a fringe even with a good fit. Pale areas lack usable pixels for the two projections. Below, orange and teal show upright surfaces from the two walks at the same scale. Dark areas overlap. The count is how many sampled upright points match within 4.5 cm in the two directions combined. It can include repeated views of one wall.

**Find the same spot.** The two bars span the recordings from first frame to last. The coloured parts show which frames the local estimate covers inside the crop. Dark dots mark cameras with at least five matching upright samples. A brown tick flags unusually abrupt motion in the recorded positions. It can come from real movement or a tracking change.

**Read the numbers.** Kumo first checks the whole join as above. It then looks for groups of image details along short stretches of both paths. It tries a rigid fit over each stretch. For each checked landmark, it removes matches involving either of that landmark's frames and refits. `crossCheck` compares the original placement with those local estimates on the same points. The two numbers in the headings are median gaps. They describe agreement on the selected details, not the accuracy of a measurement.

Kumo checks up to six local fits per pair of walks. It starts with the strongest groups of details. For stretches outside those proposals, it can use smaller groups from the original search. At least two details between the same two pictures must land close to the whole fit in both height and position. They still need support from other cameras, the same refit checks and independent depth in both directions.

The depth check uses frames kept out of fitting. In both directions Kumo needs separated cameras, upright surfaces facing different ways and more matching samples without excessive conflicts. Read `agreedBefore` and `agreedAfter` alongside `freeBefore` and `freeAfter`, which count points seen through from the other walk. `declined` identifies trials with limited views, weak improvement, competing placements or conflicting depth. Missing candidates can also mean too few distinctive details or no appreciable drift.

If the wider area shows too little improvement, Kumo can check one smaller crop. It keeps the same transform. At least three fitting details from multiple cameras must get worse near the outside. Kumo stops half a metre short of the nearest of these and requires at least half the details and at least twelve in total to remain, observed from four or more fitting cameras per walk. The smaller crop needs the full depth checks. `narrowedFromMetres` gives the original radius in that case. `crossCheck` still describes the details used for the fit.

At least eight supporting details must fall inside both crops. A detail outside can support the frame range only if the estimated fit reduces its gap by more than 10 cm and leaves at most 10 cm. The initial range includes up to 80 cm on either end of the supporting landmarks. That margin stops before the first fitting camera turned 90° or more from the last supporting camera. In each direction along a walk it looks up to 16 nearby fitting frames and at most 4.5 metres farther. It keeps the same transform and requires stronger depth agreement on the extra stretch, first on the fitting frames and then on separate cameras kept aside in both walks. The final two-way check covers the resulting ranges. Each side lists any extra stretches in `extensions`, with the fitting and held frames that support them. A range is a limit on use. Some cameras inside it may face away or lack depth.

`motionBreaks.from` and `motionBreaks.to` list the first frames after suspicious steps. Kumo compares the camera's velocity with the velocities on either side using the original times and poses, including between sampled images. A local fit and its extensions stay on one side of each break. A slow drift or missing poses can hide a step. The break alone cannot establish a correction.

**Keep the scope small.** Each `walk.local.views` entry gives a comparison transform from the first recording to the second, the frame ranges and the centre of the crop in each recording. The crop extends `radiusMetres` horizontally and two metres above and below each centre. `heldFrames` and `pictures` identify the actual checks and image pairs. The `pairs` in the command result include sample IDs and times. The command returns the original placement separately in `transform`. Local estimates never change a scan, a saved mapping, a route, a plan or its uncertainty. For a tight fit, measure in one scan and check with a tape.

A refused whole join keeps its original error. `not_walks` needs at least one long walk. `no_local_view` means no local estimate passed. Look at the original frames around the gap. `unknown_view` returns the available IDs. The pictures contain camera images and belong with the private recordings.

## Check a return visit

Ask “Did this walk agree with itself when I came back?” or “Did the doorway shift as the camera turned?” This works on a single scan, even if a join was refused.

```sh
./kumo revisit walk.kumo --json
./kumo revisit walk.kumo visits.png
./kumo revisit walk.kumo detail.svg --view ID
```

Choose an ID from `views` for a return visit or `steps` for a possible tracking shift. Without an ID, Kumo shows a height disagreement first, then a supported shift, then a close visit if available. The [home drawing](home.md) includes `revisit` for each long walk with a warning. Pass that join's `showRevisit` to `show_revisit` to see the evidence. A recording can set the frame for the whole home and still disagree with itself.

**Return visits.** Read the height change as later minus earlier in metres. A negative number means the return measured lower. The chart has one dot for each patch. Matching numbers on the two photographs identify samples in the same 40 cm square. The camera looks from different directions and can sample different parts of that square. Open the original frames with the IDs in `samples`. The pictures contain private camera images.

| Result | What the agent can say |
| --- | --- |
| `disagreement` | The median difference here reached 8 cm. Check the original views for motion, occlusion, a different surface or drift. |
| `possible_shift` | Several details shifted together. The same offset helped on two other frames. The cause is uncertain. |
| `close_here` | The median heights here were within 4 cm in the two visits. This applies only to the area shown. |
| `insufficient_overlap` | No broad patch met either standard. The rest of the recording could still contain a repeat visit. |

Kumo looks at up to 288 camera positions. It groups nearly horizontal surfaces facing the same way, including floors and ceilings. Between visits the camera must travel at least 5 m and leave the area by over 4 m. Each square needs several depth samples in at least two frames per visit. A group needs six squares spanning at least 1.1 m by 45 cm, supported by at least three frames from positions spanning 40 cm on each visit. Nearby squares that stay level in the same views can rule out a warning, for example when an object moved. The search reports up to four disagreements, otherwise one close match. Partial coverage, midrange differences and offsets above 35 cm can go unreported.

**Sudden shifts in any direction.** A camera can slide along a wall with little change in depth. Even when the walk never comes back, Kumo uses the recorded times and camera positions to look for sudden changes in velocity. `motionBreaks` lists the frame after each suspect step. `testedSteps` gives the ones it checked against the images. It skips adjacent breaks and checks up to eight of the largest separate ones.

For a `possible_shift`, `step.change` is the estimated movement of details from `step.from` to `step.to` in the recording's XYZ coordinates in metres. The estimate needs at least eight details spread across the scene, agreement from a majority of the matches, and a similar change in the camera path. The top chart shows the 3D gaps for the supporting details. The numbered dots correspond to the pictures. `step.fit` gives the median gaps over all matches in this pair.

The bottom pictures compare two other frames, one on each side. `step.check.forward` and `reverse` count edge samples that agree in direction, brightness and depth before and after allowing for the same offset. Kumo checks the same sample locations for both estimates and needs a gain over several parts of each image. Counts cover both directions across the shared view. The picture shows one crop. Red and cyan mark differences, and pale areas lack a shared view. The two checks can disagree with nearby depth readings or miss a shift during a fast turn. A blank wall, a break in timing or an isolated bad frame can also leave too little evidence.

**A height change between visits.** On a disagreement, `revisit` checks the interval for a sudden change. `interval.tested` lists the ranges. For long gaps it checks 600 frame pairs at each end. Kumo inspects up to six large depth changes for image details that move together in 3D. The offset must help on two other frames spanning the change, with stable matches on either side. `possibleShift.change` gives that estimated movement in the walk's XYZ coordinates in metres. The check compares median gaps on the other frames before and after allowing for that movement. A null result leaves the cause open.

This is a comparison only. A surface can move and a tracking error can change later in the walk. Kumo leaves the original scan, placements, levels, routes and uncertainties alone. To verify a tight fit, use one recording and a tape. Without a view, a picture request returns `no_return_view`. A missing ID returns `unknown_view` with the available choices.

## When Kumo refuses

An unproven join exits with status 1 and gives a code and a suggested `nextView`. Walks can include `candidates` with their problems and a `check` with the held-out evidence. The wall, height and furniture thresholds below apply to rooms.

| Code | What it means | What helps |
| --- | --- | --- |
| `no_overlap` | No placement satisfies both recordings | Film from the doorway so both rooms are in one shot |
| `walls_disagree` | Most of it fits, but one wall does not: the recordings put it 3.5 cm or more apart, or one looked past a connected piece of wall, floor or ceiling that the other saw. The phone may have drifted, something as tall as a wall may have been moved, or these are two rooms. `walls` or `patches` says where | Scan the room again in one recording, slowly, ending where you began. If they are two rooms, film the way between them |
| `heights_disagree` | The walls fit, but the floor or ceiling is over 8 cm higher in one recording than in the other, over most of what both saw well or over one connected part of it with sharp edges, such as a step. The message says which, by how many centimetres and over what area. For a part it also says where, and `heights.part` has it. The phone may have drifted in height, or these are two rooms | Scan the room again in one recording, slowly, ending where you began. If they are two rooms, film the way between them |
| `contents_disagree` | The walls fit, but more furniture disagrees than agrees, or the walls carry other things. `contents` has the areas and `patches` lists the largest | As above |
| `ambiguous_alignment` | It fits two or more places about equally well, or the walls fit and the furniture does not settle whether this is the same room. `candidates` lists the placements. `look` gives a frame and a point that only one of them has, and `contents` the areas | Film the same part again until that point is in the recording too, or film the way from one room to the other |
| `weak_overlap` | One placement looks right, but too little pins it, or the parts kept aside do not fit. `candidates` has it, unproven | Film another wall, a doorway or the far end of a shared wall in both |
| `missing_depth` | Too little usable depth | Scan again, one to three metres from walls and furniture |
| `same_recording` | Both names are one recording. Exits with status 2 | Give two recordings |

`--save` can also refuse. It then writes nothing.

| Code | What it means | What helps |
| --- | --- | --- |
| `unknown_alignment` | `--to` has no usable place in the place frame. The message says whether the place has no frame yet, already has one, or the mapping covers only part of the recording or was withdrawn | Follow the message. Never give a place a second frame |
| `mapping_kept` | The recording has a `measured` or `stated` mapping | Name it with `--mapping` if the alignment should replace it |
| `mapping_needed` | Other recordings were placed from the mapping this would replace | Name it with `--mapping`, then align those again |
| `circular_alignment` | It would place a recording against one that was itself placed from it | Align the other way round |

`no_overlap` does not prove that two rooms are apart. It says that these recordings do not show how they meet.

## How the room survey works

1. Up to 96 frames of each scan are chosen to cover as many positions and directions as possible, and read one at a time. They become small surface patches with a position, a facing direction and a colour. Low confidence depth is left out.
2. Gravity already agrees, so what is left is a turn and a shift. The turn comes from the directions the walls face and the height from the floor and other level surfaces. Edges, corners and colour changes then vote for shifts, and a second pass tries every shift on a grid. Nothing starts from a guess.
3. The best hundred or so placements are refined against surfaces and colour together, so a picture on a flat wall can stop it sliding. Changes of light are estimated and removed. Kumo reuses rotated samples when it tries several shifts at one angle. It indexes the occupied neighbours of each grid cell. For large or sparse rooms it can check those same cells individually, in the same order.
4. Kumo finds the walls, floor and ceiling of each recording: large flat upright surfaces that reach above furniture, and the lowest and highest large level ones. **The building decides, not its contents.** The final fit uses only these fixed surfaces. When furniture wants another placement, the walls win and the furniture is listed as moved.
5. Each placement is judged both ways. A patch counts against it when the other recording saw something else there, or saw clearly past it: at least 10 cm behind it, more at a distance, at a fair angle, within 3.5 m and away from depth edges. A floor or ceiling found a few centimetres off is the same surface, and its offset goes into the uncertainty. Floors and ceilings are also compared spot by spot, up to 42 cm apart. A gap of up to 8 cm can be drift, so it widens the stated error. The patches are joined into connected pieces.
6. A third of the shared area is kept out of the fit, in columns 0.8 m wide. Afterwards its walls and floor are matched on their own, searching up to 1.2 m away, and so is each separate place in it. A placement 5 cm, 10 cm, 50 cm or 1 m wrong shows up as 5 cm, 10 cm, 50 cm or 1 m, and anything over 4 cm is refused. These places never move the transform. They do count when Kumo compares it with rival placements.

### Two rooms built alike, or one room rearranged

Walls and floor cannot tell two rooms built alike apart. Only what stands in them can. So Kumo weighs the furniture that disagrees against the furniture that agrees.

| What it finds | Result |
| --- | --- |
| One wall 3.5 cm or more off, or walls that make the room a different size | Refused |
| A floor or ceiling over 8 cm higher in one recording, over most of what both saw at a fair angle, and that is at least 1.5 square metres | Refused |
| One connected part of a ceiling, 1.5 square metres or more, over 8 cm higher or lower with a sharp edge, compared up to 0.7 m | Refused |
| One connected part of a floor, 4.5 square metres or more, over 8 cm higher with a sharp edge, compared up to 0.42 m, such as half a room raised by a step. A smaller part is judged as furniture | Refused |
| A connected piece of wall, floor or ceiling over 0.2 square metres that the other recording saw clearly past | Refused |
| Over 0.15 square metres of wall in one piece, or 0.25 in all, that carries something else | Refused |
| Less than 0.15 square metres of agreeing furniture | Refused |
| Disagreeing furniture up to 0.45 of what agrees, or 0.35 of it plus 0.25 square metres when over 2.5 agree. Under 1 square metre the share falls to 0.35 | Allowed |
| One disagreeing piece over 1 square metre, or a fifth of what agrees if that is more | Refused |
| Pieces under 0.04 square metres | Ignored |
| A position known only to within more than 9 cm, not counting height. A gap in height widens the stated error, which can then be 40 cm | Refused |

For example, a cluttered office may lose or gain many small things. Furniture that was only pushed counts as agreeing when the recordings share walls on all four sides. A large thing carried to another part of the room counts as disagreeing in both places, so enough other furniture has to agree. A dining table in one recording and a sofa in the other, with nothing else in common, is refused.

Two rooms can share a corner and differ in size. So shared walls on four sides are enough. Three need one more fixed match: a doorway edge, a wall end or three marks. Two need a doorway edge, two wall ends or three marks. Two or three walls are also enough when the furniture settles it: over 1 square metre agrees in place, size and colour, at three places 0.8 m apart or more, and what disagrees is under a fifth of that. Everything else is refused as `weak_overlap`.

The room survey limits how many frames it reads. In an earlier run two room scans of 700 frames, 310 MB each, took 11 seconds and 250 MB of memory on an M1 Max.

## How far to trust it

These historical results cover the room survey. Its limits were tuned on made-up homes and then scored once on 598 new pairs. The homes have noisy depth with smeared edges and holes, range error that grows with distance, dropped thin and dark things, glossy screens, curtains and clutter. The recordings drift, in height too, and gravity and light differ.

| Scored blind | Result |
| --- | --- |
| Rooms that really differ: built alike with other furniture, refurnished, with a wall moved and other pictures, or simply other rooms | 0 of 134 joined |
| Copies with the same furniture in the same places, only longer or wider | 16 of 47 joined |
| Copies whose ceiling or floor differs by 5 to 40 cm, all over or in part | 26 of 90 joined. In 18 of them too little ceiling was filmed in both, and the answer lists it in `notCompared` |
| A small room filmed from its middle, two parts of one walk that share frames | 19 of 20 joined |
| The same, first and second half | 16 of 20 joined |
| The same, first and last third | 9 of 20 joined |
| One room on two walks, some with things pushed, moved or taken away | 88 of 147 joined |
| Two parts of one walk through larger rooms that share frames | 10 of 15 joined |
| The same without shared frames | 4 of 39 joined, most of the rest share too few walls |
| Joins of the right room whose error is beyond the stated metres or degrees | 0 of 183 |
| Error at the pivot | Median 4 mm, 95 in 100 within 16 mm, worst 28 mm |

Kumo refuses many joins that are right, about four in ten here. The usual reasons are walls that drift put 3.5 cm or more apart, and too few shared walls. That is the price of not accepting wrong ones.

- The table is from generated scans. Real depth is harder, so compare one distance with a tape before relying on a join.
- **Identically built rooms that share most of their furniture can still be joined.** Two hotel rooms or two offices fitted out alike look like one room in which a few things changed. The same goes for two rooms with the same furniture in the same places where only the far end, which one recording did not show, is further away. Film through the doorway between them in one recording, so that both rooms are in it.
- **A room that differs only where one recording did not look can still be joined wrongly.** Tuning runs joined two copies that were 10 and 13 cm longer, and copies with a higher or lower ceiling that nobody had filmed. Look for `ceiling` in `notCompared`. Film all four sides and the ceiling when two rooms are built alike.
- A ceiling that slopes in one room and not in the other does not refuse a join when less than half of it is over 8 cm off. A gap that grows evenly looks the same as drift. The same goes for a step or a lowered part that is 8 cm or less, or of which both saw under 1.5 square metres of ceiling or 4.5 of floor. These gaps widen the stated error when both saw enough of the surface.
- If the recordings drift as the phone moves, no single rigid placement is exact. The uncertainty is for the shared part. It cannot see drift that both recordings have in common, or drift further along one of them.
- Kumo takes a wall painted a slightly different colour for a change of light, so fresh paint is not reported.
- If a home has two identical corners and one recording saw only the wrong one, nothing in the data can show the mistake. Kumo only knows about places it was shown.
- The uncertainty is a tuned bound, not a guarantee. It covers a right join. It says nothing about a wrong one.
