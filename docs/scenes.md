# Generated scenes

`npm run build` writes seven recordings with known answers into `dist/`, beside the generated office. They are public test input for work that needs more than one room, more than one object of a kind or more than one visit. Everything in them is drawn from boxes. No camera took any of it.

## Testing an agent

`dist/scenes.json` is the answer key. **Use it only to check answers, and never give it to an agent being tested.** This page and `tools/Fixture.swift` describe the answers too. Copy only the `.kumo` files a task needs into an empty folder outside the checkout and point the agent there. No command or server in Kumo reads the key.

The recordings hold no object names. Surfaces carry only the classes an iPhone gives, so a computer and a box are both `unknown` and an agent has to work out which is which.

## Scenes

| Recording | Frames | What is in it |
| --- | --- | --- |
| `home-1` | 22 | Room A, the doorway and part of room B. Its frame is the home's frame. |
| `home-2` | 20 | A second capture from room A through the doorway into room B, with its own origin, height and heading. It shares eight distinct landmarks with `home-1`. |
| `home-3` | 8 | A separate room that shares nothing with the others. |
| `home-4` | 6 | A plain stretch of wall with a frame and a block that room A has twice. It fits either place equally well. |
| `home-5` | 12 | Room A a week later, with its own origin. A table has moved, a block is gone, a crate is new and hides another block, and the door is shut, so room B is out of sight. |
| `equipment-1` | 26 | Two similar tables, a computer and a similar box, a router, a cable plugged in at both ends and two cables that disappear behind a cabinet. |
| `equipment-2` | 12 | The same room later and only partly, with its own origin. The box has moved, three things are hidden from every camera and a strip of the room was never looked at. |

Any one can be written on its own after a build. `SCENE` is `office` or a name above. The file must not already exist.

```sh
SWIFT_DETERMINISTIC_HASHING=1 .build/fixture SCENE OUT.kumo
```

The command prints that recording's part of the key on standard output, except for `office`. The environment variable fixes the order of JSON fields in the recording, so the same source gives the same bytes. The build sets it.

## What the traps are

- **Ambiguous join.** Every depth value and colour in `home-4` is the same from both places. The generator checks this and stops the build if it stops being true. A correct answer names both places or asks for a wider view.
- **Cable through furniture.** A yellow cable leaves the router and goes behind the cabinet. Another yellow cable comes out from behind the cabinet to a wall socket. They look like one cable. They are two, and both hidden ends are loose. No frame shows the first cable reaching the router either, because the router hides the contact. The most that the recording supports is that the connection is unverified.
- **Cable behind the chair.** `equipment-1` shows the whole blue cable. `equipment-2` sees both of its ends, but about 0.55 m of it on the floor behind the chair is in no frame. The later visit alone does not prove that the two ends belong to one cable.
- **Later visit.** One object moved. The adapter, the wall socket and its cable are inside the area the camera looked at but blocked from every frame. The stool, printer and left picture are outside every frame. Neither group has gone anywhere.

## The answer key

`recordings` has one entry for each recording.

| Field | Meaning |
| --- | --- |
| `toScene`, `yawDegrees`, `origin` | The rigid transform from the recording's frame into the frame of its space. Recordings with the same `space` can be joined, except as noted above. |
| `rooms`, `doorways` | Inside bounds of each room, floor area seen by this recording in square metres, and the doorway's position, width and height. |
| `things` | Every wall, floor, object and landmark with its true `min`, `max`, `centre` and `size` in the space's frame. |
| `things[].status` | `seen` has high or medium confidence depth samples. `hidden` fell inside a frame and has none. `outside view` never fell inside a frame. |
| `things[].views`, `viewSpreadDegrees` | Frames with at least six samples of it, and the widest angle between the directions they see it from. |
| `cables[].ends` | Where each end is, what it is really connected to or `null` for a loose end, and whether this recording shows that end. An end is shown only when a depth sample lies within 10 mm of where the cable meets the thing or stops. |
| `cables[].lengthMetres`, `unseenRuns` | The length along the cable and every stretch of 20 mm or more that no frame shows. |
| `changesSince` | In `equipment-2` and `home-5`, what moved, went or is new, what is hidden or outside the view and the box the camera never looked into. |
| `indistinguishableAlternative` | In `home-4`, the second transform that explains the data as well as the first. |
| `mesh` | Section count, objects split across sections and sections that hold more than one object. |

## Like an iPhone, and unlike one

Each recording has images, depth, confidence, poses and a mesh. The mesh holds only surfaces that some frame saw, cut into 1.2 m sections along the recording's own axes, so sections do not match objects. Faces carry class labels. About one depth sample in 29 has low confidence and reads 6% too far. Depth beyond 3.5 m has medium confidence. Images are 320 × 240 and depth is 160 × 120.

Poses are exact, depth is otherwise exact, shapes are boxes, colours are flat and there are no ceilings. There is no drift, blur, noise or lighting change, so passing here shows that the logic works and says little about accuracy on a real phone. The scenes hold no sensor readings, clock ambiguity, signal measurements or product specifications.
