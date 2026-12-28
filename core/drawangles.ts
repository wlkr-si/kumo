import type { Angles } from './angles.ts'
import type { Drawing, Mark } from './drawing.ts'
import { ink } from './drawplan.ts'
import { Refusal } from './recording.ts'
import type { Photograph } from './strand.ts'
import { toStored, type Pixel } from './upright.ts'

type Location = Angles['original']
type Raster = { width: number; height: number; rgba: Uint8Array }

function crop(
  raster: Raster,
  location: Location,
  picture: Photograph,
  left: number,
  top: number,
  side: number,
) {
  const {
    turn,
    size,
    pixel,
    lookCloser: {
      zoom: [x, y, right],
    },
  } = location
  const { width, height, rgb } = picture
  if (width !== (turn % 180 ? size[1] : size[0]) || height !== (turn % 180 ? size[0] : size[1]))
    throw new Refusal(
      'image_size_mismatch',
      'A photo does not match its camera calibration. Choose another frame.',
      'invalid',
    )
  const f = { imageWidth: width, imageHeight: height }
  const scale = (right - x + 1) / side
  for (let j = 0; j < side; j++) {
    let dest = ((top + j) * raster.width + left) * 4
    for (let i = 0; i < side; i++) {
      const [a, b] = toStored(f, turn, [x + (i + 0.5) * scale - 0.5, y + (j + 0.5) * scale - 0.5])
      const u = Math.max(0, Math.min(width - 1, a)),
        v = Math.max(0, Math.min(height - 1, b))
      const col = Math.floor(u),
        row = Math.floor(v),
        dx = u - col,
        dy = v - row
      const p = (row * width + col) * 3,
        q = p + (col + 1 < width ? 3 : 0),
        next = row + 1 < height ? 3 * width : 0
      for (let k = 0; k < 3; k++) {
        const hi = rgb[p + k] * (1 - dx) + rgb[q + k] * dx
        const lo = rgb[p + next + k] * (1 - dx) + rgb[q + next + k] * dx
        raster.rgba[dest++] = Math.round(hi * (1 - dy) + lo * dy)
      }
      dest++
    }
  }
  return [left + (pixel.x - x + 0.5) / scale, top + (pixel.y - y + 0.5) / scale] as Pixel
}

function ring(marks: Mark[], [x, y]: Pixel, colour: string) {
  const points: Pixel[] = Array.from({ length: 49 }, (_, i) => [
    x + 21 * Math.cos((i * Math.PI) / 24),
    y + 21 * Math.sin((i * Math.PI) / 24),
  ])
  for (const [stroke, width] of [
    [ink.wall, 7],
    [colour, 3],
  ] as const)
    marks.push({ kind: 'line', points, stroke, width, round: true })
}

export async function drawAngles(result: Angles, read: (p: Location) => Promise<Photograph>) {
  const { original, views } = result
  const columns = views.length === 2 ? 3 : 2,
    rows = views.length === 3 ? 2 : 1
  const side = columns === 3 ? 424 : 520
  const width = columns * (side + 26) + 26,
    height = 104 + rows * (side + 98) + 46
  const rgba = new Uint8Array(width * height * 4)
  new Uint32Array(rgba.buffer).fill(0xfff7fafb)
  const raster = { width, height, rgba }
  const marks: Mark[] = []
  function label(x: number, y: number, text: string, size: number, color = ink.text, bold = false) {
    marks.push({ kind: 'text', at: [x, y], text, size, color, bold })
  }
  const different = original.recordingId !== result.searchRecordingId
  label(26, 39, 'Other camera angles', 32, ink.text, true)
  label(
    26,
    77,
    views.length
      ? different
        ? 'Starting picture and possible views from the other recording'
        : 'Possible views from the same recording'
      : 'No other view passed the comparison.',
    21,
    ink.quiet,
  )
  for (const [i, location] of [original, ...views].entries()) {
    const x = 26 + (i % columns) * (side + 26),
      y = 104 + Math.floor(i / columns) * (side + 98)
    const centre = crop(raster, location, await read(location), x, y, side)
    const view = views[i - 1]
    const uncertain = view?.tentative
    ring(marks, centre, !view ? '#fff7e3' : uncertain ? '#ffb976' : '#99fbd4')
    label(
      x,
      y + side + 30,
      `${i ? `View ${i}` : 'Start'}  ·  Frame ${location.pixel.frame}  ·  ${location.time.toFixed(1)} s`,
      21,
      ink.text,
      true,
    )
    label(
      x,
      y + side + 60,
      view
        ? `${view.scale.toFixed(2)}× scale  ·  ${uncertain ? 'Check the match' : `${view.match.support.length} supporting frames`}`
        : `Picked at ${location.pixel.x}, ${location.pixel.y}`,
      19,
      uncertain ? ink.inferred : ink.measure,
    )
  }
  if (!views.length) {
    const x = side + 65
    label(x, 293, 'Try a different starting point', 25, ink.text, true)
    label(x, 339, 'Choose a corner or mark with visible depth.', 20)
    label(x, 373, 'A hidden or plain surface may not match.', 20)
    label(x, 407, 'This does not show that an object is gone.', 20)
  }
  label(
    26,
    height - 32,
    result.ray.shifted
      ? 'Depth readings disagree here. The alternate depth guides this search only.'
      : 'Compare the marked areas in the photos before using a view. Scale describes image sampling.',
    19,
    ink.quiet,
  )
  const drawing: Drawing = { width, height, background: ink.paper, marks }
  return { raster, drawing }
}
