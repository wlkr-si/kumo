import { project } from './camera.ts'
import type { Frame, XYZ } from './capture.ts'
import type { Drawing, Mark, Point } from './drawing.ts'
import { ink } from './drawplan.ts'
import { difference, type ReturnView } from './revisit.ts'
import { cm, type IntervalCheck, type ShiftEvidence, type Step } from './shift.ts'
import { comparePhotos, type OverlapExposure } from './drawoverlap.ts'
import { turned } from './places.ts'
import type { Photograph } from './strand.ts'
import { toStored, toUpright, type Turn, uprightSize } from './upright.ts'
import { cameraPose } from './walkframes.ts'

export type Exposure = { frame: Frame; turn: Turn; picture: Photograph }
type Raster = { width: number; height: number; rgba: Uint8Array }
type Badge = { number: number; cell: number; earlier: Point; later: Point }
const page = { width: 1400, margin: 40, left: 40, right: 450, wide: 396, chart: 892 }
const edge = page.width - page.margin
const clamp = (x: number, high: number) => Math.max(0, Math.min(high, x))
const seconds = (t: number) => `${t.toFixed(2)} s`

function locate({ frame: f, turn }: Exposure, at: XYZ | null) {
  if (!at) return null
  const result = project(
    {
      kind: 'perspective',
      pose: cameraPose(f.pose),
      intrinsics: f.intrinsics as [number, number, number, number],
      width: f.imageWidth,
      height: f.imageHeight,
      near: 0.1,
      far: 5.5,
    },
    at,
  )
  return result?.inside ? toUpright(f, turn, [result.x, result.y]) : null
}

function panel(
  raster: Raster,
  source: Exposure,
  x: number,
  y: number,
  height: number,
  points: (Point | null)[],
) {
  const { picture, frame, turn } = source
  const [w, h] = uprightSize(frame, turn)
  const zoom = Math.max(page.wide / w, height / h)
  const crop = (size: number, span: number, k: number) => {
    const coordinates = points.flatMap((p) => (p ? [p[k]] : []))
    const centre = coordinates.length
      ? (Math.min(...coordinates) + Math.max(...coordinates)) / 2
      : (size - 1) / 2
    return clamp(centre - span / zoom / 2, size - span / zoom)
  }
  const u = crop(w, page.wide, 0),
    v = crop(h, height, 1)
  for (let j = 0; j < height; j++)
    for (let i = 0; i < page.wide; i++) {
      const [a, b] = toStored(frame, turn, [i / zoom + u, j / zoom + v])
      const col = clamp(Math.round((a * picture.width) / frame.imageWidth), picture.width - 1)
      const row = clamp(Math.round((b * picture.height) / frame.imageHeight), picture.height - 1)
      const src = 3 * (row * picture.width + col)
      const at = 4 * ((j + y) * raster.width + i + x)
      for (let k = 0; k < 3; k++) raster.rgba[at + k] = picture.rgb[src + k]
    }
  return points.map((p): Point | null => {
    if (!p) return null
    const a = (p[0] - u) * zoom,
      b = (p[1] - v) * zoom
    return Math.min(a, b, page.wide - a, height - b) < 18 ? null : [a + x, b + y]
  })
}

function markers(early: (Point | null)[], late: (Point | null)[], plot: number[]) {
  const chosen: Badge[] = []
  const gap = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])
  while (chosen.length < 5) {
    let best = 42,
      added: Badge | undefined
    for (const [cell, earlier] of early.entries()) {
      const later = late[cell]
      if (!earlier || !later || chosen.some((item) => Math.abs(plot[cell] - plot[item.cell]) < 34)) continue
      const room = chosen.reduce(
        (d, other) => Math.min(d, gap(earlier, other.earlier), gap(later, other.later)),
        Infinity,
      )
      if (room > best) {
        added = { number: chosen.length + 1, cell, earlier, later }
        best = room
      }
    }
    if (!added) break
    chosen.push(added)
  }
  return chosen
}

function sheet(height: number) {
  const { width, wide } = page
  const rgba = new Uint8Array(width * height * 4).fill(255)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 251
    rgba[i + 1] = 250
    rgba[i + 2] = 247
  }
  const raster = { width, height, rgba }
  const marks: Mark[] = []
  const drawing: Drawing = { width, height, marks, background: ink.paper }
  const label = (
    x: number,
    y: number,
    text: string,
    size: number,
    color = ink.text,
    bold = false,
    anchor: 'start' | 'end' | 'middle' = 'start',
  ) => marks.push({ kind: 'text', at: [x, y], text, size, color, bold, anchor })
  const line = (a: Point, b: Point, stroke = '#cdd5cf', width = 1.4) =>
    marks.push({ kind: 'line', points: [a, b], stroke, width })
  const badge = (at: Point, b: Badge) => {
    marks.push(
      { kind: 'dot', at, radius: 15, fill: ink.paper },
      { kind: 'dot', at, radius: 12.5, fill: ink.text },
    )
    label(at[0], at[1], String(b.number), 15, ink.paper, true, 'middle')
  }
  const heading = (x: number, title: string, index: number, time: number, y: number) => {
    label(x, y, title, 22, ink.text, true)
    label(x + wide, y, `Frame ${index}    /    ${seconds(time)}`, 17, ink.edge, false, 'end')
  }
  return { raster, drawing, marks, label, line, badge, heading }
}

export function drawReturn(
  view: ReturnView,
  source: [Exposure, Exposure],
  interval?: IntervalCheck,
  jump?: [Exposure, Exposure],
) {
  const { left, right, chart } = page
  const move = interval?.possibleShift
  const height = move && jump ? 1110 : 764
  const { raster, drawing, marks, label, line, badge, heading } = sheet(height)
  const { earlier, later, cells } = view
  const accent = view.disagreement ? ink.inferred : ink.measure
  label(left, 48, difference(view.changeMetres), 37, ink.text, true)
  label(edge, 48, 'KUMO    /    RETURN VISIT', 17, ink.measure, true, 'end')
  line([left, 88], [edge, 88])
  heading(left, 'Earlier', earlier.frame, earlier.time, 128)
  heading(right, 'Return', later.frame, later.time, 128)
  const first = cells.map((c) => locate(source[0], c.earlierPoint))
  const last = cells.map((c) => locate(source[1], c.laterPoint))
  const a = panel(
    raster,
    source[0],
    left,
    160,
    436,
    first.map((p, i) => (last[i] ? p : null)),
  )
  const b = panel(
    raster,
    source[1],
    right,
    160,
    436,
    last.map((p, i) => (first[i] ? p : null)),
  )
  const points = cells
    .map((c, i) => ({ delta: c.changeMetres * 100, index: i }))
    .sort((a, b) => a.delta - b.delta)
  const start = chart + 72,
    end = edge - 14
  const plot: number[] = []
  for (const [i, p] of points.entries()) plot[p.index] = start + ((end - start) * i) / (points.length - 1)
  const labels = markers(a, b, plot)
  for (const item of labels) {
    badge(item.earlier, item)
    badge(item.later, item)
  }
  label(
    left,
    630,
    labels.length
      ? 'Matching numbers mark samples from the same floor-plan patch.'
      : 'These are representative views from the two visits.',
    19,
    ink.edge,
  )

  label(chart, 128, 'Height change', 22, ink.text, true)
  label(edge, 128, 'RETURN MINUS EARLIER', 14, ink.quiet, true, 'end')
  const step = [1, 2, 3, 5, 10, 15, 20].find((n) => points.every((p) => Math.abs(p.delta) <= n * 2)) ?? 20
  const centre = 320
  const y = (d: number) => centre - (d / step) * 62
  for (let i = -2; i <= 2; i++) {
    const d = i * step
    line([start - 12, y(d)], [edge, y(d)], i ? '#d8ddd8' : ink.edge, i ? 1 : 1.7)
    label(start - 24, y(d), `${d > 0 ? '+' : ''}${d}`, 16, ink.edge, !d, 'end')
  }
  label(chart, 162, 'cm', 15, ink.quiet, true)
  const radius = clamp(((end - start) / points.length) * 0.39, 7)
  for (const point of points) {
    const x = plot[point.index]
    line([x, centre], [x, y(point.delta)], '#a6b4ae', Math.min(3, radius))
    marks.push({ kind: 'dot', at: [x, y(point.delta)], radius: Math.max(2, radius), fill: accent })
    const item = labels.find((b) => b.cell === point.index)
    if (item) badge([x, 479], item)
  }
  label(chart, 527, `${cells.length} ${view.face}-facing patches`, 23, ink.text, true)
  label(
    chart,
    561,
    `${view.lengthMetres.toFixed(1)} × ${view.widthMetres.toFixed(1)} m span    /    ${cm(view.medianDeviationMetres)} median deviation`,
    18,
    ink.edge,
  )
  label(
    chart,
    596,
    `${earlier.supportingFrames.length} frames earlier and ${later.supportingFrames.length} on return`,
    18,
    ink.edge,
  )
  label(chart, 630, 'One dot per patch, ordered by change.', 18, ink.edge)

  if (move && jump) {
    line([left, 669], [edge, 669])
    heading(left, 'Before', move.from, move.fromTime, 707)
    heading(right, 'After', move.to, move.toTime, 707)
    panel(raster, jump[0], left, 739, 258, [])
    panel(raster, jump[1], right, 739, 258, [])
    label(chart, 707, 'Possible tracking jump', 25, ink.text, true)
    label(chart, 765, cm(move.distanceMetres), 38, ink.inferred, true)
    label(
      chart + 188,
      769,
      `including ${cm(move.change[1])} ${move.change[1] > 0 ? 'up' : 'down'}`,
      19,
      ink.text,
    )
    label(chart, 816, `${move.fit.agreeing} of ${move.fit.matched} details shifted together.`, 20, ink.edge)
    line([chart, 855], [edge, 855])
    const check = move.check
    label(chart, 894, `Check on frames ${check.from} and ${check.to}`, 20, ink.text, true)
    label(chart, 936, `${cm(check.medianMetres)}  →  ${cm(check.remainingMetres)}`, 26, ink.measure, true)
    label(chart, 979, `Median gap with that offset on ${check.matched} other matches.`, 17, ink.edge)
  }
  line([left, height - 78], [edge, height - 78])
  const limit = move
    ? 'Camera tracking, motion or the surface itself could explain the difference. No correction was applied.'
    : view.disagreement
      ? 'The cause is uncertain. No single tracking jump was confirmed here. The walk is unchanged.'
      : 'The close match applies to this area and these two visits. Other parts of the walk may disagree.'
  label(left, height - 39, limit, 19, ink.edge)
  return { drawing, raster, markers: labels }
}

export function drawStep(
  step: Step,
  points: ShiftEvidence['points'],
  source: [Exposure, Exposure],
  other: readonly [OverlapExposure, OverlapExposure],
) {
  const { left, right, chart } = page
  const { from, to, fromTime, toTime, distanceMetres, change, fit, check } = step
  const { raster, drawing, marks, label, line, badge, heading } = sheet(1340)
  label(left, 48, `Possible tracking shift of ${cm(distanceMetres)}`, 37, ink.text, true)
  label(edge, 48, 'KUMO    /    CAMERA MOTION', 17, ink.measure, true, 'end')
  line([left, 88], [edge, 88])
  heading(left, 'Before', from, fromTime, 128)
  heading(right, 'After', to, toTime, 128)
  const a = panel(
    raster,
    source[0],
    left,
    160,
    436,
    points.map((p) => locate(source[0], p.a)),
  )
  const b = panel(
    raster,
    source[1],
    right,
    160,
    436,
    points.map((p) => locate(source[1], p.b)),
  )
  const gaps = points
    .map(({ a, b }, i) => {
      const d = b.map((x, k) => x - a[k])
      return { i, raw: 100 * Math.hypot(...d), shifted: 100 * Math.hypot(...d.map((x, k) => x - change[k])) }
    })
    .sort((a, b) => a.raw - b.raw)
  const axis = chart + 62
  const limit = Math.ceil(Math.max(...gaps.map((g) => g.raw)) / 10) * 10
  const pos = (cm: number) => 435 - (245 * cm) / limit
  const plot: number[] = []
  for (const [j, g] of gaps.entries()) plot[g.i] = axis + ((edge - axis - 15) * j) / (gaps.length - 1)
  const labels = markers(a, b, plot)
  label(chart, 128, 'Gap between details', 22, ink.text, true)
  label(edge, 128, '3D    /    CM', 14, ink.quiet, true, 'end')
  for (let i = 0; i <= 4; i++) {
    const tick = (limit * i) / 4
    line([axis - 12, pos(tick)], [edge, pos(tick)], '#d8ddd8')
    label(axis - 22, pos(tick) + 5, String(tick), 16, ink.edge, false, 'end')
  }
  const radius = clamp(((edge - axis) / points.length) * 0.33, 7)
  for (const g of gaps) {
    const x = plot[g.i]
    line([x, pos(g.shifted)], [x, pos(g.raw)], '#b5c3bd', Math.min(3, radius))
    marks.push(
      { kind: 'dot', at: [x, pos(g.raw)], radius, fill: ink.inferred },
      { kind: 'dot', at: [x, pos(g.shifted)], radius, fill: ink.measure },
    )
  }
  for (const tag of labels) {
    badge(tag.earlier, tag)
    badge(tag.later, tag)
    badge([plot[tag.cell], 472], tag)
  }
  label(
    left,
    630,
    labels.length
      ? 'Matching numbers mark the same detail in both pictures.'
      : 'These are the two frames used to estimate the shift.',
    19,
    ink.edge,
  )
  label(chart, 528, `${fit.agreeing} of ${fit.matched} details shifted together`, 22, ink.text, true)
  label(chart, 564, 'Orange shows their recorded gaps.', 18, ink.inferred, true)
  label(chart, 597, 'Green shows the gaps after the offset.', 18, ink.measure, true)
  label(chart, 630, 'Each line shows one supporting detail.', 18, ink.edge)
  line([left, 666], [edge, 666])
  label(left, 708, 'Check on two other frames', 25, ink.text, true)
  label(edge, 708, `FRAMES ${check.from} + ${check.to}`, 16, ink.measure, true, 'end')
  const second = 712
  const { forward, reverse } = check
  const before = forward.agreedBefore + reverse.agreedBefore,
    after = forward.agreedAfter + reverse.agreedAfter
  label(left, 763, 'As recorded', 22, ink.text, true)
  label(second, 763, 'With the estimated shift', 22, ink.text, true)
  label(second - 24, 763, `${before} matches`, 21, ink.edge, true, 'end')
  label(edge, 763, `${after} matches`, 21, ink.measure, true, 'end')
  const projection = comparePhotos(raster, other[0], other[1], turned(0, [0, 0, 0]), turned(0, change), {
    left,
    right: second,
    top: 784,
    wide: edge - second,
    tall: 396,
  })
  label(
    left,
    1219,
    'Red and cyan show differences. Pale areas lack a shared view. Counts include edge samples with matching depth in both directions.',
    18,
    ink.edge,
  )
  line([left, 1254], [edge, 1254])
  label(
    left,
    1299,
    'Motion in the scene can also cause a shift. This comparison leaves the walk and all placements unchanged.',
    19,
    ink.edge,
  )
  return { raster, drawing, markers: labels, projection }
}
