# Working on Kumo

Kumo is the tape measure of the future. It brings the physical world into digital form, and connects the human world with AI. Judge every change by whether a person or an AI can visibly do something new.

**Current goal** — [Connect recordings of the same place](https://github.com/wlkr-si/kumo/milestone/4), so an old sighting stays tied to the view it came from.

To answer a question from a scan, follow [docs/ask.md](docs/ask.md), or [connect an AI app](docs/connect.md). To show someone the answer, use `./kumo open` ([3D view](docs/view.md)). To build, start with [#12, linking recordings to a place](https://github.com/wlkr-si/kumo/issues/12). Keep the owner's part to ordinary recordings and a few tape readings. Use the [live milestones](https://github.com/wlkr-si/kumo/milestones) for current status.

## Pick up a task

1. Read the [roadmap](docs/roadmap.md) and the [pinned tracker](https://github.com/wlkr-si/kumo/issues/1). Start with the earliest open milestone. Take an open child issue whose blockers are closed and which has no active owner. If an issue was assigned explicitly, follow that scope.
2. Read its acceptance criteria. Confirm the current command with `./kumo --help` after [building](docs/build.md). For a baseline use `./kumo inspect dist/office.kumo` and `./kumo quality dist/office.kumo`.
3. Keep one observable outcome per change. Include the issue number, exact commands, a success, a failure and any unverified device behavior. Keep status and dependencies on GitHub.

## Preserve the mission

- A recording can outlive the camera and the model that read it. Preserve originals and keep measured observations, reconstructions, inferences and proposed edits distinct. An answer should point back to its recording, time and region.
- Check what the selected sample supports. Missing depth, scale, pose or clock alignment stays unknown. A sighting says when an object was visible. Use independent tape readings for fit.
- Keep capture simple. Store and process locally. Use the generated office for public examples. Keep real camera images, video, scans, derivatives, private paths, credentials and signing material out of commits, issues and releases.
- Put decisions and validation in the shared core. Expose each new action and its state programmatically with stable IDs, structured results, actionable failures and help. The viewer and agents use the same operations.

## Find the code

| Area | Start here |
| --- | --- |
| iPhone capture | `ios/Kumo/Scanner.swift`, `ios/Kumo/Sensors.swift`, `shared/Recording.swift` |
| Reading and measurement | `core/capture.ts`, `core/geometry.ts`, `core/quality.ts`, `core/size.ts`, `core/picture.ts`, [KUMO/1](docs/recording.md) |
| Rooms and answers | `core/rooms.ts`, `cli/rooms.ts`, `core/answer.ts` |
| Clients | `cli/main.ts`, `cli/open.ts`, `mcp/server.ts`, `web/main.ts`, `web/answers.ts`, `web/load.ts`, `core/view.ts`, [ask guide](docs/ask.md) |
| Website | `site/`, [how it is made](site/README.md) |
| Reproducible input | `tools/Fixture.swift`, [field guide](docs/field.md) |

Run `npm run check`, `npm run build` and the affected command. For viewer changes, exercise the same operation in the viewer. For Swift and iPhone changes, follow the [iPhone build steps](docs/build.md#iphone). Report physical checks separately from compile results.
