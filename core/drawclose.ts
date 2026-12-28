import { type PerspectiveCamera, resized } from './camera.ts'
import type { CloseCheck } from './closecheck.ts'
import { markRing, type Pixels } from './drawcheck.ts'
import type { Drawing, Mark } from './drawing.ts'
import { type ModelCheck, over8cm } from './modelcheck.ts'
import { Refusal } from './recording.ts'
import type { PhotoRows } from './texels.ts'
import { depthToStored, toUpright } from './upright.ts'

const side = 448
const margin = 32
const gap = 16
const top = 110
const width = 2 * margin + 3 * side + 2 * gap
const base = top + side
const height = base + 215
const background = '#101211',
  ink = '#f4f3e9',
  faint = '#b5bdb8',
  amber = '#ffb976'
const panel = (i: number) => margin + i * (side + gap)

export function closeView({ result: { shown }, scan }: ModelCheck) {
  const { sample, step, frame, turn } = shown
  const raw = scan.frames[frame]
  const [x, y] = depthToStored(raw, [sample.column * step, sample.row * step])
  const span = Math.max(1, Math.round(Math.min(raw.imageWidth, raw.imageHeight) * 0.62))
  const origin = (n: number, extent: number) =>
    Math.max(0, Math.min(extent - span, Math.round(n - (span - 1) / 2)))
  const left = origin(x, raw.imageWidth),
    first = origin(y, raw.imageHeight)
  const [fx, fy, cx, cy] = raw.intrinsics
  const camera: PerspectiveCamera = resized(
    { ...shown.camera, width: span, height: span, intrinsics: [fx, fy, cx - left, cy - first] },
    side,
    side,
  )
  const [u, v] = toUpright({ imageWidth: span, imageHeight: span }, turn, [x - left, y - first])
  const mark = [((u + 0.5) * side) / span, ((v + 0.5) * side) / span]
  return { camera, turn, left, first, span, mark, raw }
}

export function drawClose(
  check: ModelCheck,
  close: Extract<CloseCheck['closeUp'], { status: 'compared' }>,
  view: ReturnType<typeof closeView>,
  photo: PhotoRows,
  home: Pixels | null,
  detail: Pixels | null,
) {
  const { shown, sources } = check.result
  const { raw, mark, turn, left, first, span } = view
  if (photo.width !== raw.imageWidth || photo.height !== raw.imageHeight)
    throw new Refusal(
      'image_size_mismatch',
      'The source photo differs from its calibration. Choose another view.',
      'invalid',
    )
  const rgba = new Uint8Array(width * height * 4)
  new Uint32Array(rgba.buffer).fill(0xff111210)
  const marks: Mark[] = []
  const text = (
    x: number,
    y: number,
    s: string,
    size = 19,
    color = ink,
    bold = false,
    anchor: 'start' | 'end' = 'start',
  ) => {
    marks.push({ kind: 'text', at: [x, y], text: s, size, color, bold, anchor })
  }
  const { point, joint, otherViews, crossCheck } = close
  const source = sources.findIndex((s) => s.recordingId === shown.recordingId) + 1
  const heading = shown.near?.label ?? 'Depth at the mark'
  const origin = check.scan.info.source === 'synthetic' ? 'Generated walk' : 'Walk'
  text(margin, 45, heading.length > 36 ? `${heading.slice(0, 35)}…` : heading, 32, ink, true)
  text(
    width - margin,
    43,
    `${origin} ${source}   ·   Frame ${shown.frame}   ·   ${shown.time.toFixed(2)} s`,
    19,
    faint,
    false,
    'end',
  )
  text(margin, 81, point.summary, 21, point.within3cm === 'neither' ? amber : ink, true)
  const square = { imageWidth: side, imageHeight: side }
  for (let y = 0; y < side; y++) {
    const a = first + Math.floor((y * span) / side),
      b = first + Math.ceil(((y + 1) * span) / side)
    for (let x = 0; x < side; x++) {
      const [u, v] = toUpright(square, turn, [x, y])
      const j = ((top + v) * width + panel(0) + u) * 4
      const i = (y * side + x) * 4
      const l = left + Math.floor((x * span) / side),
        r = left + Math.ceil(((x + 1) * span) / side)
      for (let k = 0; k < 3; k++) {
        rgba[j + k] = home?.rgba[i + k] ?? 23
        rgba[j + 4 * (gap + side) + k] = detail?.rgba[i + k] ?? 23
        let sum = 0
        for (let row = a; row < b; row++)
          for (let col = l; col < r; col++) sum += photo.rgba[row * photo.stride + 4 * col + k]
        rgba[j + 8 * (gap + side) + k] = Math.round(sum / ((b - a) * (r - l)))
      }
    }
  }
  const distances = [point.homeDepthMetres, point.detailDepthMetres, point.sensorDepthMetres]
  const patch = shown.sample.patch.counts
  const { within3cm, samples } = crossCheck
  const support = [within3cm.home, within3cm.detail, within3cm.sensor]
  for (const [i, title] of ['Saved home', 'Close-up', 'Held-out photo'].entries()) {
    const x = panel(i),
      d = distances[i]
    markRing(marks, [x + mark[0], top + mark[1]])
    text(x, base + 35, title, 22, ink, true)
    text(
      x + side,
      base + 35,
      d === null ? 'No surface' : `${d.toFixed(3)} m`,
      22,
      d === null ? amber : ink,
      true,
      'end',
    )
    if (i === 2) {
      text(
        x,
        base + 72,
        `${point.confidence === 'high' ? 'High' : 'Medium'} confidence at the mark`,
        19,
        faint,
      )
      text(
        x,
        base + 102,
        `${otherViews.within3cm} of ${otherViews.samples.length} source views within 3 cm`,
        19,
        otherViews.within3cm === 0 ? amber : faint,
      )
    } else {
      const c = i === 0 ? patch : close.patch.counts
      text(x, base + 72, `${c.within3cm} of ${c.checked} within 3 cm`, 19, faint)
      text(x, base + 102, `${over8cm(c)} over 8 cm away   ·   ${c.missing} gaps`, 19, faint)
    }
    const count = support[i]
    const label = samples.length === 1 ? 'other held-out view' : 'other held-out views'
    text(
      x,
      base + 137,
      count === null
        ? d === null
          ? 'No depth to compare'
          : 'No other held-out reading'
        : `${count} of ${samples.length} ${label} within 3 cm`,
      18,
      count === 0 ? amber : ink,
    )
  }
  const caution = shown.sample.possibleOutline ? 'Possible outline mismatch. ' : ''
  const shared = joint.sharedMiss
    ? `At ${joint.sharedMiss} nearby ${joint.sharedMiss === 1 ? 'point' : 'points'}, the models agree within 3 cm but both miss the sensor by more. `
    : ''
  text(
    margin,
    base + 185,
    `${caution}${shared}Use independent measurements for fit.`,
    18,
    caution || point.sharedMiss ? amber : faint,
  )
  const drawing: Drawing = { width, height, background, marks }
  return { raster: { width, height, rgba }, drawing }
}
