# Build Kumo

## Mac tools

Use Node.js 22 or newer, npm and the macOS Swift compiler from Xcode or its command line tools. Run the commands from the repository root.

```sh
npm ci
npm run check
npm run build
./kumo inspect dist/office.kumo
./kumo viewer
```

`npm run build` also writes synthetic numbered clips into `dist/` with AVFoundation. `clip.mp4`, `clip-fragmented.mp4`, `clip.mov` and `clip-rotated.mov` contain 48 frames whose timestamps mix 1/30 s and 1/24 s steps with a 0.5 s hold. The fragmented fixture uses AVAssetWriter segment output at a preferred interval of 0.5 s. The build removes the final byte of the last sample in `clip-fragmented-cut.mp4`, leaving 47 complete frames. For `clip-interrupted.mp4`, a separate fixture process writes numbered frames at 30 fps to an AVAssetWriter file URL with a 0.5 s fragment interval. It interrupts itself after four complete movie fragments and the start of the next media box. Together with the initial 15 frames, this leaves 75 indexed frames. `clip-hevc.mov` is a short HEVC variant for unsupported-codec checks. `clip.json` lists each file's frames with index, presentation time in seconds and 90000-tick units, and expected background colour.

The build also writes [generated scenes with known answers](scenes.md) for work that needs several rooms, similar objects or a later visit.

The viewer command prints the local path to a standalone HTML file. The CLI and viewer use the same generated office. The build bundles the viewer scripts, fonts and dependency licenses. `npm run package` also produces `dist/Kumo.html` and `dist/Kumo-Mac.zip`. The package uses an explicit list of files and checks the recording is synthetic.

The build also compiles `dist/kumo-frame`, a small macOS VideoToolbox and AVFoundation helper for the CLI. For containers, `dist/kumo-frame --input FILE --time-value V --time-scale S --out NEW.png [--type mp4|mov]` decodes the frame presented at exactly movie time V/S. `--type` tells AVFoundation the container when the file name does not, and the CLI always passes the container it detected from the content. The helper applies the track's preferred transform and writes an upright PNG that must not already exist. For elementary streams, `dist/kumo-frame --annexb FILE --frame N --out NEW.png [--rotation 0|90|180|270]` decodes zero-based access unit N in decode order from an Annex B H.264 stream starting at an IDR with SPS and PPS parameter sets using `VTDecompressionSession`, optionally rotating clockwise by the given quarter turn (`transformApplied` is `false` when `--rotation` is omitted). Both modes refuse to overwrite an existing file, write mode `0600` independent of `umask`, and print one JSON object exiting 0, or exit 2 with `{"error":{"code","message"}}` using `invalid_arguments`, `unreadable_input`, `no_video_track`, `invalid_stream`, `missing_reference`, `exact_frame_unavailable`, `decode_failed` or `output_exists`. A time between frames or an index past the end is refused, never rounded. In Annex B mode the result includes `frames`, the access unit count, only when the stream was parsed to its end, and a frame lost across a keyframe that resumes at the expected numbering cannot be detected from the stream alone, so callers check the recording's timestamps and drop events as well.

For a change to the reader, compare the output on the synthetic office and a deliberately incomplete copy. Preserve every complete observation and report the missing tail. Check the affected command on both a valid and an invalid input. For a viewer change, compare the same action in the viewer and the CLI.

## iPhone

Use Xcode with the iOS SDK, the Metal Toolchain and [XcodeGen](https://github.com/yonaskolb/XcodeGen). If the shader compiler is missing, install the Metal Toolchain in Xcode's Components settings or run `xcodebuild -downloadComponent MetalToolchain`.

```sh
xcodegen generate
xcrun swift-format lint --strict --recursive shared ios/Kumo tools/Fixture.swift
xcodebuild -project Kumo.xcodeproj -scheme Kumo -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath .build/ios \
  CODE_SIGNING_ALLOWED=NO build
```

This compiles the app without signing and needs nothing local. The generated project carries the example bundle identifier `org.example.Kumo` from `ios/Kumo.xcconfig`.

### Signing that survives regeneration

`ios/Kumo.xcconfig` is wired into both configurations through `configFiles` in `project.yml` and includes an optional, Git-ignored `ios/Local.xcconfig`. Create that file once with your own values:

```
DEVELOPMENT_TEAM = YOUR_TEAM_ID
PRODUCT_BUNDLE_IDENTIFIER = com.example.yourname.kumo
```

Nothing in the generated project holds a team or bundle identifier, so `xcodegen generate` never loses them. Use a bundle identifier your team owns; reinstalling the same identifier upgrades the app in place and keeps its Documents. Keep personal identifiers and provisioning files local.

### Device commands

`tools/device.mjs` drives a connected LiDAR iPhone without clicks. Use `npm run --silent device -- COMMAND` so npm prints nothing before the JSON. Each command writes one JSON document to stdout and diagnostics to stderr. The bundle identifier, team, device names and device identifiers are replaced by placeholders such as `<bundle-id>` and `<device-id>` in every output, including dry-run commands, unless `--show-ids` is given. Options that take a value refuse a missing value or one that starts with `--`. `--help` lists every option and exit code (2 usage, 3 no device, 4 device unavailable, 5 signing, 6 build failed, 7 not found, 8 refused, 9 device command failed, 10 missing tooling).

| Command | What it does |
| --- | --- |
| `status` | LiDAR iPhones, pairing, lock state, Developer Mode, installed Kumo version and whether local signing is set. |
| `build` | Backs up a changed `Kumo.xcodeproj` to `.build/xcodeproj-backup/TIMESTAMP/`, runs `xcodegen generate`, then a signed Debug device build into `.build/ios`. It never passes `-allowProvisioningUpdates`; a signing failure prints Xcode's error and the one action to take. |
| `install` | Installs the built app with `devicectl` and shows the installed version. It does not launch the app. |
| `files` | Lists items in the app's Documents: name, kind (`file`, `package` or `directory`), bytes, modified. |
| `pull NAME\|--latest [--to DIR]` | Copies a `.kumo` file, `.mcap` file or `.kumoc` package directory (nothing else, by name or with `--latest`) to a new location, verifies the byte count and creates the final name with an exclusive `mkdir` (so any existing entry, even a dangling symlink, is refused). A package pull holds a sibling `NAME.kumoc.kumo-partial` marker, created before the directory, until every entry is in place; a failed pull leaves the marker and a retry onto that name is refused with a message saying so. It refuses destinations inside any checkout of this repository, however the path is spelled or linked. The default parent is `$KUMO_DEVICE_DIR` (or `~/.kumo/device`) plus a timestamp. |
| `summary PATH` | Redacted JSON for a recording: format, status, end reason, per-stream counts, ranges and observed rates, drops, gaps and bytes. Every status, count, range, rate and gap comes from `./kumo describe` (and `inspect` for KUMO/1), so run `npm run build` first. Until the CLI reads `.kumoc` packages and MCAP, those report `complete: null` with `reason: "cli_unsupported"` and a `raw` block of observed `mcap` and `ffprobe` counts and time ranges that makes no completeness claim. Recording text is never copied. |
| `record --format package\|mcap\|keyframes --seconds N --shane-present` | Launches the experimental recorder with `-kumo-record FORMAT -kumo-seconds N`. |
| `stop` | Posts the `kumo.capture.stop` Darwin notification. |
| `interrupt --shane-present` | Kills the app process mid-recording to prove a partial recording survives. |
| `state` | Pulls and prints `Library/Application Support/Kumo/status.json` from the app container. |

`record` and `interrupt` refuse without `--shane-present` and start a camera capture or end one; use them only while a person is with the phone. Every command that changes something accepts `--dry-run` and prints the exact `devicectl` command.

Verify camera permission, tracking, each overlay, stop, share and recovery on a real phone. An unsigned build only checks compilation.

## Reporting results

Include the commit, input kind, relevant command, result and known limitations. Use synthetic examples in public. For a physical measurement, share the method and aggregate errors without images, exact locations or private file paths. See the [field guide](field.md).
