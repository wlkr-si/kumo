# Kumo

[![Part of WLKR.SI](https://wlkr.si/badge.svg)](https://wlkr.si)

Kumo is the tape measure of the future. It brings the physical world into digital form, and connects the human world with AI. Scan a room once with a phone. After that, a person or an AI can look around it, measure it and check every answer against the original picture.

**Today** you can scan a room or a stationary object with a LiDAR iPhone, open the recording offline, measure between points and export geometry. An agent can [answer](docs/ask.md) how big something is, whether something fits and where it was last seen, with the picture behind each answer. The CLI returns JSON for tools and agents. Camera images and depth stay on your devices unless you share them.

**Next goal** — [Let any AI into the room](https://github.com/wlkr-si/kumo/milestone/7). See your scanned room in 3D, open it by name and let any AI app look around, measure and answer questions about it.

[Roadmap](https://github.com/wlkr-si/kumo/issues/1) · [Next work](https://github.com/wlkr-si/kumo/milestone/7) · [Agent guide](AGENTS.md) · [How Kumo works](docs/roadmap.md)

## Try it on a Mac

Use Node.js 22 or later, npm and the macOS Swift compiler. The build generates a synthetic office, so you can try the whole example without an iPhone or an account.

```sh
git clone https://github.com/wlkr-si/kumo.git
cd kumo
npm ci
npm run build
./kumo inspect dist/office.kumo
./kumo measure dist/office.kumo --a 4,22,59 --b 4,93,56 --known 2
out=$(mktemp -d)
./kumo mesh dist/office.kumo "$out/desk.glb" --class table
```

The synthetic office has **18 frames and 67 mesh sections**. The table mesh spans 2.00 × 0.78 × 0.82 m along X, Y and Z. The selected pixels near opposite edges of the desktop are about 1.995 m apart. The difference comes from where the points land on the simulated surface. Check real dimensions against a tape before relying on a tight fit.

Open `dist/index.html` in a browser to explore the same room offline. Drag to orbit, Shift-drag to pan and scroll to zoom. Press **F** to fit, **T** for plan view or **M** to measure. Drop a different recording or an H.264 clip such as `dist/clip.mp4` onto the page to inspect it, then type a time to see the frame shown at that moment.

## Record your own space

1. [Build the iPhone app](docs/build.md#iphone) with Xcode and your own signing team. Capture requires a LiDAR iPhone with iOS 18 or later.
2. Allow camera access. Wait for **Tracking**, tap the record button and walk a slow arc around a desk for 15–30 seconds. Keep some of the previous view in sight. Tap stop.
3. Use **Share recording** to AirDrop the file to your Mac. Keep a private backup. Recordings contain full camera images, including objects outside a later crop.

KUMO/1 stores up to five synchronized images per second, processed ARKit depth and confidence, camera calibration, pose and a final mesh when available. The views **Camera**, **Mesh**, **Depth** and **Signal** all save the same observations. Shiny, thin, hidden or moving surfaces can be missing. Kumo also reads ordinary H.264 MP4 and MOV clips for images and timing. They cannot be measured without a scan or a known length. Automatic object search and alignment across recordings are planned.

## Work with a recording

```sh
scan=dist/office.kumo
out=$(mktemp -d)
./kumo --help
./kumo describe "$scan" --frame 4
./kumo frame dist/clip.mp4 "$out/frame.png" --time 0.9
./kumo quality "$scan" > "$out/quality.json"
./kumo extract "$scan" "$out/frames" --frame 9
./kumo points "$scan" "$out/cloud.ply" --voxel 0.01 --confidence 2
```

`describe` lists streams, recovered samples and [available operations](docs/recording.md#reading-a-recording). Omit `--frame` for the whole recording. `frame` saves the image shown at a time from a scan or [an ordinary clip](docs/video.md) and reports the selected sample and any gap. In the offline viewer, `window.kumo` exposes the same description, selection and reasons, with `kumo.select(seconds)` and `kumo.measure()` for agents. See [same frame from both clients](docs/video.md#same-frame-from-both-clients).

Each output path must be new. The optional [Baku](https://anoma.ly/baku/) command `./kumo blend "$scan" "$out/studio"` builds an editable Blender scene grouped by surface class. Multiple objects of the same class may share a group.

[Field guide](docs/field.md) · [Ask a question](docs/ask.md) · [Recording format](docs/recording.md) · [Continuous capture](docs/continuous.md) · [Build from source](docs/build.md) · [Report an issue](https://github.com/wlkr-si/kumo/issues/new) · [MIT license](LICENSE)

Please use the synthetic office or a small generated example in public reports. Keep personal footage, scans, extracted frames and location details private.
