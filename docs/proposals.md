# Proposed equipment and paths

“Try the router here, then show me another option.” A proposal holds equipment and paths that are not in the room. It is a plan kept beside the recording. No command changes the scan, and a proposal is never something Kumo saw.

```sh
./kumo proposal create dist/office.kumo router-layout --file layout.json
./kumo proposal show dist/office.kumo router-layout
./kumo proposal move dist/office.kumo router-layout desk router --to -1.0,0.78,-1.45 --yaw 20 --revision 1
./kumo proposal compare dist/office.kumo router-layout desk shelf
```

Give the scan's path or its [room name or ID](rooms.md), then the proposal's name or ID. Answers are JSON.

## A document

`layout.json` holds named alternatives. This one fits the generated office:

```json
{
  "alternatives": [
    {
      "name": "desk",
      "equipment": [
        {
          "id": "router",
          "name": "Router",
          "kind": "wifi router",
          "width": 0.22,
          "height": 0.05,
          "depth": 0.15,
          "dimensionsFrom": "assumed",
          "anchor": "bottom",
          "position": { "status": "observed", "source": { "kind": "pixel", "frame": 16, "x": 97, "y": 43 } },
          "yawDegrees": 0
        }
      ],
      "points": [{ "id": "computer-port", "label": "Network port on the computer", "at": [0.19, 0.86, -1.4] }],
      "paths": [
        {
          "id": "ethernet",
          "name": "Ethernet to the computer",
          "kind": "ethernet",
          "vertices": [
            { "equipment": "router", "anchor": "back" },
            { "at": [-0.5, 0.78, -1.52], "status": "observed", "source": { "kind": "mesh" } },
            { "point": "computer-port" }
          ]
        }
      ]
    }
  ]
}
```

Everything is in metres in the recording's own frame, Y up. A layout made with [`fit`](fit.md) also holds each item's `product`, how its place was worked out in `where`, what it `rests` on or against, and `takeOut`, the scanned things it takes away. Moving such an item by hand drops its `where`. An older Kumo lists a proposal with these fields as damaged.

| Field | Meaning |
| --- | --- |
| `id` | Yours to choose, unique within the alternative. It stays the same across revisions. |
| `kind` | Any words. Kumo never reads meaning into them. |
| `width`, `height`, `depth` | Along the item's own X, Y and Z. |
| `dimensionsFrom` | `measured`, `product`, `stated` or `assumed`. It records what you said. Kumo does not check it. |
| `anchor` | Which point of the box `position` means: `centre`, or `bottom` or `top`, `back` or `front` and `left` or `right` joined by dashes. `bottom` is the middle of the underside, `bottom-back` the middle of the lower back edge. |
| `yawDegrees` | Turn about the upward axis. At 0 the front faces +Z, at 90 it faces +X. |
| `rotation` | A unit quaternion `[x, y, z, w]` in place of `yawDegrees`, for anything tipped. |
| `vertices` | Two or more, in order. Each is a place, `{"point": ID}` or `{"equipment": ID, "anchor": NAME}`. Moving the equipment moves the path end. |

Kumo does not judge fit. An item may overlap a surface or stand where nothing was scanned.

## Observed and assumed

Every place says which it is. `[x, y, z]` on its own is assumed. An observed place names a source, and Kumo checks the claim on every change:

| Source | What supports it |
| --- | --- |
| `{"kind": "pixel", "frame", "x", "y"}` | The depth at that upright picture pixel, read as [`size`](ask.md) reads it. Leave `at` out to take the point it gives. |
| `{"kind": "size", "reference", "pair", "end"}` | End `a` or `b` of a saved size answer. `pair` starts at 1. |
| `{"kind": "mesh"}` | The surface the phone reconstructed. Give `at`. This is a reconstruction, so it says less than a depth sample. |

A claim more than 0.03 m from its source, or whose gap cannot be worked out, is refused with `unsupported_observation`, which says how far off it is. The stored place carries `checked`: the supported point and the gap, with the image sample, time and depth confidence (0 is lowest) or the surface class. `edge: true` means two surfaces met near the pixel and the nearer one was used. A flat triangle, with no area, supports nothing.

An edge pixel or one with depth confidence 0 is weak evidence. The place stays `observed`, and `geometry` says why beside it: `weakEvidence` on each box, point, vertex and path lists `edge` and `low_confidence`, and is empty otherwise. Show it wherever the status is shown, or pick a clearer pixel.

A path end on an equipment anchor is observed only when it is the anchor that was observed. The other points of the box rest on the stated size, so they are assumed. A box's or path's `status` describes its places. The item itself is always `proposed`.

## Commands

```
./kumo proposal list [SCAN] [--deleted]
./kumo proposal create SCAN NAME --file JSON_OR_FILE
./kumo proposal create SCAN NAME --alternative NEW [--from ALT] [--file JSON_OR_FILE]
./kumo proposal show SCAN NAME [ALT [--revision N]]
./kumo proposal move SCAN NAME ALT ID [--to x,y,z | --seen frame,x,y] [--yaw DEGREES] [--vertex N] --revision N
./kumo proposal revise SCAN NAME ALT --revision N --file JSON_OR_FILE
./kumo proposal compare SCAN NAME ALT[@REVISION] ALT[@REVISION]
./kumo proposal hide|unhide SCAN NAME ALT
./kumo proposal delete|restore SCAN NAME [ALT]
```

`create` on an existing name adds the alternatives it does not have yet. `--from` starts one as a copy.

`move` moves one piece of equipment or one point. With `--vertex`, it replaces one vertex of a path, counting from 0. `revise` takes whole lists, which replace the ones given and keep the rest, or small edits:

```json
{
  "edits": [
    { "move": "router", "to": [-1.0, 0.78, -1.45], "yawDegrees": 20 },
    { "path": "ethernet", "vertex": 1, "to": [-0.5, 0.79, -1.52] },
    { "put": "point", "item": { "id": "sill", "label": "Window sill", "at": [-2.2, 0.78, 0.2] } },
    { "path": "ethernet", "vertex": 2, "to": [0.19, 0.9, -1.4] },
    { "remove": "computer-port" }
  ]
}
```

A revision is never overwritten. Give `--revision` with the number you read. If someone else got there first, the change is refused with `stale_revision`, the current number and what changed. Sending a change that is already in place answers `changed: false`, and no revision is saved. A turn of 0.01 degrees or less is not a change.

`compare` lists what was `added`, `removed`, `moved` (metres between box centres or points, and each path's length), `resized`, `turned` and otherwise `changed`. A hidden alternative is only named by `show` unless you ask for it. `delete` keeps the files, and `restore` brings them back. Every command that changes something takes `--dry-run`.

`show` also returns `geometry`: each box with its centre, rotation, pose and eight corners, each point, and each path as a line with its length. Corner `i` is on the right, top and front side when bits 1, 2 and 4 of `i` are set. Later checks call `geometryOf` in `core/proposal.ts` for the same numbers.

## From an AI app

[Connected apps](connect.md) get `read_proposals`, `create_proposal`, `revise_proposal` and `compare_proposals`. They take room names only and write only to the proposals folder. Delete and restore are commands.

## Where they are kept

In `proposals` inside `~/Library/Application Support/Kumo`, or inside `KUMO_HOME` when that is set. Each alternative is its own file, replaced whole, so changing one leaves the others byte for byte.

A proposal whose files cannot be read, were edited into something else or come from a newer Kumo is listed under `damaged` with the reason, and its name where that can be read. Opening it by ID, or by name where Kumo knows its name and recording, is refused with `proposals_invalid`. Its files are left alone and other proposals keep working. A new proposal is refused only when the damaged record is known to belong to the same recording and to have the same name. When its name or recording cannot be read, the proposal is made and the answer carries a `warning` and the `damaged` records. If a repair later leaves two proposals on one recording with the same name, that name is refused with `ambiguous_proposal`, which lists their IDs, and either ID works. A second command that cannot get its turn to save answers `proposals_busy`.

A proposal belongs to one recording and to the exact bytes of the file it was made on. Another recording is refused with `wrong_recording`, and another copy with different bytes with `changed_copy`. A clip has no scale and is refused with `missing_scale`. Continuous recordings are not supported yet.
