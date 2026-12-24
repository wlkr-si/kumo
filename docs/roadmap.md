# Kumo gives agents a way to plan changes to the physical world

Record a place with a device you already have. Ask your usual AI agent for a plan. It should be able to look around, compare options and show you exactly what it means in the conversation.

The first whole-home question is **where to put two Wi-Fi routers and how to connect them**. Answering it needs a reliable drawing, routes through real rooms and a way to compare results. The first two work in one office. Next comes the whole home.

[Tracker and dependencies](https://github.com/wlkr-si/kumo/issues/1) · [Current capabilities](../README.md) · [Connect an agent](connect.md)

## First demonstration

> I want to install a Wi-Fi router in my office and run Ethernet to my computer. Figure out where I should put it, show me how to route the cable cleanly, and tell me how much cable to buy. Show me your plan.

Give the agent a named scan and that prompt. The person recording the office should never need to supply coordinates, trace walls, label equipment or operate a modeling tool.

1. **Draw the room.** Return a scaled overhead drawing and two useful perspectives. Anchor dimensions to observed surfaces and show where coverage ends.
2. **Compare placements.** Explain the tradeoff between plausible locations. Keep assumed power, network access and equipment positions visible as assumptions.
3. **Trace a route.** Measure every bend and vertical run. Show the measured path, extra allowance and purchase recommendation separately. Flag obstacles and unobserved sections.
4. **Show the result.** Put the same proposal on the plan, an angled 3D view and an original camera image. Preserve the recording so the agent can revise the proposal or compare another option.

Use the [generated office](../tools/Fixture.swift) for public proof. Its 2 m desk gives a scale check. Its two walls make an invented closed perimeter easy to spot. A proposed route with two perpendicular 2 m legs and a 0.5 m rise totals 4.5 m before slack. A route through a desk leg should trigger a warning.

Repeat the request privately on an existing, authorized office scan. Keep real images, scans, derivatives and paths local. Record synthetic and real-room outcomes separately. A route through visible geometry says nothing about wiring behind a wall or measured Wi-Fi coverage.

## Delivery order

Choose work by the numbered titles below. GitHub assigns milestone URLs independently of delivery order. The [tracker](https://github.com/wlkr-si/kumo/issues/1) holds current status, dependencies and proof.

| Milestone | What the agent can deliver |
| --- | --- |
| [07 · Understand my home](https://github.com/wlkr-si/kumo/milestone/4) | A connected plan assembled from overlapping recordings, with uncertain joins and gaps visible. |
| [08 · Plan my network](https://github.com/wlkr-si/kumo/milestone/10) | Two-router alternatives with estimated coverage, cable runs and installation tradeoffs. Compare with measured signal readings where available. |
| [09 · Understand what's in it](https://github.com/wlkr-si/kumo/milestone/11) | An inventory of individual objects and their relationships, including which connections are actually visible. |
| [10 · Visualize possibilities](https://github.com/wlkr-si/kumo/milestone/6) | A desk from a product link, a shelf and lighting shown in the office, with clearances and competing layouts. |
| [11 · Explore my world](https://github.com/wlkr-si/kumo/milestone/12) | A walkthrough with matching photographic and architectural views of the current and proposed home. |
| [12 · Keep it current](https://github.com/wlkr-si/kumo/milestone/5) | A comparison across observations that identifies changes, stale plans and areas that were simply out of view. |

## How the pieces fit

- **Capture.** The iPhone is one source. Keep the recording independent of the device and model. A video can supply useful pictures even when it lacks scale. Preserve original files, sample times, poses, calibration and gaps.
- **Space.** Keep a place separate from its recordings. Track spatial transforms and clock offsets independently, with evidence, uncertainty and validity intervals. Preserve earlier mappings when a correction arrives.
- **Planning.** Give agents general operations for inspecting geometry, placing objects, measuring paths and comparing alternatives. Let external tools handle specialized work such as radio propagation or rendering in Blender through Baku.
- **Visualization.** Return images and structured data through the CLI and MCP. Keep observed surfaces, reconstructions, inferences and proposals distinguishable in every view. A person can open a viewer for closer inspection.
- **Evidence.** Keep decisions in the shared core. Link claims back to a recording, time and region. Withhold unsupported measurements. Preserve local operation and use generated data for public examples.

## Completed work and backlog

Milestone [06](https://github.com/wlkr-si/kumo/milestone/9) answers the first demonstration above: a router [placement](proposals.md), a [checked cable route](routes.md) and the length to buy, shown on [three pictures](overlays.md). Milestone [05](https://github.com/wlkr-si/kumo/milestone/8) lets one sentence get a [plan to scale](plan.md) and two [matching views](view.md). Milestones [01](https://github.com/wlkr-si/kumo/milestone/1) through [04](https://github.com/wlkr-si/kumo/milestone/7) established [scan and video access](video.md), [continuous iPhone capture](continuous.md), [measurement and sighting answers](ask.md) and [named rooms](rooms.md) accessible to agents and the [3D viewer](view.md). Use a KUMO/1 keyframe scan for the first planning work.

[Deferred issues](https://github.com/wlkr-si/kumo/issues?q=is%3Aissue%20is%3Aopen%20label%3Adeferred) preserve the fixed-camera, key-finding and archive work, wider continuous-format support and remaining inspection improvements. Revisit them when a specific user request needs them.
