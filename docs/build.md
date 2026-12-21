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

`npm run build` also writes synthetic numbered clips into `dist/` with AVFoundation: `clip.mp4`, `clip.mov` and `clip-rotated.mov` contain 48 frames whose timestamps mix 1/30 s and 1/24 s steps with a 0.5 s gap, `clip-hevc.mov` is a short HEVC variant for unsupported-codec checks, and `clip.json` lists each file's frames with index, presentation time in seconds and 90000-tick units, and expected background colour. The viewer command prints the local path to a standalone HTML file. The CLI and viewer use the same generated office. The build bundles the viewer scripts, fonts and dependency licenses. `npm run package` also produces `dist/Kumo.html` and `dist/Kumo-Mac.zip`. The package uses an explicit list of files and checks the recording is synthetic.

The build also compiles `dist/kumo-frame`, a small AVFoundation helper for the CLI. `dist/kumo-frame --input FILE --time-value V --time-scale S --out NEW.png [--type mp4|mov]` decodes the frame presented at exactly movie time V/S. `--type` tells AVFoundation the container when the file name does not, and the CLI always passes the container it detected from the content. The helper applies the track's preferred transform and writes an upright PNG that must not already exist. It prints one JSON object and exits 0, or exits 2 with `{"error":{"code","message"}}` using `invalid_arguments`, `unreadable_input`, `no_video_track`, `exact_frame_unavailable`, `decode_failed` or `output_exists`. A time between frames is refused, never rounded.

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

This compiles the app without signing. To capture, open `Kumo.xcodeproj` in Xcode, select the Kumo target, choose your own team in **Signing and Capabilities** and replace the example bundle identifier with a unique one. Run on a LiDAR iPhone with iOS 18 or later. Local signing selections in the generated project are ignored by Git and reset when you regenerate it.

Keep shared settings in `project.yml`. Keep personal identifiers and provisioning files local. Verify camera permission, tracking, each overlay, stop, share and recovery on a real phone. An unsigned build only checks compilation.

## Reporting results

Include the commit, input kind, relevant command, result and known limitations. Use synthetic examples in public. For a physical measurement, share the method and aggregate errors without images, exact locations or private file paths. See the [field guide](field.md).
