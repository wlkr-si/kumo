# Milestone 03 · Film once, ask anything

As of 2026-12-22. Plan and outcome for [milestone 03](https://github.com/wlkr-si/kumo/milestone/3): #8, #10, #9.

| Piece | Issue | Status |
| --- | --- | --- |
| Shared CLI file helpers and which way is up (`core/upright.ts`) | prep for #8, #10 | merged 2026-12-22 in #40 |
| `./kumo picture`: marked upright picture and a reference that reopens it | #8 | merged 2026-12-22 in #41 |
| `./kumo size`: length, likely range, fit answer, evidence picture | #10 | merged 2026-12-22 in #42 |
| `./kumo sheet` and the [question guide](../docs/ask.md) | #10 | merged 2026-12-22 in #43 |
| Honest range for angled picks | #10 | merged 2026-12-22 in #44 |
| Blind tape check on one private phone scan | #9 | done 2026-12-22 |

## Decisions

- 2026-12-22 · A capable agent looks at pictures and picks pixels. Kumo supplies commands and has no model, account or paid service inside.
- 2026-12-22 · New commands take pixels of the upright full-resolution picture. References keep stored pixels. `measure` and `picture --a/--b` keep the depth grid.
- 2026-12-22 · A small Mac helper (`tools/Picture.swift`) draws every picture and reads the JPEG straight from the scan, so no private image goes to a temporary file. It decides nothing.
- 2026-12-22 · When a pick could belong to two surfaces, `size` takes the nearer one and widens the range to cover both, instead of overriding the fit answer (#42).
- 2026-12-22 · Picking error follows the measured edge and is shared by every view, because an agent repeats the same habit in each one (#44). Only depth noise is averaged over views.
- 2026-12-22 · Several constants in the range are judgment, listed in #42. None was tuned to make a case pass.

## Blind check for #9

1. The owner took the four tape photos separately. They stayed locked until both runs' answers were saved and hashed.
2. Run 1 used #43. A synthetic check then showed the range was too narrow for angled picks, so #44 fixed that from synthetic evidence only. Two general lines in the guide came from run 1's notes.
3. Run 2 was a different fresh agent on #44 with no access to run 1. It was named the primary result before any photo was opened.
4. A third agent wrote down the tape readings before opening any answer, then graded both runs. The orchestrator read the photos again and agreed.

| Size | Run 1, answer minus tape | Run 2, answer minus tape | Inside the range |
| --- | --- | --- | --- |
| A desk height | −1.8 mm | −1.3 mm | both |
| A fixture height | +10.0 mm | +6.2 mm | both |
| A furniture width | +9.8 mm | −13.0 mm | both |
| A second desk width | +8.4 mm | +24.9 mm | both, low confidence |

- The fit answer was yes in both runs, and the tape agrees. No object was physically placed there.
- Last seen: both runs found the same final frame, and the grader confirmed no later one. Never seen: both said so, and the grader agreed.
- Run 1 measured the furniture width between different points from the tape, because the end looked hidden. Its result there is not a like for like check.

## What this does not show

- Four sizes in one room do not test the claim that the range holds 95 times in 100. The ranges were wide next to the errors.
- The fixture height was the weakest tape reading, about 8 mm either way.
- On synthetic data, stepping every pick well inside the object still makes the answer short, and the range often misses it (#44).
- Follow-up: #45. Continuous recordings and the viewer do not have these commands (#36).
