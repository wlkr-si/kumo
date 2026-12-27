---
version: alpha
name: Kumo
description: Offline viewers for spatial recordings and plans
colors:
  bg: "#101211"
  panel: "#151716"
  ink: "#f4f3e9"
  faint: "#a4aba6"
  border: "#303531"
  green: "#99fbd4"
  ember: "#ffb976"
  glass: "#111513e6"
typography:
  mono:
    fontFamily: JetBrains Mono
---

## Overview

Kumo lets a person inspect a place their camera recorded and see the evidence behind an agent's answer. Give the recording or drawing the main stage in the offline viewer. Keep the difference between a measurement, an estimate and a proposal visible.

## Colors

Use the dark background behind the scene. Put controls over it on a translucent surface and longer explanations on an opaque panel. Reserve mint green for the active choice, primary actions and visible keyboard focus. Use amber for cautions and synthetic data, with a text label that explains the distinction.

## Typography

Set viewer labels and explanations in Space Grotesk. Use the mono face for the wordmark, readings, keyboard shortcuts and playback positions. Bundle the faces with the page so the viewer works offline.

## Layout

Keep the mark and current recording or walk title in the header. Place controls that change the picture within reach of the scene. On wide screens, put details beside it. On narrow screens, let the details follow the picture vertically, keep the mark visible and leave room for touch controls.

## Components

Group mutually exclusive views together and expose the pressed choice. Keep the source and scope of each result available beside the picture. Use the same view names and selection state for the controls and the agent interface.

## Do's and Don'ts

- Say where a view lacks observations and how that affects the answer.
- Keep original camera pictures distinguishable from reconstructions.
- Avoid ticket notches and perforated dividers.
