import { resized } from './camera.ts'
import type { Drawing, Mark, Point } from './drawing.ts'
import { type DepthCounts, type ModelCheck, over8cm } from './modelcheck.ts'
import { Refusal } from './recording.ts'
import type { PhotoRows } from './texels.ts'
import { toUpright, uprightSize } from './upright.ts'

const colours = ['#646d6a', '#fe89bd', '#77bdff', '#b5abc9', '#99fbd4', '#ffb976']
const rgb = colours.map((s) => [1, 3, 5].map((i) => Number.parseInt(s.slice(i, i + 2), 16)))
const background = '#101211'
const ink = '#f4f3e9'
const faint = '#b5bdb8'
const percent = (n: number, c: DepthCounts) =>
  n === 0
    ? '0%'
    : n === c.checked
      ? '100%'
      : n * 100 < c.checked * 0.1
        ? '<0.1%'
        : n * 100 > c.checked * 99.9
          ? '>99.9%'
          : `${((100 * n) / c.checked).toFixed(1)}%`

export function comparisonCamera({ frame: { camera } }: ModelCheck) {
  const factor = 640 / Math.max(camera.width, camera.height)
  return resized(
    camera,
    Math.max(1, Math.round(camera.width * factor)),
    Math.max(1, Math.round(camera.height * factor)),
  )
}

export type Pixels = { width: number; height: number; rgba: Uint8Array }
export function markRing(marks: Mark[], point: Point) {
  const points = Array.from(
    { length: 33 },
    (_, n): Point => [
      point[0] + 12 * Math.cos((n * Math.PI) / 16),
      point[1] + 12 * Math.sin((n * Math.PI) / 16),
    ],
  )
  for (const [stroke, width] of [
    [background, 5],
    ['#ffffff', 2],
  ] as const)
    marks.push({ kind: 'line', points, stroke, width, round: true })
}

export function drawCheck(
  { result, frame, scan }: ModelCheck,
  photo: PhotoRows,
  model: Pixels,
  unavailable?: string,
) {
  const { shown, frames, counts: total, sources } = result
  const { turn, camera, counts, sample, near } = shown
  const f = scan.frames[shown.frame]
  if (photo.width !== f.imageWidth || photo.height !== f.imageHeight)
    throw new Refusal(
      'image_size_mismatch',
      'The source picture and depth frame have different calibrations. Choose another view.',
      'invalid',
    )
  const [w, h] = uprightSize(f, turn)
  const rotated = turn % 180 !== 0
  const panel = Math.min(432, Math.max(1, Math.round((608 * w) / h)))
  const tall = Math.min(608, Math.max(1, Math.round((432 * h) / w)))
  const gap = 16,
    left = 32,
    top = 146
  const warning = sample.possibleOutline
  const extra = (warning ? 34 : 0) + (unavailable ? 34 : 0)
  const width = Math.max(1120, panel * 3 + gap * 2 + left * 2),
    height = top + tall + 192 + extra
  const start = Math.floor((width - panel * 3 - gap * 2) / 2)
  const rgba = new Uint8Array(width * height * 4)
  new Uint32Array(rgba.buffer).fill(0xff111210)
  const marks: Mark[] = []
  function label(
    x: number,
    y: number,
    text: string,
    size = 19,
    color = ink,
    bold = false,
    anchor: 'start' | 'end' = 'start',
  ) {
    marks.push({ kind: 'text', at: [x, y], text, size, color, bold, anchor })
  }
  const heading = near ? near.label : 'Depth check'
  const source = sources.findIndex((s) => s.recordingId === shown.recordingId)
  const kind = scan.info.source === 'synthetic' ? 'Generated walk' : 'Walk'
  const at = near ? `   ·   ${near.offset.seconds.toFixed(2)} s from saved view` : ''
  label(left, 46, heading.length > 32 ? `${heading.slice(0, 31)}…` : heading, 32, ink, true)
  label(
    left,
    80,
    `${kind} ${source + 1}   ·   Frame ${shown.frame}   ·   ${shown.time.toFixed(2)} s${at}`,
    19,
    scan.info.source === 'synthetic' ? colours[5] : faint,
  )
  label(width - left, 43, `${percent(total.within3cm, total)} within 3 cm`, 23, ink, true, 'end')
  label(
    width - left,
    77,
    `${total.checked.toLocaleString('en-US')} depth readings ${frames === 1 ? 'in this view' : `across ${frames} views`}`,
    18,
    faint,
    false,
    'end',
  )

  const x0 = (i: number) => start + i * (panel + gap)
  for (const [i, s] of ['Recorded photo', 'Saved model', 'Depth differences'].entries())
    label(x0(i), top - 16, s, 20, ink, true)
  const last = 4 * (gap + panel)
  const scaleX = rotated ? tall : panel,
    scaleY = rotated ? panel : tall
  for (let y = 0; y < tall; y++)
    for (let x = 0; x < panel; x++) {
      const sx = turn === 90 ? y : turn === 180 ? panel - 1 - x : turn === 270 ? tall - 1 - y : x
      const sy = turn === 90 ? panel - 1 - x : turn === 180 ? tall - 1 - y : turn === 270 ? x : y
      const u = (sx + 0.5) / scaleX,
        v = (sy + 0.5) / scaleY
      const a = Math.floor(v * photo.height) * photo.stride + Math.floor(u * photo.width) * 4
      const b = (Math.floor(v * model.height) * model.width + Math.floor(u * model.width)) * 4
      const k = Math.floor(v * camera.height) * camera.width + Math.floor(u * camera.width)
      const category = frame.labels[k],
        col = rgb[category]
      const j = ((y + top) * width + x + start) * 4
      const light = (photo.rgba[a] + photo.rgba[a + 1] + photo.rgba[a + 2]) / (3 * 255)
      for (let i = 0; i < 3; i++) {
        rgba[j + i] = photo.rgba[a + i]
        rgba[j + last + i] = model.rgba[b + i]
        rgba[j + 2 * last + i] = Math.round(
          col[i] *
            (category === 0
              ? 0.45 + light * 0.4
              : category === 4
                ? 0.45 + light * 0.55
                : 0.82 + light * 0.18),
        )
      }
    }
  const [cx, cy] = toUpright({ imageWidth: camera.width, imageHeight: camera.height }, turn, [
    sample.column,
    sample.row,
  ])
  const [cw, ch] = rotated ? [camera.height, camera.width] : [camera.width, camera.height]
  for (let i = 0; i < 3; i++) {
    const point: Point = [x0(i) + ((cx + 0.5) * panel) / cw, top + ((cy + 0.5) * tall) / ch]
    markRing(marks, point)
  }
  const bottom = top + tall
  const sampleText =
    sample.modelDepthMetres === null ? 'No model surface' : `Model ${sample.modelDepthMetres.toFixed(2)} m`
  label(
    left,
    bottom + 37,
    `At the ring     ${sample.measured ? `Camera ${sample.measured.depthMetres.toFixed(2)} m · ${sample.measured.confidence} confidence` : 'No camera depth'}     ${sampleText}`,
    20,
    ink,
    true,
  )
  label(
    width - left,
    bottom + 37,
    `${percent(over8cm(counts), counts)} over 8 cm in this frame`,
    18,
    faint,
    false,
    'end',
  )
  if (warning) {
    const { measuredDepthMetres, modelDepthMetres } = warning.neighbour
    const surface = warning.jump === 'model' ? 'Model' : 'Camera'
    const next = warning.jump === 'model' ? modelDepthMetres : measuredDepthMetres
    label(
      left,
      bottom + 70,
      `Possible outline mismatch     ${surface} depth changes to ${next.toFixed(2)} m one sample away. Check clearance independently.`,
      18,
      colours[5],
      true,
    )
  }
  const base = bottom + extra
  if (unavailable) label(left, base + 36, `No close-up   ·   ${unavailable}`, 17, colours[5], true)
  const legend = [
    [4, 'Within 3 cm', percent(counts.within3cm, counts)],
    [3, '3 to 8 cm', percent(counts.between3and8cm, counts)],
    [2, 'Over 8 cm closer', percent(counts.nearerOver8cm, counts)],
    [5, 'Over 8 cm farther', percent(counts.fartherOver8cm, counts)],
    [1, 'Model gap', percent(counts.missing, counts)],
    [0, 'No depth', `${counts.noDepth.toLocaleString('en-US')} px`],
  ] as const
  for (const [i, [k, key, value]] of legend.entries()) {
    const x = left + (i * (width - left * 2)) / legend.length
    marks.push({ kind: 'dot', at: [x + 6, base + 81], radius: 6, fill: colours[k] })
    label(x + 22, base + 87, key, 17, faint)
    label(x + 22, base + 119, value, 22, ink, true)
  }
  label(
    left,
    base + 162,
    'Frame percentages include gaps and exclude pixels without depth. Use independent measurements for fit.',
    18,
    faint,
  )
  const drawing: Drawing = { width, height, marks, background }
  return { raster: { width, height, rgba }, drawing }
}
