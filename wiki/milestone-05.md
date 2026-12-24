# Milestone 05 · Draw my room

Closed 2026-12-23. Plan, contract and outcome for [milestone 05](https://github.com/wlkr-si/kumo/milestone/8): #58, #59, #60. #12 from milestone 07 has no open blocker and runs beside them.

| Piece | Issue | Status |
| --- | --- | --- |
| Shared camera and projection (`core/camera.ts`) | contract | merged first |
| Scaled overhead plan | #58 | merged 2026-12-23 in #77 |
| Rendered views without a window | #59 | merged 2026-12-23 in #74 |
| Places, clocks and transforms | #12 | merged 2026-12-23 in #75 |
| One prompt, a plan and two views | #60 | merged 2026-12-23 in #78 |

## Contract

- World coordinates are the recording's own frame: metres, Y up. Nothing recentres or rotates it silently.
- `project(camera, point)` in `core/camera.ts` is the only world to image mapping for plans, renders and photographs. An integer image coordinate is a pixel centre, x right and y down from the top left, as in `size` and `picture`.
- A plan looks straight down. Image right is +X, image down is +Z. `origin` is the world X and Z at image 0,0. `low` and `high` bound the drawn heights.
- A perspective camera uses a column-major camera-to-world `pose` looking down local -Z, the same as a stored frame, with `intrinsics` in output pixels.
- Every returned drawing or view carries `recordingId`, `camera`, `units` and a `reference` that reproduces it exactly. Results say whether a picture is `drawn`, `rendered` or an original `photograph`.
- Surfaces are `observed`, `inferred` or `unseen`. Later proposals are `proposed`. These words are shared by JSON, drawings and docs.
- A command is a thin layer over a core function. The server for AI apps calls the same function, takes room names only and writes nothing. Images for AI apps stay under 650,000 bytes.
- Refusals use `Refusal` with a stable code and a next step.

## Ownership

| Owner | Files |
| --- | --- |
| #58 | `core/plan.ts`, `core/drawing.ts`, `cli/plan.ts`, `docs/plan.md`, `tools/Picture.swift`, `cli/draw.ts` |
| #59 | `core/render.ts`, `core/camera.ts` (additions only), `cli/view.ts`, `docs/view.md` |
| #12 | `core/places.ts`, `cli/places.ts`, `docs/places.md`, the viewer files in `web/`, `cli/open.ts` |
| shared, one entry each | `cli/main.ts`, `mcp/server.ts`, `AGENTS.md`, `README.md` |

`tools/Fixture.swift` stays unchanged in this batch, so every result refers to one office.

## Decisions

- 2026-12-23 · Shane limited this run to Claude Opus 5.6 and Claude Sonnet 5.6 for the orchestrator, workers, reviewers, retries and demonstrations. Every `yoke` refresh is filtered to those two. Global settings are unchanged. The reviewer is the other of the two models.
- 2026-12-23 · Renders come from a software renderer in the core rather than a browser or Blender, so an agent gets a picture on any machine with Node and no window can open. Its depth buffer also answers what hides a point, which #63 needs.
- 2026-12-23 · #11 waits for #58 although it has no open blocker, because both need single objects separated from the class mesh and one of them should own that code.
- 2026-12-23 · Synthetic proof pictures live on the `proof` branch and are linked from issues, so main carries no generated images.

## Superseded parts of the contract

- 2026-12-23 · "Writes nothing" no longer holds for the server. It writes proposals (#61) and keeps the pictures it returns for 30 days (#60). It still changes no recording, room name or place.
- 2026-12-23 · `tools/Fixture.swift` changed once, to add the later scenes (#73). The office kept its values.

## Outcome on main at wlkr-si/kumo@a7cf9fe

| | Sonnet 5.6 | Opus 5.6 | True |
| --- | --- | --- | --- |
| Desk width | 2.00 m (1.95 to 2.05) | 2.00 m (1.95 to 2.05) | 2.00 m |
| Seen walls | at least 4.65 and 3.47 m | the same | 4.75 and 3.55 m where the scan stops |
| Time and tool calls | 21.6 s, 5 | 21.0 s, 5 | |

Prompt, pictures and the refused video are on [#60](https://github.com/wlkr-si/kumo/issues/60#issuecomment-8017700583).

## What this does not show

- Accuracy on a phone scan against a tape. Two private scans were drawn and looked right.
- AI apps other than Claude Code, or how each shows a local picture.
- A room with a mirror over a whole wall, which is drawn twice as long.
