# Draw a home from several recordings

Ask “Show me how my rooms connect, and where you need a better view.” Walk through the rooms while recording, in as many recordings as you like. Kumo works out how they fit together.

```sh
./kumo home dist/home-1.kumo dist/home-2.kumo dist/home-3.kumo dist/home-4.kumo home.png
./kumo home Home home.png --from "Room 1" --to "Room 2"
./kumo home Home --from home-1/table-1 --to home-2/object-1 --json
```

Give a [place](places.md), or one or more rooms or scan paths. Without an output path it only answers. It prints a short list, or everything as JSON with `--json`. An AI app gets the same answer and picture from `draw_home`. The recordings are only read, up to 12 at a time.

## Inspect a 3D home offline

To export one continuous surface, [build a textured home model](model.md). The point viewer below lets you compare the individual recordings and their placements.

```sh
./kumo home dist/home-1.kumo dist/home-2.kumo --page rooms.html --json
./kumo home dist/home-1.kumo dist/home-2.kumo --page evidence.html --previews --json
./kumo home Home plan.png --page home.html --json
./kumo home WALK1 WALK2 --page comparison.html --previews --refine --json
```

Give a new HTML path. The page includes private camera colours, depth points, names and locations within the home. It needs a browser with WebGL 2 and works without a connection. Kumo never launches a browser for this command. In an AI app set `page: true` on `draw_home` and open the returned local `page.path`. Omit the option to skip building the 3D view.

Choose a floor, or **All** to keep the original vertical spacing. Each floor starts 18 cm below its estimated ground to include the floor surface. A stair recording can contribute to multiple floors. **Cutaway** hides points above 2.1 m on each floor. **By source** colours points by recording. The percentages are each recording's share of the samples on that floor or in that area before you hide any recordings. They do not measure coverage. Unjoined groups have separate coordinates and cannot be overlaid.

Choose an area to compare the **Whole fit** with the **Local fit**. The page uses the same frame ranges, radius and height limits as [the overlap picture](align.md). The observations and camera stay fixed while the placement changes. Each gap is the median over corresponding details with their camera pair left out of its own local fit. This shows agreement in that area. It does not establish dimensions or change the plan, saved placements or routes. Saved mappings alone provide no local comparison.

The page keeps up to 1.8 million depth samples in total, at most 600,000 per recording. It looks at up to 288 frames per recording, skips missing or low-confidence depth and favours nearby surfaces facing the camera within each small spatial cell. A sample keeps its frame, depth pixel, colour and depth rounded to 0.1 mm. That is the storage precision. Sensor and tracking errors can be much larger. Choose a visible point to see the observation behind it. Where several dots blend at an edge, check the original frame. Use the original recordings to measure.

### Compare a walk with and without camera corrections

When a wall doubles or a doorway looks fuzzy, ask for `--refine` with `--page`, or set `page: true, refine: true` on `draw_home`. Choose **By source**. Switch between **Whole fit** and **Refined** to see the same samples from the same angle. In a checked area you can also choose **Local fit**. The floor, cutaway and area boundaries use the original placement in all three views.

Kumo starts with the automatic joins in each group. It uses depth from up to 180 frames per walk to adjust camera positions and horizontal angles. It matches nearby patches that face the same way. Neighbouring camera corrections move together, with more freedom at a possible tracking jump. Kumo interpolates within a continuous section and leaves sections without a fit alone. A correction affects the displayed model only. Original samples, the plan, routes, measurements and saved mappings stay as they were.

Check `page.refinements` for each group's `applied`, `code` and `message`. Kumo checks both directions of every join using separate frames left out of this adjustment. It also checks repeat observations within a recording at least 12 seconds apart. Large shifts, thin overlap, conflicting checks or little improvement keep the whole fit. A checked result starts in **Refined**. A gain across a group can still make a particular corner worse.

- `total` sums comparisons between walks. `comparisons` also includes return visits where `from` equals `to`. A patch can count in more than one comparison. Counts describe these checks across the group regardless of the current floor or what is hidden.
- `before` and `after` count source patches with a similarly oriented surface within 3.5 cm along the patch normal. `gained` and `lost` count changes on the same source samples. The point the other camera sees may change. These are signs of surface agreement. They do not give the physical accuracy of a dimension.
- `beforeMissing` and `afterMissing` count patches with no comparable surface. `beforeFree` and `afterFree` flag patches where a camera saw through the proposed surface with no supporting match. Those sets can overlap. `worst` identifies the frame with the largest drop in matches, if any.
- `tracks` identifies recordings, possible breaks and fitted frame counts. In the page, `kumo.list().refinements` includes the actual corrections at those frames. Each knot gives a time in seconds, camera position `eye` in original group metres, a `shift` in metres and `yaw` in radians about the camera’s vertical axis.

### Follow a point to a photograph or a model

Click a surface or focus the 3D view and press Enter to pick the centre. **Copy for agent** gives the point and requests for an agent. Pass `lookCloser` to `look_closer` to open a crop, `findAngles` to `find_angles` to check another view or `buildDetail` to `build_detail` to [reconstruct a close-up](detail.md). Pass `buildRoom` to the same tool to see the area around the camera. The request uses a wider radius for a sample over 3 m away. It is null beyond 4.5 m. These tools need the original recordings in Kumo's library. In a comparison the search starts in the other recording. Check what each request returns. A depth point alone cannot guarantee a clear photo, another angle or enough views for a model.

Use **Show in room** to open this recording and floor and put a bookmark in the local URL. Kumo tries to put the selected sample at the front. It checks views from above, then the original line of sight and nearby angles. This can mean looking up at a light or ceiling. The ring is green when the drawn surface at its centre is within 6 cm of the selected depth along the viewing axis. It turns amber while moving or when a nearer surface or gap prevents a match. This check only describes the view. It doesn't verify the physical location or distinguish overlapping objects. Escape clears the selection.

If a sample appears in front, **Look through** opens a circle and hides foreground surfaces up to the selected depth. The circle has an amber outline. Even with a green marker, a sample within 6 cm can overlap the selected one. These overlaps get a smaller circle. **Close cut** restores the foreground. **Select nearer point** follows the blocking observation to its own frame and photo. The cut follows the selected point as you orbit. Choosing another point, changing the floor or filters, or clearing the selection closes it.

The foreground reading describes the distance along the current viewing direction between the selected point and the surface drawn in front of it. Changing the camera can change which sample appears in front. The two frames may be different views of the same object. The cut only changes the drawing. It cannot establish a gap, an object thickness or which reading is correct.

Add `--previews` or set `page: true, previews: true` on `draw_home` to include reduced colour frames with a marker. This increases file size and can expose surroundings outside the crop, hidden recordings and areas above the cutaway. Treat the entire file as private. Without previews you still get point colours, comparison thumbnails, source references and the same actions.

The depth `pixel` is on the original sensor grid. The `photo.pixel` is a rounded, upright photo coordinate. Both start at zero. `recordingPosition` stays in the recording's frame. `position` uses the displayed group, view and placement. Changing fits retains the source and image pixel while the displayed position can move. Hiding the point clears it. Use a point ID with the page that returned it. A different set of recordings can change which points are kept.

### Drive the page

Wait for `window.kumo?.ready` or check `window.kumo?.error`. A failed action returns `{error:{kind,code,message}}`. For a screenshot wait for `kumo.snapshot().rendered` after changing the view.

| Call | Result |
| --- | --- |
| `kumo.list()` | Groups and floors, recording IDs, source colours, checks and area IDs. Each area has a `showOverlap` request for the original comparison. |
| `kumo.snapshot()` | Current selection, camera, sample counts, point, `marker` and `preview`. For an image wait until `rendered` is true, the marker has left `moving` and the preview has left `loading`. |
| `kumo.select({group:1,floor:1,look:'source'})` | Choose a group and floor. Set `floor:null` for all floors. A selection can also include `sources` as a list of recording IDs, `look:'colour'` or `cut:false`. |
| `kumo.select({view:id})` | Enter a checked area of the current group. Switch with `kumo.select({placement:'home'})` or `placement:'local'`. Use `view:null` to leave. |
| `kumo.select({placement:'refined'})` | Show the checked adjustment. Switch back with `placement:'home'`. If unavailable, check `kumo.list().refinements` for the reason. |
| `kumo.setCamera({azimuth:45,elevation:60})` | Adjust the view in degrees. Elevations range from −90 to 90. Negative values look up. Also accepts positive `distance` and `target:[x,y,z]` in metres. Use `kumo.top()` or `kumo.reset()` for preset cameras. |
| `kumo.pick(x,y)` | Read the sample at a CSS pixel relative to the canvas. `point.position` uses the displayed placement, `pixel` is the stored depth pixel and `time` is in seconds. Use `kumo.clear()` to clear the selection. |
| `kumo.locate(point.id)` | Select that exact sample without changing the camera or filters. Returns `no_sample` if filtered out. |
| `kumo.reveal(point.id)` | Select its recording and floor and try different camera angles. Also works on opening the page with `#point=` followed by the URL-encoded ID. Check `marker` for `visible`, `covered`, `gap`, `outside` or `none`. |
| `kumo.reveal(point.id, true)` | Try to show that sample, allowing a cut if something is in front. Equivalent to appending `&peek=1` to a point bookmark. Leave the second argument out for an intact view. |
| `kumo.peek(true)` | Open a cut at the current angle. Returns `no_sample` without a selection and `no_obstruction` without a settled foreground. Use `kumo.peek(false)` to close it. |
| `kumo.preview()` | When `preview` is `ready`, returns the point ID, photo reference and a marked PNG data URL. `none` means no point, `unavailable` means previews were omitted and `error` means the selected preview failed to open. |

After the marker settles, `snapshot().point` is the original selection. `surfaceId` identifies the drawn sample under its centre or is null in a gap with no hit. Compare `surfaceId` with `point.id` for an exact match. A green marker or an open cut can still leave a different sample in front. For a different reading more than 1 mm nearer, `obstruction.point` gives its source requests. Its `obstruction.kind` is `overlap` up to 6 cm or `covered` beyond that. Pass its ID to `kumo.locate` to select it. `obstruction.alongViewMetres` describes the uncut picture and stays available while looking through. `peek` reports whether the cut is on and `radiusPixels` is its radius in CSS pixels, zero when hidden. Picking inside the circle uses the clipped surface.

## Read the drawing

The marks are those of [the plan of one room](plan.md): black walls were seen, orange was worked out and hatching was never seen. In addition:

| Mark | Meaning |
| --- | --- |
| A separate drawing under its own heading | These recordings could not be joined, and the heading says why. Where they are drawn on the page says nothing about where they are |
| Blue | Two recordings differ about this, such as a chair that was moved. The text below says how |
| Black circle with a number | A better view is needed here. The list below says what to film |
| Green line | The route. Orange on it is floor nobody saw |

Everything is at one scale. A wall that several recordings saw is drawn once, along its longest reading and as far as any of them saw it. No wall that was seen is left out: one that fits no other is drawn beside it. A table that several recordings saw is drawn once, from the one that saw it most completely. Kumo never averages two readings. The heading of each group gives the largest error any of its joins, saved or computed, adds where a camera went.

## How recordings are joined

`joins` has one entry for each recording. A name over 26 characters is shortened everywhere in the answer, and `fullName` has the whole one.

| `join` | Meaning |
| --- | --- |
| `saved` | You saved where it goes in this place, with [`map-space`](places.md) or [`align --save`](align.md) |
| `computed` | Kumo [fitted it](align.md) to the recording in `to`, either on this request or on an earlier one with the same inputs. `heldOutResidual` is how far apart the two put places that were kept out of the fit |
| `sets the frame` | Its own coordinates are used for its group |
| `refused` | It is drawn apart. `refused` has the code, the reason and `nextView`, the view that would settle it. When available, `look` points to a distinguishing detail and `comparison` gives the recording IDs and rejected candidates or depth check |

Each `placement.transform` maps that recording into its group frame. The column-major matrix uses metres and Y points up. `placement.uncertainty` includes earlier joins in the chain. `placement.floorMetres` is the height of the main floor used for grouping, or null when a floor was unavailable. Compare placements only within one group.

A recording can connect two others that share no views. For example, a walk up the stairs may overlap one walk in a lower room and another at the upper landing. The same [walk checks](align.md#long-walks) apply as for `places align`. Look at `method`, `frames`, `walk`, `conflictShare` and `runnerUp` for the evidence on each computed walk join. The alternative transform and the example points in `walk.contradictions` use the frame of `to`. A small median gap between matching surfaces can coexist with larger local disagreements.

A [short room pass](align.md#one-room-within-a-long-walk) can join a longer walk. In `walk.pass.heldOut.pairs`, use `passFrame` in `walk.pass.recordingId` and `walkFrame` in the other recording, regardless of join order. When a pass fails the depth check, `refused.comparison.conflict` can point to two conflicting frames. Check `refused.comparison.alternativePass.pairs` for evidence of another possible location.

If `walk.localGap` is present, the join's `say` line names the size of the gap and the two frames to check. Use the recording on that row for `localGap.from` and its neighbour in `to` for `localGap.to`. Apply each recording's own `placement.transform` to its point before comparing the two on the plan. For a tight fit, measure in the room itself.

If a join includes `showOverlap`, pass it directly to `show_overlap` to [compare the two walks](align.md#compare-one-part-of-a-walk). For a specific gap, check that `walk.local.gapView` names the chosen view. Other views can cover a different room. Stay within both coloured frame ranges and the crop. The marks across the bars show abrupt camera movement. Each comparison keeps the whole-home drawing and its error estimates intact.

Kumo checks for a different height on a return visit and for sudden shifts in a walk, including sideways shifts. Report `revisit.say` when present, even on a saved or refused join. Pass `showRevisit` to `show_revisit` to [inspect the evidence](align.md#check-a-return-visit). For another shift, pass the recording ID and one of the IDs in `revisit.steps` as `room` and `view`. The check never changes the drawing or the join. An absent warning leaves unexamined parts of the walk unknown.

The numbered suggestions in `betterViews` include a one-based `group` and `storey`. Kumo uses the heights of both observations to locate a gap, even when the walk spans several storeys. It marks the first observation and provides its `recordingId` if both points lie near the same single floor, from 10 cm below it to 1.8 m above. For overhead details or uncertain storeys, check the frames in `walk.localGap`. The error in the floor heading accounts for the whole chain of placements out to the furthest camera. It can be much larger than the gap at a particular point.

Kumo compares a new recording with every recording already in the group. At least one fit must hold, and all successful fits must agree on where it goes. Another recording can bridge missing overlap. A competing placement (`ambiguous_alignment`) or conflicting elevation (`heights_disagree`) keeps it separate even when a bridge exists. `contradictions` lists places where one recording saw a surface and the other saw something else or looked straight through.

**A join can still be wrong**, for example between two rooms with the same furniture. When one recording saw a wall and another looked straight through it, `disagreements` says so, the wall is blue and the join carries a `warning`. The same goes for a corner that two recordings put apart by more than the join allows. When the walls disagree by more than the stated error of the join, in two places or over 1.2 m, a route or distance that would use the join is refused with `join_in_doubt`. The length of a wall that would use the join is given without a range, with the reason and `joinInDoubt`, and is not written on the drawing. Inside a single recording Kumo still answers, and `usedOnly` names what the route rests on. A smaller difference is added to the answer in words. Check one distance with a tape before relying on a join.

A computed join is temporary. To keep a join in a place, use `./kumo places align PLACE RECORDING --to RECORDING --save`.

## First and repeat requests

Kumo builds each recording's plan and checks every pair unless both placements are already saved. On a computer with at least four available cores and 4 GiB of available memory, Kumo can build two plans at once. If every recording is a long walk and at least ten cores and 12 GiB are available, it can build up to four.

For short rooms it also limits the number of simultaneous comparisons to the number of recordings, and releases each worker when it runs out of pairs.

When all the inputs are long walks it can also start comparing them while those plans are being built. For these comparisons Kumo skips the single-room model. It uses a smaller depth buffer only if every depth in that view has exactly the same value in both formats. Long walks share their sampled views across comparisons and compare one pair at a time. In an AI app Kumo starts no new pair after 90 seconds. If it returns `still_comparing`, ask again with the same recordings to continue.

The `plan` command and `draw_plan` reuse these plans. You can also draw a room first. Kumo then adds any missing door and return-visit checks the first time you include that room in a home.

Read `cost` in the JSON or `draw_home` answer. `plansBuilt` counts recordings processed from scratch, `plansReused` counts earlier plans used again, and `pairsCompared` counts fresh comparisons. A changed recording needs a new plan and new comparisons with that recording. Other unchanged recordings can keep their plans.

`homeReused` is true when an agent uses the same combined home again. The running server can keep one complete home and its doorway observations for up to ten minutes after the last use. Each request checks the current files, names, place and selected joins before reuse. A different home, a change to those inputs, an omitted recording or memory pressure can force a rebuild. A route still uses the requested endpoints, and a saved walk still needs matching recordings. A new process can use the earlier plans and comparisons but assembles the home afresh.

Kumo keeps private temporary files under `~/Library/Caches/Kumo`, or under `KUMO_HOME` when set. The `home-plans` folder holds up to 24 derived plans, including measurements, source references, grids, door observations, mesh face numbers for objects and the points used to look at them. The `alignments` folder holds pair decisions and their evidence. Neither stores camera images or raw depth frames. These files reveal the layout of a place. Keep them local. Kumo checks file identity, size and change times and only reuses results from the same build for up to 90 days. A missing or unreadable cache just means more work. Original recordings are still required.

A saved join that stands on a mapping you later corrected is [stale](places.md#correct-a-mapping). Kumo says so, does not draw it, and fits the recording again.

## Rooms

For a recording without a usable mesh, Kumo checks up to 240 views spread across the walk. At a short break in a wall it looks for depth readings both high and low before inferring that the wall continues to a corner. A clear view through the break or a continuous crossing can rule that out. When two walks turn through the same opening and see clear space overhead, Kumo can avoid drawing an extra doorway across the turn.

The floor is split where a wall has a doorway or an opening, and at a gap at the end of a wall when a camera walked through it or there is a lintel above it. A wide passage with no wall end beside it stays one room.

A walk can connect two patches of floor across a gap in the scan. Kumo checks the camera path against the same wall ends, door frames and openings it drew on the floor grid. A camera at a threshold can be on the opposite side from the centre of its 5 cm cell. Kumo skips that sample when deciding whether the patches belong together. It also skips samples where the floor grid has only an estimate. The walk can still show that somebody went through the door.

When attaching a small patch to a room, Kumo follows cells within 30 cm of observed or covered floor. Walls and doorways stop the search. It estimates the remaining unseen area afterwards, so a long gap around a wall cannot put a distant landing in the room. An object on an unassigned patch can still have source photos under `elsewhere`.

Each room and floor level has an `id`, such as `room-844485`. It comes from the first recording that shows the room, in the order they were linked, or by date when you name rooms. It stays the same when you open the home again or add a later recording, for the same version of Kumo. If a later recording shows that one room is really two, the larger part keeps the ID. The number in “Room 1” follows the same order.

Each room gives the floor that was seen, its walls and things with the recordings that show them, `drawPlan` for [`draw_plan`](plan.md) and `viewRoom` for [`view_room`](view.md). Those two use the coordinates of that one recording. Everything else is in the shared frame of its group.

A small room with furniture can have little visible floor. Kumo usually needs a square metre of bare floor to start a room. When it sees at least half that much and the floor under things brings the footprint to a square metre, it can use a round trip through a doorway. It checks for a wall above the opening and follows the camera onto measured floor on both sides. Covered and unseen areas stay out of the visible floor total.

In such a room, `walkedEntrance` gives the opening ID, the recording ID, `enteredAtFrame` and `leftAtFrame`. Pass its `lookCloser` to `look_closer` for a photo inside. To see a crossing, substitute either crossing frame in that request. A single view looking in from the hall cannot establish a visit.

Each opening says which rooms it joins, how much is known about its width and whether a camera went through it. An opening nobody walked through may be glass.

If a straight leg clips an obstacle, Kumo tries turns along the recorded crossings. It can move a turn up to one floor cell (5 cm) along the doorway. The new legs must stay on walkable floor, avoid walls and cross close to both recorded tracks. Kumo checks depth between changes of pixel along each leg, including 10 cm on either side. A conflicting reading on the centre line can stop a route even when another recording sees past it.

`route.through[].recordedPassage` points to the visit. It tells you that someone carried a camera through. Check the clear width in person before moving anything through it.

On `no_route`, check `recordedPassage` for the visit and pass each available `passageViews[].lookCloser` to `look_closer` to inspect the disputed spot. The box marks the depth samples used in that photo. `depth.near` counts the heights where the camera saw a surface at the spot and `depth.beyond` counts the heights where it saw past it. Kumo samples four heights from 30 to 90 cm above the floor. Some can be hidden or lack depth.

### See through a doorway

A walked opening and its entry in `route.through` include `crossings`, one `{room, frame}` per recording that crossed it. Pass an entry to `look_closer` to see the first crossing in that recording. `room` is the recording ID. The camera path must pass through this gap and continue on each side without a pause or a jump. Seeing through it or crossing another gap in the same wall leaves `walked` false.

When a camera walked between two rooms, the opening can include an `approach`. Pass `approach.lookCloser` to `look_closer` for a photo from a few steps back. Its `from` and `to` are the room IDs in the direction the camera walked, which can be the reverse of your route. In the same recording, `crossedAtFrame` is the first frame on the far side. The camera may have turned by then.

If the recordings support a view in the other direction, `approach.reverse` has its own room IDs, `lookCloser` and `crossedAtFrame`. Choose the direction that matches the route. Always use the recording ID inside the chosen `lookCloser`, since the return may be in another recording.

Kumo checks the camera path on both sides, which way the lens points and depth at several heights. If two crossings compete for the same photo, it goes to the better view. When the centre of the mapped opening falls near a jamb in one recording, Kumo can check a strip closer to the camera path. `pathOffsetMetres` reports the distance from the centre, up to 15 cm or a fifth of the span, whichever is smaller. This check still requires a clear view through the centre. It leaves the plan and width alone.

A photo is optional. An unwalked opening, an unknown room on either side or a poor view gets no suggestion. The photo shows what was visible then. It cannot tell you the clear width or whether the way is open now.

Sometimes the camera tilts down as the person approaches a door. If the entire row of samples at 1.65 m is outside the picture, Kumo can take five rows between 0.55 and 1.4 m instead. Look for `sampleTopMetres` on the photo. The number of clear depth samples required stays the same. A photo cannot establish headroom.

### One crossing with several readings

A label may cover only part of an opening. A walk may also pick up the same opening from its other side. Kumo counts a crossing once when two recordings crossed the wider gap and a camera step crosses both readings on the same wall. The openings must link the same two rooms. A closed door, a conflicting back face or a choice between two wider openings keeps them separate.

A shorter recording can end partway down a long wall. If the wall readings would diverge beyond the part both cameras saw, Kumo can use the shared part when both paths cross two distinct matching gaps. A single crossing cannot justify that match. When both cameras cross an opening, the far side can show a lintel that the near side missed. Kumo checks for depth below the lintel and for conflicting views before using it to separate rooms.

Two walks can also put the same gap on slightly different lines. To group them, Kumo checks that both walks cross both lines in the shared part of the opening. It checks the floor on both sides and follows the camera through the gap without a break. This check can also link a gap drawn from the path to an overlapping reading on the same wall. Competing matches stay separate.

For grouped openings, `sameCrossing` lists the other IDs. Each item gives a `lookCloser` request for the step they share. `readings` keeps the sizes and limits reported by the source recordings. They describe what each camera saw. The clear width stays unknown. The plan, route and walkthrough use a single doorway. The other IDs still work as endpoints.

### A door near the end of a hall

A room can start partway down a narrow hall. Kumo looks for the top of a frame, its sides and clear space below. Two separate recordings must support the frame. At least one must see both sides of the frame at its position in the plan. Kumo checks the other recordings for a blockage and skips a doubtful match. A recording with views close to the threshold and on both sides can support the room boundary even when a pause leaves the crossing unconfirmed. If a walk is slightly offset, Kumo requires a continuous crossing before using that walk at its own wall position.

If one camera sees the frame a little farther along the hall, Kumo can check up to 10 cm in either direction. The camera must pass both positions in one continuous crossing. Kumo compares the depths at the original position and reports the size of the shift in `inferredFrame.observations[].alongHallMetres`. The placement of the recording stays the same.

If the hall turns just inside the door, clear views through the turn can keep the entrance with its room. A short wall fragment can suggest another opening at the turn. Kumo skips that extra opening only when it lines up with the frame, the same walks passed through both, and their depth readings see through it at body height and overhead. Where the two recordings disagree about a corner, Kumo can check the opening in each recording at the original wall position. Each walk must cross its own opening and see through it.

Two orange ticks mark the position of an inferred frame. The distance between the side walls does not give the clear width of the doorway. The plan leaves it unknown.

For these openings, `inferredFrame.sides` names the two walls. Pass each `inferredFrame.observations[].lookCloser` to `look_closer` for a photograph that contributed depth readings above the opening. When that recording also shows a crossing, use `crossedAtFrame` in place of its `frame` to see it. The same indices work with `./kumo picture ROOM NEW.png --frame N`. A camera can be looking away as it goes through.

**What was seen is drawn, and nothing goes through it.** An open door can look like a short wall, a half wall or a narrow shelf beside the doorway. Kumo does not guess which it is. It takes a surface for an open door, and leaves it out, only in two cases:

- The phone labelled that surface a door.
- Another recording that covers the place looked or walked through it, over no more than the width of a door.

`door` on the opening says so and names the recording, for example "A door stood partly open in home-2. It is left out, because home-1 looked or walked through the place where it stood." Away from an opening, `disagreements` says it. Any other surface that may be a door stays where it was seen, and `door` says that something that may be a door stood there.

**A recording never takes away its own wall.** When the camera saw a wall and also saw something through it, `disagreements` says that it may be glass, or open lower down. The wall stays, a route goes round it, and the route repeats the note when that wall lies between its two ends. Glass that gives the phone too little depth is on no drawing, so a route may go through it. Glass that is drawn can be a little short, and a route round its end can then cross it.

- An opening is open when a camera was carried through it, or when any recording saw clear floor through it. It stays open when another recording saw a closed door there, and `disagreements` says so. A surface that covers part of an opening closes only that part.
- Carried through means that the camera went at least 0.35 m past the wall on both sides, over floor that was seen, with no wall standing where it crossed. Reaching over a counter or a half wall does not count.
- An opening is drawn closed (`drawnClosed`) only when one recording saw a surface across all of it and none saw clear floor through it.
- A piece of wall that another recording looked through lower down, such as the wall above a doorway, does not close the way below it.
- Where the scan stops partway along a wall and nobody saw past that place, a route does not cross the line of the wall.
- A gap over 1.2 m wide with nothing above it does not split a room. Neither does a gap wider than the wall beside it or one beside a half wall or a cupboard. Kumo keeps a doorway when a recording shows a door or a surface closing it.
- Two continuous side walls suggest one hall. A frame seen across the top can still divide it. Where the sides line up poorly, Kumo requires two walks through the gap with clear views above head height before treating it as one hall. A narrow gap in the depth readings alone cannot establish that.

A long wall can face several rooms. It is described in full in the first of them, and `inThisRoom` is the part each room has.

## Things

The `id` of a thing, such as `r3/table-1`, names the recording it is drawn from. `alsoAs` has its IDs in other recordings.

- `seenOnlyInPartIn` lists recordings that saw only part of it. This includes a table half hidden behind a chair, when another recording saw it whole. Two recordings differ about a size only when the one that saw less saw clear space where the rest would be.
- When the same thing stands a little apart in two recordings, or two of the same size overlap, `disagreements` says it may have been moved.
- When one recording looked straight through a place where another saw a whole thing, `goneIn` names it.

Kumo draws floors at least 1.6 m apart on separate storeys. Each `placement.storey` identifies its drawing, starting at 1. The `storeyBasis` is `floor` when Kumo saw the floor. If a walk has no measurable floor, Kumo uses the median camera height minus 1.4 m to estimate which drawing it belongs on (`camera`). A brief trip down the stairs then has little influence. With neither a floor nor camera positions it gets a separate drawing (`unknown`). In both cases `floorMetres` stays null.

## Route and distance

`--from` and `--to` each take a room such as `Room 1` or its ID, a thing or opening ID such as `home-1/table-1`, or a point as `X,Z` in the first group.

Kumo searches from both ends. With the same recordings and placements, exchanging the ends reverses the legs, crossings, unseen stretches and recording changes. The length, range and narrow spots stay the same. Kumo favours a path with enough room, then walked openings, a known range and less unseen floor. Among otherwise equal options it chooses the shorter upper estimate, then the shorter path and fewer bends.

While a home stays loaded, Kumo can reuse up to 64 paths per floor for the same start and end cells. It checks the endpoints again, measures the path and computes the uncertainty on each request. It skips narrow and failed paths when saving the results.

- `route` runs over floor a camera saw and through openings it saw, kept about 0.2 m or more from walls and furniture where there is room. A person is taken to need 0.4 m of width, except where a camera was carried through. A route that has to use a narrower gap says how wide it is and where, in `narrowest`. It gives the length, the bends, which recordings saw the floor of each part, and every stretch nobody saw. Such a stretch may be up to 0.6 m long, and only where a camera looked through the air above it. The route is for walking or for a cable on the floor. It does not promise that the way is clear at every height.
- A route prefers openings somebody walked through while recording, even when that way is longer. It uses another opening only when there is no other way. Then `say` and `through` tell you that nobody walked through it, so it may be glass.
- A route to a thing ends on seen floor within 1 m of it, on the same side of every wall and half wall. When the only floor seen near it is behind a wall, Kumo says so with `no_floor_seen`. A route to an opening or a point follows the same rule.
- `distance` is straight and level, between the middles of two things, each read in the recording its ID names. When the two are from different recordings, `joinErrorMetres` is what the join adds at those two places, [through its pivot](places.md#how-far-off-a-point-can-be). Take both IDs from one recording to leave the join out. When part of a thing was never seen and no wall limits it, `seenOnlyInPart` names it and there is no range.
- When a join has no stated error, every length across it says "with an unknown error" and has neither `low` nor `high`.

A size inside one recording never carries the error of a join.

### Read the range across recordings

Suppose a hall scan sits in a place and two room scans each line up with the hall. Moving the hall moves both rooms together. For the distance between the rooms, Kumo counts each room's fit to the hall. It leaves out the hall's placement in the building. In the plan, all three scans still carry the full uncertainty of their positions.

For a straight distance, Kumo checks the two ends. For a route it checks every point where it switches which recording supplies the floor. The range includes more than placement error. Kumo also allows for the measured objects or floor grid and the length of the path. It never uses a shorter range to overrule a disagreement between recordings.

When it can trace a shared placement, `relativeJoins` gives the recording IDs `from` and `to` and the points `fromAt` and `toAt` in the group's coordinates. At a change of floor source the two points coincide. `shared` is the first recording the two placements have in common. Each entry in `links` names a direct fit up to that recording and gives its allowance in metres, including rotation about its own pivot. The sum across the measurement gives `joinErrorMetres`.

A checked [local view](align.md#compare-one-part-of-a-walk) can increase that allowance. Inside its area in both recordings, Kumo compares the two positions of the point. It allows for the shift plus 2 cm and 1.5 times the 90th percentile of local errors measured with the matching frames left out. When this is larger than the direct fit's allowance, the link includes `directMetres`, `local.view`, `local.shiftMetres` and `local.p90Metres`. The comparison leaves the position and path alone. Check critical dimensions independently.

With separate saved mappings, a tilted frame or missing links, Kumo keeps both placement errors. A step without a shared recording has no `shared` or `links`. When no step can use a shared recording the answer omits `relativeJoins`. An unknown error still leaves the range unknown.

## Refusals

| Code | What to do |
| --- | --- |
| `rooms_not_joined` | The two ends are in recordings that could not be joined. `nextView` says what to film |
| `join_in_doubt` | The walls of two joined recordings disagree by more than the join allows, so one is in the wrong place. Correct the join, or give two things or places that one recording shows |
| `door_in_the_way` | A door, or something like one, stood in the way and left less than 0.4 m, and no recording shows the way open. `recordings` names where it was seen and `at` says where it stood. Open it and walk through while recording |
| `no_route` | No floor that was seen joins them. Walk from one to the other in one recording, with the phone tipped down |
| `no_floor_seen` | No floor was seen beside that end. Film it, or choose another place |
| `unknown_spot` | Use a room, an ID from the answer or `X,Z` |
| `still_comparing` | Ask again with the same recordings. Kumo goes on from where it stopped |
| `recording_changed` | A file changed after it was read. Run the command on stable files. |
| `no_samples` | A recording has no usable depth samples with camera poses. Omit the page or choose recordings with valid depth. |
| `too_many_recordings` | Name up to 12 |
| `home_too_large` | The recordings spread too far for one page. Name fewer |

A recording that cannot be drawn, such as a video, is named in `leftOut` with the reason, and the rest is drawn. When part of a scan cannot be read, it is left out and `notLoaded` on its join says so.

## How far to trust it

This was checked on generated homes, including copies that were turned, moved up and down, roughened and partly mislabelled. No real home has been measured. The homes had doors open, half open and shut, differently in each recording, half walls, and furniture hidden behind other furniture. Rooms come from the walls, so a wall the scan missed can make two rooms look like one, and a curtain or a tall cupboard can look like a wall. Two rooms joined by a doorway are sometimes drawn as one room: in about 1 generated home in 30 with plain doorways, and in about 1 in 8 where half walls and shelves stand right beside the doorways and many homes have a single recording. Kumo does not notice this. A route through such a doorway is still right. In the same way, a gap about as wide as a door beside a half wall or a cupboard can make one room look like two.

An open door that no other recording looked past, and that the phone did not label, stays in the way like a short wall. In the same generated homes about 1 route in 100 between rooms a camera had walked was refused with `door_in_the_way` for that reason, and some went a longer way round. Film the doorway once with the door open wide, or shut, and Kumo can tell it from a wall.
