# Pick one object

“Move the desk and leave everything else.” Kumo cuts one object out of the scan, exports it at real size and reads back where you moved it. The scan is never changed.

```sh
./kumo object list dist/equipment-1.kumo
./kumo object show dist/equipment-1.kumo table-1
./kumo object export dist/equipment-1.kumo room.glb table-1 --whole-room
./kumo object layout dist/equipment-1.kumo table-1 moved.glb layout desk-to-the-front
```

Give a scan's path or its [room name or ID](rooms.md). Answers are JSON. Objects need the surface mesh that a LiDAR iPhone keeps.

## Pick

| Pick | Form |
| --- | --- |
| ID from [the plan](plan.md) | `table-2` |
| Box in metres, lower corner first | `--box 0.5,0,-1.8,1.7,0.76,-1.1` |
| Upright picture pixel, as in [`size`](ask.md) | `--pixel 13,190,146` |
| A reference from an earlier answer | `--ref JSON_OR_FILE` |

IDs are the plan's own, so they stay the same each time the same scan is read by the same version of Kumo. A box picks the one object with most of its surface inside. A pixel picks the object within 4 cm of the point that was seen there.

## What comes back

- `bounds` and `size` are measured on the selected triangles. `sizes` are the plan's measurements with their likely ranges, which it gives only for things that stand on the floor. `box` is the tightest box turned to match the object.
- `selection` counts the triangles and how much of them a camera saw (`observed`) or did not (`inferred`). Surfaces inside its box that the phone labelled like the rest of it belong to it whether a camera saw them or not, so it moves as a whole.
- `sources` lists the mesh sections, the phone's label and the frames that saw the object. A section that holds two objects is split between them, and `otherObjects` names them.
- `doubt` says what was assigned with doubt and why.
- `leftOut` counts everything that stays with the rest of the room although it touches the object or lies inside its box, such as the floor under it, a keyboard or a cable. `of` splits the count by the phone's label or by the object that owns it, and `mayBelong` counts what is neither building nor another object. A table or seat keeps only what the phone did not label otherwise above or beside it.
- A surface flat against a wall the plan found, within 2 cm of its plane, facing as the wall does and within its length, stays with the room unless the phone labelled it table, seat, window or door. Where an object's back is that close to the wall the two cannot be told apart, so it is counted in `leftOut`.
- `on` is what it stands on. `carries` lists things on it. They are separate objects and do not move with it.
- `reference` reproduces the selection triangle for triangle. It works only on the same recording with the same mesh.

Bounds cover only what the mesh holds. A side no camera saw may reach further. Things that touch or stack, such as a printer on a stool, can be one object.

## Export

```
./kumo object export ROOM NEW.glb|NEW.obj PICK [--at room|base] [--close] [--whole-room]
```

Metres, `+Y` up, with the recording's own `X` and `Z`. Nothing is turned or scaled. North is unknown. The file and the JSON both carry the recording ID, units, axes, origin and `toRoom`, the column-major matrix from the file's coordinates to the room.

- `--at room`, the default, leaves the object where it was. In a GLB its node sits at the middle of its own base, so an outside tool turns it about itself.
- `--at base` centres it on its own base at 0,0,0. `toRoom` puts it back.
- The node `table-1` holds surfaces a camera saw. `table-1 inferred` holds the rest of the phone's mesh of it, which no camera confirmed.
- A side no camera saw stays open. `--close` adds one flat face to each side of the object's box where no surface faces that way, in a separate node `table-1 closed sides` marked `inferred`. It does not fill smaller holes, so the shape need not be watertight. `sides` says which were `observed`, `open` or `closed`.
- `--whole-room` puts the object in its own node and everything else in `rest of room`, so a tool can move one thing.

In OBJ the names use underscores, the metadata is in the opening comment lines and there are no transforms. Import with forward `-Z` and up `+Y`.

## Move it and read it back

Open the GLB in Blender or another tool. Move or turn the node with the object's ID and save the layout as a GLB under a new name. Keep the node's name, do not apply its transform to the mesh and move only that node. **Keep the custom properties**, which in Blender means turning them on in the export. They carry the recording ID and `toRoom`, so a layout from either `--at room` or `--at base` reads back to the right place.

```
./kumo object layout ROOM ID MOVED.glb PROPOSAL ALTERNATIVE [--dry-run]
```

The move becomes a named alternative in a [proposal](proposals.md): one piece of equipment at the new place, which is `assumed`, with its seen size and

```json
"moves": { "object": "table-1", "at": [-0.5, 0, -1.4], "yawDegrees": 0 }
```

`moves` is an optional field of equipment. It says which observed object this is and where it stood, so the old place is free in that alternative. Kumo checks it against the scan and keeps the object's own place, turn and size in `moves.checked`. `geometry` gives the corners of the freed box from those, so the size you give the equipment never changes what is freed. A claim about an object the scan does not hold, a place more than 0.03 m or a turn more than 1 degree from what was scanned is refused. A turn of 180 degrees is the same box, and `yawDegrees` may be left out. The drawn plan and views still show the object where it was scanned. An older Kumo lists a proposal that uses `moves` as damaged.

## Refusals

| Code | Meaning |
| --- | --- |
| `unknown_object` | No object has that ID. The answer lists them. |
| `ambiguous_box`, `ambiguous_pixel` | The pick covers more than one object. The answer lists them. |
| `no_object_there` | The box or pixel holds no object. |
| `missing_mesh` | The scan has no surface mesh. |
| `wrong_recording`, `changed_recording` | A reference or layout from another recording or another mesh. |
| `object_not_in_layout`, `object_not_moved` | The layout lacks the node, or it did not move. |
| `room_moved` | Something in `rest of room` is not where the scan has it. Move only the object. |
| `layout_without_origin` | The custom properties were dropped, so the file does not say where its coordinates sit. |
| `layout_geometry_changed`, `layout_scaled` | The shape was edited, or its transform applied or scaled. |
| `unsupported_layout` | The layout is not a binary glTF. |

## Viewer and AI apps

In the [viewer](view.md), click or tap an object. It is tinted and named with its sizes, and **Copy reference** gives the same reference as the command. Agents use `await kumo.objects()` and `await kumo.selectObject(pick)`, where `pick` is an ID, `{box}`, `{pixel: [frame, x, y]}`, `{point: [x, y, z]}`, a reference or `null`. The selection is in `kumo.object`. A page from `./kumo open` holds no mesh, so open the scan itself.

[Connected apps](connect.md) get `read_objects`, which lists the objects or describes one in a short answer whose sizes are worded ready to say, as in `draw_plan`. It takes room names and writes nothing. Exports are commands.
