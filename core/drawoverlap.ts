import type { Alignment } from './align.ts'
import { type Frame, transform as apply, type XYZ } from './capture.ts'
import type { Drawing, Mark } from './drawing.ts'
import { ink } from './drawplan.ts'
import { type LocalView, withinView } from './local.ts'
import { normal } from './overlap.ts'
import { invert } from './places.ts'
import { Refusal } from './recording.ts'
import type { Photograph } from './strand.ts'
import { toStored, toUpright, type Turn, uprightSize } from './upright.ts'
import { type DepthFrame, worldPoint } from './walkframes.ts'

const page = {
  width: 1360,
  height: 1392,
  left: 40,
  right: 692,
  wide: 628,
  photo: 164,
  tall: 424,
  plan: 665,
  deep: 380,
}
const cm = (metres: number) => `${(metres * 100).toFixed(1)} cm`
const limit =
  'This comparison keeps the home placement unchanged. Use one recording and a tape for a tight fit.'

export function chooseOverlap(found: Alignment, id?: string) {
  const local = found.walk?.local
  const pass = found.walk?.pass
  if (!local?.views.length)
    throw new Refusal(
      'no_local_view',
      pass
        ? 'The room pass joins without a separate local fit. Check the matching frames in pass.heldOut.pairs.'
        : 'The walks join, but there is no better local comparison confirmed by independent depth in both directions. Check a fixed corner in one recording.',
      'unavailable',
      { from: found.from, to: found.to, localGap: found.walk?.localGap, declined: local?.declined, pass },
    )
  const view = local.views.find((v) => v.id === (id ?? local.gapView ?? local.views[0].id))
  if (!view)
    throw new Refusal('unknown_view', 'Choose a local view from this pair of walks.', 'request', {
      views: local.views.map((v) => v.id),
    })
  const { beforeMetres, afterMetres } = view.crossCheck
  const note =
    found.walk?.localGap && view.id !== local.gapView ? ' This view does not cover the reported gap.' : ''
  const range = (s: LocalView['from']) => `${s.firstFrame}–${s.lastFrame}`
  const say = `The median landmark gap in ${view.id} goes from ${cm(beforeMetres)} to ${cm(afterMetres)} when each pair of camera frames is left out of its own local fit. Use this comparison only inside the crop at frames ${range(view.from)} of the first walk and ${range(view.to)} of the second.${note} ${limit}`
  return {
    from: found.from,
    to: found.to,
    ofFrames: { from: found.sampled.from.ofFrames, to: found.sampled.to.ofFrames },
    transform: found.transform,
    uncertainty: found.uncertainty,
    localGap: found.walk?.localGap,
    local,
    selected: view.id,
    say,
    view,
  }
}

export type OverlapSource = { frames: DepthFrame[]; pictures: OverlapExposure[] }

export type OverlapExposure = {
  sample: DepthFrame
  frame: Frame
  picture: Photograph
  turn: Turn
}

type Raster = { width: number; height: number; rgba: Uint8Array }
type Pixel = [number, number]
const clamp = (n: number, max: number) => Math.min(max, Math.max(0, n))

function brightness(picture: Photograph, [x, y]: Pixel) {
  const { width, height, rgb } = picture
  const i = 3 * (clamp(Math.round(y), height - 1) * width + clamp(Math.round(x), width - 1))
  return (rgb[i] + 2 * rgb[i + 1] + rgb[i + 2]) / 4
}

function project(source: OverlapExposure, point: XYZ): Pixel | null {
  const { frame: f, sample } = source
  const m = sample.pose
  const x = point[0] - m[12],
    y = point[1] - m[13],
    z = point[2] - m[14]
  const d = -(x * m[8] + y * m[9] + z * m[10])
  if (d < 0.15) return null
  const [fx, fy, cx, cy] = f.intrinsics
  const u = cx + (fx * (x * m[0] + y * m[1] + z * m[2])) / d
  const v = cy - (fy * (x * m[4] + y * m[5] + z * m[6])) / d
  if (u < 0 || v < 0 || u >= f.imageWidth || v >= f.imageHeight) return null
  const col = clamp(Math.round((u * sample.width) / f.imageWidth), sample.width - 1)
  const row = clamp(Math.round((v * sample.height) / f.imageHeight), sample.height - 1)
  if (!sample.depth[row * sample.width + col]) return null
  return [(u * source.picture.width) / f.imageWidth, (v * source.picture.height) / f.imageHeight]
}

export function comparePhotos(
  raster: Raster,
  a: OverlapExposure,
  b: OverlapExposure,
  global: number[],
  local: number[],
  {
    left: first,
    right,
    top: start,
    wide,
    tall,
  }: { left: number; right: number; top: number; wide: number; tall: number },
  view?: LocalView,
) {
  const { frame: f, sample: depth, picture, turn } = b
  const transforms = [invert(global), invert(local)]
  const [width, height] = uprightSize(f, turn)
  const scale = Math.max(wide / width, tall / height) * (view ? 1 : 1.65)
  const [fx, fy, cx, cy] = f.intrinsics
  const shared = (x: number, y: number) => {
    const i = clamp(Math.round((x * depth.width) / f.imageWidth), depth.width - 1)
    const j = clamp(Math.round((y * depth.height) / f.imageHeight), depth.height - 1)
    const d = depth.depth[j * depth.width + i]
    if (!d) return null
    const p = apply(depth.pose, ((x - cx) * d) / fx, ((cy - y) * d) / fy, -d)
    if (view && !withinView(p, view.to, view.radiusMetres)) return null
    const u = project(a, apply(transforms[0], ...p))
    const v = project(a, apply(transforms[1], ...p))
    return u && v ? [u, v] : null
  }
  let n = 0,
    col = 0,
    row = 0
  for (let y = 0; y < depth.height; y += 3)
    for (let x = 0; x < depth.width; x += 3) {
      const u = (x * f.imageWidth) / depth.width,
        v = (y * f.imageHeight) / depth.height
      if (!shared(u, v)) continue
      const [i, j] = toUpright(f, turn, [u, v])
      let weight = 1
      if (!view) {
        const px = (u * picture.width) / f.imageWidth,
          py = (v * picture.height) / f.imageHeight
        const dx = picture.width / depth.width,
          dy = picture.height / depth.height
        const contrast =
          Math.abs(brightness(picture, [px + dx, py]) - brightness(picture, [px - dx, py])) +
          Math.abs(brightness(picture, [px, py + dy]) - brightness(picture, [px, py - dy]))
        weight += Math.min(48, contrast)
      }
      col += i * weight
      row += j * weight
      n += weight
    }
  const left = clamp((n ? col / n : width / 2) - wide / scale / 2, width - wide / scale)
  const top = clamp((n ? row / n : height / 2) - tall / scale / 2, height - tall / scale)
  let compared = 0
  for (let j = 0; j < tall; j++)
    for (let i = 0; i < wide; i++) {
      const [x, y] = toStored(f, turn, [left + i / scale, top + j / scale])
      const reference = brightness(picture, [
        (x * picture.width) / f.imageWidth,
        (y * picture.height) / f.imageHeight,
      ])
      const seen = shared(x, y)
      if (seen) compared++
      for (let k = 0; k < 2; k++) {
        const index = 4 * ((start + j) * raster.width + (k ? right : first) + i)
        const tint = seen ? brightness(a.picture, seen[k]) : 200 + 0.17 * reference
        raster.rgba[index] = seen ? reference : tint
        raster.rgba[index + 1] = tint
        raster.rgba[index + 2] = tint
      }
    }
  return { comparedPixels: compared, totalPixels: wide * tall, crop: { left, top, scale, turn } }
}

function uprights(source: OverlapSource, side: LocalView['from'], radius: number) {
  const points: XYZ[] = []
  let x = 0,
    y = 0
  for (const f of source.frames) {
    const step = Math.max(1, Math.ceil(Math.sqrt((f.width * f.height * source.frames.length) / 300000)))
    for (let j = 0; j < f.height; j += step)
      for (let i = 0; i < f.width; i += step) {
        const n = normal(f, i, j)
        if (!n || Math.abs(n[1]) > 0.25) continue
        const p = worldPoint(f, i, j)
        if (!withinView(p, side, radius)) continue
        const direction = 4 * Math.atan2(n[2], n[0])
        x += Math.cos(direction)
        y += Math.sin(direction)
        points.push(p)
      }
  }
  return { points, angle: Math.atan2(y, x) / 4 }
}

function plans(raster: Raster, a: OverlapSource, b: OverlapSource, global: number[], view: LocalView) {
  const source = uprights(a, view.from, view.radiusMetres)
  const target = uprights(b, view.to, view.radiusMetres)
  const cs = Math.cos(target.angle),
    sn = Math.sin(target.angle)
  let lowX = Infinity,
    highX = -Infinity,
    lowZ = Infinity,
    highZ = -Infinity
  const flatten = ([x, , z]: XYZ): Pixel => {
    const u = x * cs + z * sn,
      v = z * cs - x * sn
    lowX = Math.min(lowX, u)
    highX = Math.max(highX, u)
    lowZ = Math.min(lowZ, v)
    highZ = Math.max(highZ, v)
    return [u, v]
  }
  const reference = target.points.map(flatten)
  const views = [global, view.transform].map((m) => source.points.map((p) => flatten(apply(m, ...p))))
  const turn = highZ - lowZ > highX - lowX
  const pixelsPerMetre = Math.min(
    210,
    (page.wide - 36) / (turn ? highZ - lowZ : highX - lowX),
    (page.deep - 36) / (turn ? highX - lowX : highZ - lowZ),
  )
  function density(points: Pixel[]) {
    const mask = new Uint8Array(page.wide * page.deep)
    for (const [u, v] of points) {
      const dx = (u - (lowX + highX) / 2) * pixelsPerMetre
      const dz = (v - (lowZ + highZ) / 2) * pixelsPerMetre
      const x = Math.round(page.wide / 2 + (turn ? dz : dx))
      const y = Math.round(page.deep / 2 + (turn ? -dx : dz))
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          const index = x + i + page.wide * (y + j)
          mask[index] = Math.min(255, mask[index] + (i || j ? 30 : 144))
        }
    }
    return mask
  }
  const other = density(reference)
  for (const [side, points] of views.entries()) {
    const mask = density(points)
    for (let j = 0; j < page.deep; j++)
      for (let i = 0; i < page.wide; i++) {
        const index = 4 * ((page.plan + j) * page.width + (side ? page.right : page.left) + i)
        const first = mask[j * page.wide + i] / 255,
          second = other[j * page.wide + i] / 255
        raster.rgba[index] = 238 - first * 17 - second * 218
        raster.rgba[index + 1] = 241 - first * 136 - second * 105 + first * second * 48
        raster.rgba[index + 2] = 237 - first * 188 - second * 83 + first * second * 76
      }
  }
  return { pixelsPerMetre, from: source.points.length, to: target.points.length }
}

export function drawOverlap(a: OverlapSource, b: OverlapSource, found: Alignment, view: LocalView) {
  const { transform: global, sampled } = found
  const { width, height, left, right, wide } = page
  const rgba = new Uint8Array(width * height * 4).fill(255)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 251
    rgba[i + 1] = 250
    rgba[i + 2] = 247
  }
  const raster = { width, height, rgba }
  const column = view.pictures.length === 1 ? wide : (wide - 8) / 2
  const projection = a.pictures.map((first, i) => {
    const offset = i * (column + 8)
    return comparePhotos(
      raster,
      first,
      b.pictures[i],
      global,
      view.transform,
      { left: left + offset, right: right + offset, top: page.photo, wide: column, tall: page.tall },
      view,
    )
  })
  const plan = plans(raster, a, b, global, view)
  const marks: Mark[] = []
  const label = (
    x: number,
    y: number,
    text: string,
    size: number,
    color = ink.text,
    bold = false,
    anchor: 'start' | 'end' = 'start',
  ) => marks.push({ kind: 'text', at: [x, y], text, size, color, bold, anchor })
  const rule = (y: number) =>
    marks.push({
      kind: 'line',
      points: [
        [left, y],
        [width - left, y],
      ],
      width: 1.4,
      stroke: '#cdd5cf',
    })
  const { crossCheck: check } = view
  label(left, 44, 'How the walks line up', 35, ink.text, true)
  const frames = view.pictures.map((p) => `${p.from} + ${p.to}`).join('    /    ')
  label(
    width - left,
    45,
    `KUMO    /    ${view.id.toUpperCase()}    /    FRAMES ${frames}`,
    17,
    ink.measure,
    true,
    'end',
  )
  rule(84)
  for (const [x, n, gap] of [
    [left, 0, check.beforeMetres],
    [right, 1, check.afterMetres],
  ]) {
    label(x, 125, n ? 'Local estimate' : 'Whole walk', 25, ink.text, true)
    label(x + wide, 125, cm(gap), 34, n ? ink.measure : ink.text, true, 'end')
  }
  const end = width - left - 54
  marks.push({
    kind: 'line',
    points: [
      [end - plan.pixelsPerMetre, 1075],
      [end - plan.pixelsPerMetre, 1085],
      [end - plan.pixelsPerMetre, 1080],
      [end, 1080],
      [end, 1075],
      [end, 1085],
    ],
    width: 2.5,
    stroke: ink.text,
  })
  label(end + 12, 1080, '1 m', 18)
  label(left, 625, 'Red and cyan show picture differences. Faded areas lack a shared view.', 19, ink.edge)
  const { from, to } = view
  label(
    width - left,
    625,
    `Upright depth matches    ${from.agreedBefore + to.agreedBefore}  →  ${from.agreedAfter + to.agreedAfter}`,
    19,
    ink.measure,
    true,
    'end',
  )
  label(left, 1080, 'Upright surfaces from above', 20, ink.text, true)
  const key = (x: number, color: string, text: string) => {
    marks.push({ kind: 'dot', at: [x, 1080], radius: 7, fill: color })
    label(x + 17, 1080, text, 18, ink.edge)
  }
  key(393, '#dd6931', 'First walk')
  key(559, '#14889a', 'Second walk')
  key(754, '#143030', 'Overlap')
  rule(1114)
  label(left, 1152, 'Where the local estimate applies', 23, ink.text, true)
  const cuts = found.walk?.local.motionBreaks
  const hasCuts = cuts && (cuts.from.length || cuts.to.length)
  const tick = (x: number, y: number) =>
    marks.push({
      kind: 'line',
      points: [
        [x, y - 12],
        [x, y + 12],
      ],
      width: 3,
      stroke: '#9a462f',
    })
  const checkAt = (x: number, y: number) =>
    marks.push({ kind: 'dot', at: [x, y], radius: 4.3, fill: ink.text, halo: ink.paper })
  checkAt(hasCuts ? 810 : 1095, 1152)
  label(hasCuts ? 826 : 1111, 1152, 'Depth support', 18, ink.edge)
  if (hasCuts) {
    tick(1032, 1152)
    label(1048, 1152, 'Abrupt camera movement', 18, ink.edge)
  }
  for (const side of ['from', 'to'] as const) {
    const y = side === 'from' ? 1207 : 1256
    const span = view[side]
    const count = sampled[side].ofFrames
    const x = (frame: number) => 207 + (846 * frame) / Math.max(1, count - 1)
    const bar = (start: number, end: number, stroke: string) =>
      marks.push({
        kind: 'line',
        points: [
          [x(start), y],
          [x(end), y],
        ],
        width: 13,
        stroke,
      })
    label(left, y, side === 'from' ? 'First walk' : 'Second walk', 19, ink.edge)
    bar(0, count - 1, ink.furniture)
    bar(span.firstFrame, span.lastFrame, side === 'from' ? '#dd6931' : '#14889a')
    for (const frame of span.supportingFrames) checkAt(x(frame), y)
    for (const col of new Set(cuts?.[side].map((i) => Math.round(x(i))))) tick(col, y)
    label(width - left, y, `Frames ${span.firstFrame}–${span.lastFrame}`, 19, ink.text, true, 'end')
  }
  rule(1293)
  label(
    left,
    1327,
    `Median gap across ${check.count} landmarks, each checked without its pair of camera frames.`,
    20,
    ink.text,
    true,
  )
  label(left, 1361, limit, 19, ink.edge)
  const drawing: Drawing = { width, height, background: ink.paper, marks }
  return { raster, drawing, projection, plan }
}
