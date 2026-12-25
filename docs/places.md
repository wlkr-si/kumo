# Places

A place groups recordings of the same room or home, even when each device has its own origin and clock. It is a small local note beside your room names. Recordings are never copied, moved or changed.

```sh
./kumo places create Home
./kumo places link Home office
./kumo places link Home ~/Downloads/doorbell.mp4 --source "Door camera"
./kumo places map-space Home office --yaw 0 --by stated --evidence "This scan sets the place frame"
./kumo places map-clock Home ~/Downloads/doorbell.mp4 --start 2027-01-05T09:30:00-05:00 --within 2 \
  --by stated --evidence "Read off the kitchen clock"
./kumo places show Home
```

`link` takes a KUMO/1 scan, a continuous `.kumoc` folder or `.mcap` file, or an MP4 or MOV clip, as a path or a room name. Later commands also take the recording ID, or enough of its start to be unique, such as `kumo1-ca327f91`.

## What is kept

A recording's ID comes from its contents, so links survive moving, renaming and reindexing. Kumo remembers the last path only to help you find the file. Linking it again from its new place updates that path and keeps every mapping.

A KUMO/1 ID covers only the header, so Kumo also keeps a mark of the first frame. Continuous recordings and clips get one too. A file whose ID matches and whose mark differs is a different recording: every command refuses it with `recording_conflict` and writes nothing, and the viewer says so instead of showing the mappings. `file.present` is true only when the file at the remembered path is that same recording. Otherwise `file.reason` says `missing`, `different_recording` or `unreadable`.

A fuller copy of a recording is accepted wherever the file is given. A command that saves, such as `link` or `map-clock`, takes its longer span and frame count, keeps every mapping and reports them under `refreshed`. A reading command uses them and reports them under `fuller` with `saved: false`.

Each link records what the file itself says: how it counts time, its coordinate convention, whether it has camera poses, and its `created` text. Anything the file does not say stays `null` or unknown. A `created` date is not treated as a clock mapping, and Kumo does not read a clip's container dates.

A source is a device or camera. `--source NAME` states which one. Without it, Kumo uses the device name in the recording, which identical devices share. A clip names no device, so each gets its own unknown source.

## Two kinds of mapping

They are separate. Correcting one never touches the other.

| Kind | What it says | Value | Uncertainty |
| --- | --- | --- | --- |
| `map-clock` | When second 0 of the recording happened | `--start` with a time zone | `--within` seconds |
| `map-space` | Where the recording's frame sits in the place frame | `--yaw` degrees and `--translate X,Y,Z` metres, or `--matrix` with 16 column-major numbers | `--within-metres` at the pivot, `--within-degrees` about it |

Both need `--by measured`, `inferred` or `stated`, and `--evidence` saying what they rest on. Leave an uncertainty out when you do not know it: it is stored as unknown, not zero.

The place frame is metres with Y up. It has no origin of its own: give one recording `--yaw 0` and align the others to it. A positive yaw turns counterclockwise seen from above. A space mapping is rigid, so scale, shear and mirroring are refused. A matrix whose rotation is within 0.0002 of orthonormal, such as one written to four decimals, is made exactly rigid before it is saved, so no scale is ever stored. A recording without camera poses has no frame, so it cannot have a space mapping.

## How far off a point can be

A small rotation error moves a distant point a long way, so one metre figure cannot describe a mapping. A space mapping keeps a pivot: the point about which its rotation is uncertain, in the place frame. It is the recording's own origin in the place unless you give `--pivot X,Y,Z`, for example the centre of the landmarks a fit used. A correction uses the new origin again unless you give the pivot again.

At a point, the bound is the metres at the pivot plus twice its distance from the pivot times the sine of half the degrees. With 0.05 m and 2 degrees, a point 10 m from the pivot is within 0.40 m. If the metres or the degrees are unknown, the bound is unknown.

- `show` gives this bound for `--point` and for the camera pose as `uncertaintyMetres`. Its `space` entry has no point, so it lists `metresAtPivot`, `degrees` and `pivot` separately.
- `combine` lists one term for each recording, with its pivot in the second recording's frame. Add `--point X,Y,Z`, in the first recording's frame, for the bound there. It adds both mappings' bounds at that point.

## Correct a mapping

Run the same command again. It adds a version that names the one it replaces, and earlier versions stay. An identical repeat returns `changed: false`. `--unknown` in place of a value records that the earlier value can no longer be trusted.

`--from` and `--to` limit a mapping to part of the recording, in its own seconds, ending before `--to`. A correction keeps the limits it replaces unless you give new ones, and `--whole` removes them. A camera that was bumped at 40 seconds gets `--to 40` on its old mapping, then a second mapping with `--from 40`. Current mappings of one kind cannot overlap. Name one with `--mapping ID` when Kumo cannot tell which you mean.

A space mapping can stand on another recording's mapping, because it was worked out [by fitting the two together](align.md). `against` holds the exact version, such as `space-1a2b3c4d@1`. `align --save` fills it in, and `--against VERSION` gives it by hand. When that other mapping is moved, this one becomes stale: `show`, `list` and `combine` add `stale` with the version that corrected it, the command that made the correction lists `nowStale`, and [a home plan](home.md) no longer uses it. Align it again to refresh it. A mapping may not stand on one that rests on itself (`circular_alignment`). Mappings without `against` stand on their own, and files from an earlier Kumo read as before.

`--dry-run` on `create`, `link`, `unlink`, `map-clock` and `map-space` shows the result and writes nothing. `unlink` keeps the mappings, and linking again restores them.

## Read it back

```sh
./kumo places
./kumo places show Home office --time 1.2 --point 0,0.78,-1.2
./kumo places show Home office --time 1.2 --space space-1a2b3c4d@1
./kumo places history Home office
./kumo places combine Home office kumoc-0bb8a381
```

`show PLACE RECORDING --time S` selects the frame as usual and maps its time and camera pose into the place. `--point` maps a point from the recording's frame. `--space` and `--clock` use an older version. What no mapping covers comes back as `known: false` with a reason. Choosing a frame never needs a mapping.

`combine` returns the transform from the first recording's frame into the second's. It refuses with `unknown_alignment` unless both are aligned, and never assumes two recordings share a frame. Give `--time` and `--other-time` when a mapping covers only part of a recording.

The reading commands write nothing. An AI app connected through `./kumo mcp` has `list_places`.

## In the viewer

The line under the recording's name shows the place, whether it is aligned and what time it was. Details has the full time, its uncertainty and the mapping versions. `./kumo open ROOM` carries this into the page by itself. That page holds only this recording's own mappings, without their evidence. For a clip, or any other Kumo page, save the place and drop the file on the page:

```sh
./kumo places show Home > home.json
```

The saved file is a snapshot and includes the paths of your recordings, so treat it as private. In the page, `kumo.places` reads the state shown, and `await kumo.openPlace(record)` or `await kumo.open(blob, 'home.json')` loads a record.

## Refusals

| Code | What to do |
| --- | --- |
| `place_not_found`, `recording_not_linked` | Check `./kumo places`, then create the place or link the recording |
| `no_recording_frame` | The recording has no camera pose. Leave its space unknown |
| `unknown_alignment` | Add a space mapping to each recording you want to combine |
| `stale_alignment` | The recording to align to is stale. Align that one again first |
| `not_rigid`, `invalid_time`, `out_of_range` | Fix the value. A time needs its zone |
| `overlapping_validity`, `ambiguous_mapping`, `mapping_not_found`, `version_not_found` | See `./kumo places history` and name the mapping |
| `recording_conflict` | The file is not the recording linked under that ID. Give the right file, or link this one to another place |
| `missing_samples` | The recording holds nothing yet. Link it once it does |
| `places_newer` | A newer Kumo wrote the file. Update Kumo. The file is left alone |
| `places_invalid` | The places file is damaged. Kumo leaves it alone |

Places are kept in `~/Library/Application Support/Kumo/places.json`, or in `KUMO_HOME` when that is set.
