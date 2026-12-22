# What Kumo is for

Kumo is the tape measure of the future. It brings the physical world into digital form, and connects the human world with AI. Scan a place once, then a person or an AI can look around it, measure it and build from it, with the original picture behind every answer.

A useful recording can answer a question that nobody thought to ask at capture time. Keep the original observations available so another person, tool or future model can check an answer and improve it.

**Next change** — [Link recordings to a place](https://github.com/wlkr-si/kumo/issues/12). You can already [see a room in 3D](view.md), and [any AI app](connect.md) can look around it, measure it and say where something was last seen. Follow the [pinned issue](https://github.com/wlkr-si/kumo/issues/1) for the live plan.

## The demonstration we are building toward

Scan an office with an iPhone. Later, put the phone on a shelf, record an ordinary video and move a keyring across the desk. Give an agent the two files and no description of the room.

- **Will this box fit on the shelf?** Show which edges were measured, how much clearance remains and what needs a tape check.
- **Where were my keys last visible?** Return the frame, time and image region. Add a position on the desk only if the view has been checked against that surface.
- **What is behind the box?** If no view shows it, say so. Identify the view that would settle the question.
- **Can I rearrange this desk?** Export an editable object at the recorded scale. Keep the proposed position separate from the original observation.

The same evidence should be usable from a command, a viewer and an external agent. An answer that cannot be checked against its source is unfinished.

## Delivery order

Kumo 0.1 reads [KUMO/1](recording.md), records synchronized keyframes on supported iPhones, measures and exports geometry. Milestones 01 to 04 are complete and the rest is planned. [GitHub milestones](https://github.com/wlkr-si/kumo/milestones) track progress and open dependencies.

| Milestone | What must work for completion |
| --- | --- |
| [01 · Two inputs](https://github.com/wlkr-si/kumo/milestone/1) | Retrieve an image at a requested time from a scan and an ordinary H.264 clip. Both clients agree on the actual time and which measurements are possible. |
| [02 · Continuous capture](https://github.com/wlkr-si/kumo/milestone/2) | Share one recording from a real iPhone. Recover usable images through missing depth and an interrupted write. Measure timing, heat, drops, size and seek cost. |
| [03 · Film once, ask anything](https://github.com/wlkr-si/kumo/milestone/3) | From one ordinary scan, answer how big, will it fit and where was it last seen. Show the picture, give a likely error range and say when the scan cannot tell. Check a few sizes with a tape. |
| [04 · Let any AI into the room](https://github.com/wlkr-si/kumo/milestone/7) | See a scanned room in 3D and open it by name. Any AI app can look around, measure and answer questions about it, without anyone typing commands or file paths. |
| [05 · One place](https://github.com/wlkr-si/kumo/milestone/4) | Check a second view against landmarks withheld from calibration. Move the camera and prove the old alignment stops applying. |
| [06 · Camera history](https://github.com/wlkr-si/kumo/milestone/5) | Retrieve a short interval from a real supported recorder. Match an exported clip, including an event across a segment boundary and an explicit recording gap. |
| [07 · Rearrange a room](https://github.com/wlkr-si/kumo/milestone/6) | Pull one object out of a scan and move it in a new layout. The original room and its measurements stay unchanged. |

Milestone 01 can ship independently. Existing recordings must still work without conversion. The next hardware experiment only needs a phone and a stable surface. A dedicated camera is needed to establish compatibility with that device.

## What must survive a change of camera

- **Recording.** Keep the source file and its original time base. One device can produce many recordings. A clip can be useful even when the device is unknown.
- **Streams.** Each observation has a stable reference and its own sampling time, encoding and units. Video, depth, confidence, pose, camera calibration and independent readings can arrive at different rates. Preserve gaps, tracking changes and quality.
- **Time and space.** A camera may have an accurate clock and an unknown viewpoint, or a checked viewpoint and a bad clock. Keep clock and coordinate mappings independent. Specify the evidence, uncertainty and time span for each mapping.
- **Place.** A place links separate recordings over time. Keep old alignments and observations when the room changes. A pixel in a calibrated view defines a ray. Locating an object along that ray requires additional evidence, such as contact with a known surface.
- **Results.** Save the source references, method, version, uncertainty and corrections with each result. A reconstructed surface, a predicted label and a proposed furniture layout carry different meanings.

## Decisions to test

Start with one shared reader and two input adapters. Keep the existing strict v1 parser. Start video support with a file on disk. A network connection, paid service or model account should never be necessary to try the example.

For continuous capture, compare a native fragmented movie plus an indexed [MCAP](https://mcap.dev/) sensor log with a single MCAP carrying the same encoded data. Choose after measurement on a phone. Preserve a single shareable item and document the semantics either way.

Before considering training, compare identical footage with video only, video plus the first two seconds of depth, and all observations. Record wrong answers, justified uncertainty and useful answers against known outcomes. Better models should be able to rerun the same comparison.

For fixed cameras, prove exported video first. Add one local recorder integration for an owner-selected interval. Consider live streaming only after demonstrating a need that stored footage cannot meet.
