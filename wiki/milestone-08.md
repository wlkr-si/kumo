# Milestone 08 · Plan my network

Closed 2026-12-25. Plan, decisions and outcome for [milestone 08](https://github.com/wlkr-si/kumo/milestone/10): #66, merged in #91.

## Decisions

- 2026-12-24 · No existing planner could be driven by command as far as a search showed, and a ray tracer needs materials nobody knows. The estimate is small and in the core: ITU-R P.1238 for distance, P.2040 for walls.
- 2026-12-24 · Everything about coverage is called estimated. Phone readings are drawn apart from it, and readings that contradict it stop the ranking.
- 2026-12-24 · A ranking has to survive 4,000 trials over wall materials, doors, joins and the method's own error. It then ranks only about 1 comparison in 8. A tie said plainly is a useful answer, because cable, power and looks can decide.
- 2026-12-24 · When one wall decides the order, the answer names the wall and gives two spots to measure.
- 2026-12-24 · Layouts with different equipment, targets or internet entry are refused rather than compared.
- 2026-12-25 · Doors, glass and recordings kept apart, all new in the home plan, are passed on in the network answer.

## Outcome on main at wlkr-si/kumo@ec9e42e

| Check | Result |
| --- | --- |
| Longer cable, better estimate | 7.6 m against 4.25 m, 10 dB better in Room 2, ahead in 97 of 100 trials |
| One unknown wall | Plasterboard favours one layout (68 of 100), concrete the other (96). Not ranked until the wall is known |
| 400 generated homes | 3 of 156 rankings reversed, 1.9 in 100 against 3.1 stated |
| Fresh agents | Sonnet 5.6 and Opus 5.6, 47 s each. Both called coverage a tie and chose a table in each room for practical reasons |

Pictures and commands are on [#66](https://github.com/wlkr-si/kumo/issues/66).

## What this does not show

- Any real signal. The sweep's truth uses the same formulas, so it tests the logic and not radio.
- Homes as the formulas know them: the method's error comes from offices.
- A router near a doorway edge, which can look much better a few centimetres on.
