# Working on Kumo

Kumo gives AI agents the ability to see, understand and plan changes to the physical world. Judge a change by the request an agent can now fulfill and the result a person can see.

**Current goal** — Milestones 01 to 12 are done, and the owner chooses the next one. An agent can plan a [router installation](https://github.com/wlkr-si/kumo/issues/64), [join recordings](https://github.com/wlkr-si/kumo/issues/65) into a home, [compare two routers](https://github.com/wlkr-si/kumo/issues/66), [try a desk](https://github.com/wlkr-si/kumo/issues/68), [walk through the home](https://github.com/wlkr-si/kumo/issues/69) with the changes in it and say [what changed](https://github.com/wlkr-si/kumo/issues/70) since the last scan. Until a milestone is open, work only on what was assigned.

The owner records a place and asks a question. Agents handle inspection, alignment, calculations and rendering. Deliver images and supporting data directly to the calling agent. Keep the iPhone focused on capture and reuse external tools such as Blender through Baku where useful. For current operations, see [asking questions](docs/ask.md), [connecting an AI app](docs/connect.md) and [opening a 3D view](docs/view.md).

## Pick up a task

1. Read the [roadmap](docs/roadmap.md) and the [pinned tracker](https://github.com/wlkr-si/kumo/issues/1). Start with the lowest numbered open milestone by title. Take an open child issue whose blockers are closed and which has no active owner. Skip deferred work. If an issue was assigned explicitly, follow that scope.
2. Read its acceptance criteria. Confirm the current command with `./kumo --help` after [building](docs/build.md). For a baseline use `./kumo inspect dist/office.kumo` and `./kumo quality dist/office.kumo`.
3. Keep one observable outcome per change. Include the issue number, exact commands, a success, a failure and any unverified device behavior. Keep status and dependencies on GitHub.

## Preserve the mission

- A recording can outlive the camera and the model that read it. Preserve originals and keep measured observations, reconstructions, inferences and proposed edits distinct. An answer should point back to its recording, time and region.
- Check what the selected sample supports. Missing depth, scale, pose or clock alignment stays unknown. A sighting says when an object was visible. Use independent tape readings for fit.
- Keep capture simple. Store and process locally. Use the generated office for public examples. Keep real camera images, video, scans, derivatives, private paths, credentials and signing material out of commits, issues and releases.
- Build models for both people and agents. Let each inspect the same surface, distinguish photo detail from measured shape and follow a point back to its source. Compare exported models against withheld views and count gaps as well as disagreements. For detail work, say which question the improvement should help answer and show the same area in both models and an unused photo.
- When the owner supplies recordings for alignment, start with an empty local library. Check joins against views the matcher did not use and show where the recordings disagree. Keep that proof local. For a local comparison, show the same samples under both placements and report where agreement gets worse.
- For performance work, time the full request from an empty library and again in a new process. Compare measurements, source references and refusals, and check a changed recording.
- Put decisions and validation in the shared core. Expose each new action and its state programmatically with stable IDs, structured results, actionable failures and help. The viewer and agents use the same operations.

## Find the code

| Area | Start here |
| --- | --- |
| iPhone capture | `ios/Kumo/Scanner.swift`, `ios/Kumo/Sensors.swift`, `shared/Recording.swift` |
| Reading and measurement | `core/capture.ts`, `core/geometry.ts`, `core/quality.ts`, `core/size.ts`, `core/picture.ts`, [KUMO/1](docs/recording.md) |
| Rooms and answers | `core/rooms.ts`, `cli/rooms.ts`, `core/answer.ts` |
| Overhead plan and drawings | `core/plan.ts`, `core/drawplan.ts`, `core/drawing.ts`, `cli/plan.ts`, [plan guide](docs/plan.md) |
| Places, clocks and transforms | `core/places.ts`, `cli/places.ts`, `web/places.ts`, [places guide](docs/places.md) |
| Fitting two recordings together | `core/align.ts`, `core/shell.ts`, `cli/align.ts`, [align guide](docs/align.md) |
| Aligning room passes, long walks and stairs | `core/walkframes.ts`, `core/landmarks.ts`, `core/pass.ts`, `core/flights.ts`, `core/overlap.ts`, `core/registration.ts`, [walk checks](docs/align.md#long-walks) |
| Comparing a local view with the whole walk | `core/local.ts`, `core/drawoverlap.ts`, `cli/overlap.ts`, [overlap guide](docs/align.md#compare-one-part-of-a-walk) |
| Repeat observations and possible tracking jumps | `core/revisit.ts`, `core/shift.ts`, `core/edgecheck.ts`, `core/drawrevisit.ts`, `cli/revisit.ts`, [return visits](docs/align.md#check-a-return-visit) |
| Router layouts and estimated coverage | `core/network.ts`, `core/drawnetwork.ts`, `cli/network.ts`, `tools/network.mjs`, [network guide](docs/network.md) |
| What changed, stale plans and sensor readings | `core/changes.ts`, `core/backing.ts`, `core/standing.ts`, `core/spots.ts`, `core/readings.ts`, `core/drawchanges.ts`, `cli/changes.ts`, `cli/side.ts`, [changes guide](docs/changes.md) |
| Several recordings as one home | `core/home.ts`, `core/drawhome.ts`, `cli/home.ts`, `cli/homecache.ts`, [home guide](docs/home.md) |
| Checking a turn at a walked entrance | `core/home.ts`, `core/segment.ts`, [home guide](docs/home.md) |
| Checking a close-up against a reserved camera | `core/holdout.ts`, `core/depthcheck.ts`, `core/modelcheck.ts`, `core/closecheck.ts`, `core/markviews.ts`, `core/drawclose.ts`, [same point in a close-up](docs/detail.md#check-the-same-point-in-a-close-up) |
| Photo detail and depth support | `core/detail.ts`, `core/rejoin.ts`, `core/volume.ts`, `core/texture.ts`, `core/detailroom.ts`, `core/detailmodel.ts`, `core/drawdetail.ts`, `cli/detail.ts`, `cli/paint.ts`, `cli/draw.ts`, `tools/Picture.swift`, `web/detail.ts`, [detail guide](docs/detail.md) |
| Adding depth from another recording to a room model | `core/roompair.ts`, `core/roomfit.ts`, `core/volume.ts`, `core/detailmap.ts`, `core/detailview.ts`, [paired rooms](docs/detail.md#fill-in-a-room-from-a-second-walk) |
| Finding another photo of a detail | `core/angles.ts`, `core/anglepatch.ts`, `core/drawangles.ts`, `cli/angles.ts`, [camera angles](docs/detail.md#find-another-camera-angle) |
| Textured surfaces across a home | `core/model.ts`, `core/surfacepose.ts`, `core/fusion.ts`, `core/witness.ts`, `core/trim.ts`, `core/foreground.ts`, `core/modelasset.ts`, `core/readmodel.ts`, `core/modelview.ts`, `cli/modelbuild.ts`, `cli/modelcache.ts`, `cli/model.ts`, `web/model.ts`, [model guide](docs/model.md) |
| Opening the same surface from an agent and an offline page | `core/modellink.ts`, `core/render.ts`, `web/model.ts`, `web/modelscene.ts`, [model links](docs/model.md#open-the-surface-an-agent-picked) |
| Recovering colour and matching neighbouring photos | `core/modelphotos.ts`, `core/seams.ts`, `core/texels.ts`, [colour sources](docs/model.md#where-the-colour-came-from) |
| Checking a saved model against reserved depth | `core/reserved.ts`, `core/checkmesh.ts`, `core/modelcheck.ts`, `core/drawcheck.ts`, `cli/modelcheck.ts`, [model checks](docs/model.md#check-the-model-against-reserved-views) |
| Inspecting a home in 3D | `core/homeview.ts`, `core/homepoints.ts`, `core/homeframe.ts`, `cli/homepage.ts`, `web/home.ts`, `web/homephoto.ts`, `web/scene.ts`, [offline home](docs/home.md#inspect-a-3d-home-offline) |
| Comparing camera corrections through a walk | `core/trajectory.ts`, `core/adjustment.ts`, `core/refinement.ts`, `core/reframe.ts`, [camera corrections](docs/home.md#compare-a-walk-with-and-without-camera-corrections) |
| Clients | `cli/main.ts`, `cli/open.ts`, `mcp/server.ts`, `web/main.ts`, `web/answers.ts`, `web/load.ts`, `core/view.ts`, `cli/view.ts`, `core/render.ts`, `cli/keep.ts`, `cli/moment.ts`, [ask guide](docs/ask.md) |
| Website | `site/`, [how it is made](site/README.md) |
| Reproducible input | `tools/Fixture.swift`, [field guide](docs/field.md) |
| Proposed equipment and paths | `core/proposal.ts`, `cli/proposal.ts`, [proposals guide](docs/proposals.md) |
| Things, matches and cables | `core/inventory.ts`, `core/things.ts`, `core/trace.ts`, `core/strand.ts`, `core/photographed.ts`, `core/corrections.ts`, `core/drawthings.ts`, `cli/inventory.ts`, [inventory guide](docs/inventory.md) |
| Route length and obstructions | `core/route.ts`, `core/obstruct.ts`, `cli/route.ts`, [routes guide](docs/routes.md) |
| Single objects | `core/object.ts`, `cli/object.ts`, `web/objects.ts`, [objects guide](docs/objects.md) |
| Walking through a home in two looks | `core/walk.ts`, `core/massing.ts`, `core/drawwalk.ts`, `cli/walk.ts`, `web/walk.ts`, [walk guide](docs/walk.md) |
| Products, fit and layouts | `core/product.ts`, `core/lengths.ts`, `core/layout.ts`, `core/leftover.ts`, `core/fit.ts`, `core/drawfit.ts`, `cli/fit.ts`, [fit guide](docs/fit.md) |
| Proposals on pictures | `core/overlay.ts`, `core/drawoverlay.ts`, `core/overlaylabels.ts`, `cli/overlay.ts`, [overlays guide](docs/overlays.md) |

Run `npm run check`, `npm run build` and the affected command. For viewer changes, exercise the same operation in the viewer. For Swift and iPhone changes, follow the [iPhone build steps](docs/build.md#iphone). Report physical checks separately from compile results.
