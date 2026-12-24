# Milestone 06 · Plan inside my room

Closed 2026-12-24. Plan, decisions and outcome for [milestone 06](https://github.com/wlkr-si/kumo/milestone/9): #61, #62, #63, #64.

| Piece | Issue | Status |
| --- | --- | --- |
| Proposed equipment and paths | #61 | merged 2026-12-23 in #76 |
| Cable length and obstructions | #62 | merged 2026-12-24 in #84 |
| One proposal on a plan, a 3D view and a photograph | #63 | merged 2026-12-23 in #81 |
| A fresh agent plans a router | #64 | merged 2026-12-24 in #85 |

## Decisions

- 2026-12-23 · A proposal is a local record in the recording's own metres. Every place is `observed` with a checked source, or `assumed`. Nothing in the core knows what a router or a cable is.
- 2026-12-23 · AI apps may write proposals and kept pictures, and nothing else. Deleting stays a command.
- 2026-12-23 · Free space counts as clear only where a recorded depth ray passed through it. Crossing a scanned surface is always blocked, at any angle or thickness. The word feasible is never used.
- 2026-12-23 · Pink means proposed in every picture and is used for nothing else. What is drawn and what is reported come from the same shapes.
- 2026-12-23 · A picture may never call a scanned place "Not scanned", even if that makes it slower.
- 2026-12-24 · A surface excuses a cable resting on it only where that surface was really scanned and the cable still rests there. Treating it as endless hid a post beyond a table edge.
- 2026-12-24 · Unknown is preferred to clear, and an ordinary cable (up to 5 mm radius) sets what must be right. A thick pipe sunk slightly into a board's edge can pass, and the guide says so.
- 2026-12-24 · When part of a scan cannot be read, it is left out and every answer says so. Refusing the whole scan helped nobody, and leaving it out in silence read as clear.
- 2026-12-24 · The server tells agents how to plan an installation: two places at least, every path checked, blocked and unknown counted against a place, and no word on Wi-Fi signal.

## Outcome on main at wlkr-si/kumo@3830c29

| Request | Model | Chosen | Route | Buy | Time and tool calls |
| --- | --- | --- | --- | --- | --- |
| Plain | Opus 5.6 | lower bookcase shelf | 1.67 m | 3 m | 72 s, 20 |
| Plain | Sonnet 5.6 | left end of the desk | 1.98 m | 3 m | 66 s, 21 |
| With a straight line suggested | Opus 5.6 | desk, because the bookcase side blocks the line | 0.87 m | 1.5 m | 76 s, 27 |

Two authorized phone scans were planned privately in 139 and 128 s. The marks were on the right things, and more of each route was blocked or unknown than in the office. Pictures and replies are on [#64](https://github.com/wlkr-si/kumo/issues/64).

## What this does not show

- A cable bought or measured against a plan.
- AI apps other than Claude Code.
- Signal or coverage, which is milestone 08.
- Two rare misses when clearance is asked for (#86).
