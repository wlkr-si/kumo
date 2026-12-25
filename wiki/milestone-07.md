# Milestone 07 · Understand my home

Closed 2026-12-25. Plan, decisions and outcome for [milestone 07](https://github.com/wlkr-si/kumo/milestone/4): #12 and #65.

| Piece | Issue | Status |
| --- | --- | --- |
| Places, clocks and transforms | #12 | merged 2026-12-23 in #75 |
| Joining recordings, and one home plan | #65 | merged 2026-12-25 in #89 |

## Decisions

- 2026-12-23 · A clip without camera positions cannot be aligned to a place.
- 2026-12-24 · Fixed surfaces decide a join. Furniture can support it and never carry it, because different rooms shared furniture and a desk had been pushed.
- 2026-12-25 · Two walls are enough when furniture agrees in several separate places. Stricter rules refused four of six true pairs from real scans.
- 2026-12-25 · A floor or ceiling more than 8 cm off over 1.5 square metres refuses the join. A surface that was not filmed is named as not compared.
- 2026-12-25 · Rooms furnished alike that differ only in size can still be joined. That is a stated limit, not another round of tuning.
- 2026-12-25 · The home plan never removes a seen surface without evidence: a door label, or another recording that saw past it. A route refused beside an open door is better than one through a wall.

## Outcome on main at wlkr-si/kumo@41f6477

| Check | Result |
| --- | --- |
| 598 blind pairs | 0 of 134 really different rooms joined, 0 of 170 joins outside the stated error |
| Copies that differ only in size, or in height | 16 of 47 and 26 of 90 joined, stated as a limit |
| 60 blind homes | No seen wall lost, 1 of 2,645 routes too short |
| Distance across a join | 4.76 m against a true 4.758 m, after correcting a rough guess that gave 4.85 m |
| Two authorized phone scans, cut into pieces | 6 of 6 true pairs within 20 mm, the two different rooms kept apart |

Pictures and commands are on [#65](https://github.com/wlkr-si/kumo/issues/65).

## What this does not show

- Two real recordings made at different times. The private pairs were pieces of one walk.
- A distance in a real home checked with a tape.
- Real stairs or a second floor.
