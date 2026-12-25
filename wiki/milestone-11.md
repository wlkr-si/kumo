# Milestone 11 · Explore my world

Closed 2026-12-25. Plan, decisions and outcome for [milestone 11](https://github.com/wlkr-si/kumo/milestone/12): #69, merged in #95.

## Decisions

- 2026-12-25 · The core draws every picture beforehand. The page only shows them, so an agent and a person see the same thing and no second renderer can disagree.
- 2026-12-25 · Both looks use one camera, and at every pixel the recorded points decide what was seen. A place nobody saw drawn as solid is the worst mistake.
- 2026-12-25 · A block may not cover floor that was seen. The reviewer would have left the L-shaped counter for later. It was fixed before the merge, because a false shape in a plain model is believed.
- 2026-12-25 · A route prefers an opening somebody walked through, even when it is longer. One nobody used may be glass.
- 2026-12-25 · A long scan may take 17 to 33 s. The target of 15 s was dropped.

## Outcome on main at wlkr-si/kumo@bd343da

| Check | Result |
| --- | --- |
| 36 new generated homes, 463 views | A wall or block over free space on 0.33% of a view on average, 1.7% at most |
| Landmarks in both looks | Within 5 cm in the generated home |
| Redrawn from the reference | 34 pictures and the page identical |
| Fresh agents | Sonnet 5.6 in 79 s, Opus 5.6 in 77 s |
| Two authorized phone scans, one room each | Looks agree on what was seen to within 1% of a picture. One edge 23 cm apart, and the answer says so |

Pictures and commands are on [#69](https://github.com/wlkr-si/kumo/issues/69).

## What this does not show

- Two real rooms walked as one home.
- Anything measured with a tape.
- The drawing faults kept in #97.
