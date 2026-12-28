# Kumo

[kumo.wlkr.si](https://kumo.wlkr.si)

Kumo gives AI agents the ability to see, understand and plan changes to the physical world. Record a place with a device you already own. An agent can explore the recording, measure what it sees and show you the evidence in the conversation where you asked.

**Today** you can:

- **See your room.** Scan it with a LiDAR iPhone and AirDrop the scan to your Mac. `./kumo open "my office"` shows it [in 3D](docs/view.md), in full colour, with the ceiling out of the way.
- **Look closer.** Pick a point in a picture. `./kumo angles` finds other views, and `./kumo detail` builds a [textured 3D model with the original photos](docs/detail.md).
- **Ask an AI about it.** [Connect Claude, ChatGPT, Codex, Gemini or Cursor](docs/connect.md) in one step, then ask it to [draw your office to scale with two views](docs/ask.md#ask-for-a-drawing), whether something fits or where you last saw your keys.
- **Draw it from above.** `./kumo plan "my office" office.png` makes [a plan to scale](docs/plan.md) with sizes, and marks what the scan did not see.
- **Compare places for routers.** `./kumo network` shows the [estimated coverage and cable of each layout](docs/network.md), and says when what your walls are made of decides which is better.
- **Explore a whole home in 3D.** `./kumo model` turns connected recordings into [one textured GLB and an offline viewer](docs/model.md). Pick a point to check the original depth and photos.
- **See how rooms connect.** `./kumo home` fits overlapping scans into [one plan of your home](docs/home.md), with a route between rooms and where you need a better view.
- **Get a picture back.** `./kumo view "my office" room.png` [draws the room](docs/view.md#get-a-picture-without-a-window) from above, from inside or from any place you choose, without opening a window.
- **Check the answer.** Each length comes with a likely range and the marked picture, and opens in the room where it was measured.
- **Find out what is connected.** `./kumo inventory` [lists every separate thing](docs/inventory.md), follows a cable from one to the next and says where it lost sight of it.
- **Move one thing.** `./kumo object` [picks a single desk or chair](docs/objects.md), exports it at real size and reads back where you moved it.
- **Try a change.** `./kumo proposal` keeps [options for new equipment and cable routes](docs/proposals.md) in the room's own metres, to compare and revise. The scan stays as it was.
- **Plan a cable run.** `./kumo route` [measures a proposed path](docs/routes.md), works out what to buy and shows what is in the way or was never seen.
- **Try a product before you buy it.** `./kumo fit` takes a desk, shelf or light from its specification, [says whether it fits](docs/fit.md) and shows the room before and after.
- **Walk through it before and after.** `./kumo walk` shows [every stop from one camera](docs/walk.md), drawn from the scan and simplified, as it is and with a proposed layout.
- **See the change in place.** `./kumo overlay` marks one option on [the plan, a 3D view and an original photograph](docs/overlays.md), and shows which parts are behind something.
- **See what changed.** Scan again later. `./kumo changes` says [what moved, what is gone and what nobody looked at again](docs/changes.md), and which saved plans still hold.

Scans stay on your devices. Pictures leave only when you share them or connect an AI app, which receives the ones it asks for.

**What we're building next** — Ask an agent to [plan a router installation](https://github.com/wlkr-si/kumo/milestone/9). You should see where the router goes, how the cable reaches your computer and how much to buy. The first whole-home goal is comparing two-router layouts across rooms.

[Tracking issue](https://github.com/wlkr-si/kumo/issues/1) · [Roadmap](docs/roadmap.md) · [Agent guide](AGENTS.md)

## Try it on a Mac

Use Node.js 22 or later, npm and the macOS Swift compiler. The build generates a synthetic office, so you can try the whole example without an iPhone or an account.

```sh
git clone https://github.com/wlkr-si/kumo.git
cd kumo
npm ci
npm run build
out=$(mktemp -d)
./kumo size dist/office.kumo --a 11,35,42 --b 11,85,56 --a 4,22,59 --b 4,93,57 --along level --fit 1.8 > "$out/desk.json"
./kumo open dist/office.kumo --answer "$out/desk.json"
```

The office opens in your browser with the desk measured in it: about 1.96 m, likely 1.83 to 2.09 m. The simulated desk is 2 m wide. Check real dimensions against a tape before relying on a tight fit.

Drag to turn, scroll to zoom and use the slider to lower the height that is shown. Drop another scan, or an H.264 clip such as `dist/clip.mp4`, onto the page to open it. Your own scans in Downloads are [rooms you can open by name](docs/rooms.md).

## Record your own space

1. [Build the iPhone app](docs/build.md#iphone) with Xcode and your own signing team. Capture requires a LiDAR iPhone with iOS 18 or later.
2. Allow camera access. Wait for **Tracking**, tap the record button and walk a slow arc around a desk for 15–30 seconds. Keep some of the previous view in sight. Tap stop.
3. Use **Share recording** to AirDrop the file to your Mac. Keep a private backup. Recordings contain full camera images, including objects outside a later crop.

KUMO/1 stores up to five synchronized images per second, processed ARKit depth and confidence, camera calibration, pose and a final mesh when available. The views **Camera**, **Mesh**, **Depth** and **Signal** all save the same observations. Shiny, thin, hidden or moving surfaces can be missing. Kumo also reads ordinary H.264 MP4 and MOV clips for images and timing. They cannot be measured without a scan or a known length. Two scans that overlap [fit together without picks or labels](docs/align.md). Automatic object search is planned.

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

[Rooms](docs/rooms.md) · [Places](docs/places.md) · [3D view](docs/view.md) · [Connect an AI app](docs/connect.md) · [Ask a question](docs/ask.md) · [Field guide](docs/field.md) · [Recording format](docs/recording.md) · [Continuous capture](docs/continuous.md) · [Build from source](docs/build.md) · [Report an issue](https://github.com/wlkr-si/kumo/issues/new) · [MIT license](LICENSE)

Please use the synthetic office or a small generated example in public reports. Keep personal footage, scans, extracted frames and location details private.
