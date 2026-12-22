import type { Frame } from './capture.ts'
import { type OpenedScan, sampleReference } from './recording.ts'
import { Refusal, selectTime } from './select.ts'
import { depthToStored, type Pixel, toStored, toUpright, uprightSize, uprightTurn } from './upright.ts'

export type PictureBox = [number, number, number, number]
export type PicturePoint = { x: number; y: number; name: string }
export type PicturePanel = {
  offset: number
  bytes: number
  turn: ReturnType<typeof uprightTurn>
  crop?: PictureBox
  scale?: number
  label?: string
  grid?: boolean
  boxes?: PictureBox[]
  points?: PicturePoint[]
  lines?: PictureBox[]
}
export type PictureSpec = {
  input: string
  out?: string
  columns: number
  panelWidth: number
  panels: PicturePanel[]
}

export type PictureOptions = {
  frame?: string
  time?: string
  box?: string
  zoom?: string
  a?: string
  b?: string
  grid?: boolean
}

type PictureReference = {
  recordingId: string
  sampleId: string
  frame: number
  time: number
  region: PictureBox | null
  points: PicturePoint[]
  zoom?: PictureBox
  grid?: boolean
}

function invalid(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function malformed(message: string): never {
  throw new Refusal('invalid_reference', message, 'request')
}

function tuple(text: string, length: number, flag: string) {
  const fields = text.split(',')
  const values = fields.map(Number)
  if (
    fields.length !== length ||
    !fields.every((field) => /^-?\d+$/.test(field.trim())) ||
    !values.every(Number.isSafeInteger)
  )
    invalid(`Give ${flag} as ${length} comma-separated whole numbers.`)
  return values
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pixelField(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function boxField(value: unknown): value is PictureBox {
  return Array.isArray(value) && value.length === 4 && value.every(pixelField)
}

function readReference(value: unknown): PictureReference {
  const ref = record(value) && Object.hasOwn(value, 'reference') ? value.reference : value
  if (!record(ref)) malformed('Give a picture reference object or a picture result containing one.')
  const { recordingId, sampleId, frame, time, region, points, zoom, grid } = ref
  if (
    typeof recordingId !== 'string' ||
    !/^kumo1-[0-9a-f]{64}$/.test(recordingId) ||
    typeof sampleId !== 'string' ||
    !/^kumo1-[0-9a-f]{64}\/image\/(0|[1-9]\d*)$/.test(sampleId) ||
    !pixelField(frame) ||
    frame < 0 ||
    typeof time !== 'number' ||
    !Number.isFinite(time) ||
    time < 0 ||
    (region !== null && !boxField(region)) ||
    (zoom !== undefined && !boxField(zoom)) ||
    (grid !== undefined && typeof grid !== 'boolean') ||
    !Array.isArray(points)
  )
    malformed(
      'Check recordingId, sampleId, frame, time, region, points, zoom and grid in the picture reference.',
    )
  if (
    points.length > 2 ||
    !points.every(
      (point) =>
        record(point) &&
        pixelField(point.x) &&
        pixelField(point.y) &&
        (point.name === 'A' || point.name === 'B'),
    ) ||
    new Set(points.map((point) => point.name)).size !== points.length
  )
    malformed('Reference points must have whole stored x and y coordinates and unique A or B names.')
  return { recordingId, sampleId, frame, time, region, points, zoom, grid }
}

function checkPixel([x, y]: Pixel, [width, height]: Pixel, name: string) {
  if (x < 0 || y < 0 || x >= width || y >= height)
    throw new Refusal(
      'outside_image',
      `${name} is outside the ${width} × ${height} image. Choose coordinates inside the picture.`,
      'request',
    )
}

function checkBox(box: PictureBox | null, size: Pixel, name: string) {
  if (!box) return
  const [x0, y0, x1, y1] = box
  checkPixel([x0, y0], size, name)
  checkPixel([x1, y1], size, name)
  if (x0 >= x1 || y0 >= y1)
    throw new Refusal('empty_box', `${name} needs top-left and bottom-right pixels in that order.`, 'request')
}

function transformBox(box: PictureBox, convert: (pixel: Pixel) => Pixel): PictureBox {
  const [x0, y0] = convert([box[0], box[1]])
  const [x1, y1] = convert([box[2], box[3]])
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
}

function checkZoom(zoom: PictureBox, box: PictureBox | null, points: PicturePoint[]) {
  const [left, top, right, bottom] = zoom
  const inside = (x: number, y: number) => x >= left && x <= right && y >= top && y <= bottom
  const hidden = points.find(({ x, y }) => !inside(x, y))
  const subject = hidden
    ? `Point ${hidden.name}`
    : box && (!inside(box[0], box[1]) || !inside(box[2], box[3]))
      ? 'The box'
      : null
  if (subject)
    throw new Refusal(
      'outside_zoom',
      `${subject} is outside the zoom. Enlarge the crop to include all marks.`,
      'request',
    )
}

function frameIndex(opened: OpenedScan, options: PictureOptions, picks: number[][]) {
  const { frame, time } = options
  if (frame !== undefined && time !== undefined) invalid('Choose either --frame N or --time S.')
  let index = picks[0]?.[0]
  if (frame !== undefined) {
    if (!/^\d+$/.test(frame) || !Number.isSafeInteger(Number(frame)))
      invalid('Give --frame as a non-negative whole number.')
    index = Number(frame)
  }
  if (time !== undefined) {
    if (!Number.isFinite(Number(time)) || Number(time) < 0)
      invalid('Give --time as non-negative decimal seconds.')
    index = selectTime(opened.timeline, time).sample.index
  }
  if (index === undefined) invalid('Give --frame N, --time S, or desk points with --a and --b.')
  if (picks.some(([frame]) => frame !== index))
    invalid('The points and selection refer to different frames. Save one picture per frame.')
  return index
}

function storedPoint(f: Frame, [, x, y]: number[], name: string): PicturePoint {
  if (x < 0 || y < 0 || x >= f.width || y >= f.height)
    throw new Refusal(
      'outside_depth_grid',
      `Point ${name} is outside the ${f.width} × ${f.height} depth grid.`,
      'request',
    )
  const [u, v] = depthToStored(f, [x, y])
  return {
    name,
    x: Math.min(f.imageWidth - 1, Math.round(u)),
    y: Math.min(f.imageHeight - 1, Math.round(v)),
  }
}

export function planPicture(opened: OpenedScan, options: PictureOptions, saved?: unknown) {
  const ref = saved === undefined ? undefined : readReference(saved)
  if (ref && ref.recordingId !== opened.recordingId)
    throw new Refusal(
      'wrong_recording',
      'This reference belongs to another recording. Open its original scan.',
      'request',
    )
  const picks = [options.a, options.b].map((value, i) => {
    if (value === undefined) return null
    const point = tuple(value, 3, i === 0 ? '--a' : '--b')
    if (point[0] < 0) invalid('Give each point a non-negative frame index.')
    return point
  })
  const frame =
    ref?.frame ??
    frameIndex(
      opened,
      options,
      picks.filter((pick) => pick !== null),
    )
  const f = opened.index.frames[frame]
  if (!f)
    throw new Refusal('sample_out_of_range', `Image sample ${frame} does not exist in this scan.`, 'request')
  const { recordingId, sampleId } = sampleReference(opened, 'image', frame)
  if (ref && (ref.sampleId !== sampleId || ref.time !== f.time))
    malformed('Reference sampleId, frame and time must identify the same image sample.')
  if (!f.jpegBytes)
    throw new Refusal('missing_image', 'This frame has no stored image. Choose another frame.', 'unavailable')

  const turn = uprightTurn(opened.index, frame)
  const size = uprightSize(f, turn)
  const storedSize: Pixel = [f.imageWidth, f.imageHeight]
  const toOriginal = (pixel: Pixel) => toStored(f, turn, pixel)
  const toPicture = (pixel: Pixel) => toUpright(f, turn, pixel)
  const box = options.box === undefined ? null : (tuple(options.box, 4, '--box') as PictureBox)
  const zoom = options.zoom === undefined ? null : (tuple(options.zoom, 4, '--zoom') as PictureBox)
  checkBox(box, size, '--box')
  checkBox(zoom, size, '--zoom')
  if (ref) {
    checkBox(ref.region, storedSize, 'Reference region')
    checkBox(ref.zoom ?? null, storedSize, 'Reference zoom')
    for (const { x, y, name } of ref.points) checkPixel([x, y], storedSize, `Reference point ${name}`)
  }
  const region = ref ? ref.region : box && transformBox(box, toOriginal)
  const storedZoom = ref ? ref.zoom : zoom ? transformBox(zoom, toOriginal) : undefined
  const points =
    ref?.points ?? picks.flatMap((pick, i) => (pick ? [storedPoint(f, pick, i === 0 ? 'A' : 'B')] : []))
  const grid = ref?.grid ?? options.grid
  const reference: PictureReference = {
    recordingId,
    sampleId,
    frame,
    time: f.time,
    region,
    points,
    ...(storedZoom ? { zoom: storedZoom } : {}),
    ...(grid ? { grid } : {}),
  }
  const displayBox = region && transformBox(region, toPicture)
  const displayZoom = storedZoom && transformBox(storedZoom, toPicture)
  const displayPoints = points.map(({ x, y, name }) => {
    const [u, v] = toPicture([x, y])
    return { x: u, y: v, name }
  })
  if (displayZoom) checkZoom(displayZoom, displayBox, displayPoints)
  const crop: PictureBox | undefined = displayZoom
    ? [
        displayZoom[0],
        displayZoom[1],
        displayZoom[2] - displayZoom[0] + 1,
        displayZoom[3] - displayZoom[1] + 1,
      ]
    : undefined
  const scale = crop ? Math.min(1440 / crop[2], 1920 / crop[3]) : Math.max(1, 1200 / size[0])
  const panelWidth = Math.max(1, Math.round((crop?.[2] ?? size[0]) * scale))
  const panel: PicturePanel = {
    offset: f.offset + f.width * f.height * 9,
    bytes: f.jpegBytes,
    turn,
    crop,
    scale,
    grid,
    boxes: displayBox ? [displayBox] : [],
    points: displayPoints,
  }
  return {
    panelWidth,
    panel,
    result: {
      recordingId,
      frame,
      time: f.time,
      turn,
      uprightSize: size,
      scale,
      cropOrigin: crop ? [crop[0], crop[1]] : [0, 0],
      marks: { box: displayBox, points: displayPoints },
      reference,
    },
  }
}
