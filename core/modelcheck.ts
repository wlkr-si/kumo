import { type PerspectiveCamera, placeAt } from './camera.ts'
import type { Scan } from './capture.ts'
import { depthRenderer } from './checkmesh.ts'
import { depthObservation } from './homeframe.ts'
import type { Model } from './readmodel.ts'
import { Refusal } from './recording.ts'
import { type CheckRequest, type ReservedView, reservedViews } from './reserved.ts'
import { type Pixel, toStored, toUpright, uprightSize, uprightTurn } from './upright.ts'
import { cameraPose, depthFrame } from './walkframes.ts'

const limits = { closeMetres: 0.03, largeMetres: 0.08, edgeMetres: 0.09 }
const groups = [
  'noDepth',
  'missing',
  'nearerOver8cm',
  'between3and8cm',
  'within3cm',
  'fartherOver8cm',
] as const
const empty = () => ({
  checked: 0,
  noDepth: 0,
  missing: 0,
  nearerOver8cm: 0,
  between3and8cm: 0,
  within3cm: 0,
  fartherOver8cm: 0,
})
export type DepthCounts = ReturnType<typeof empty>

function add(total: DepthCounts, value: DepthCounts) {
  for (const k of groups) total[k] += value[k]
  total.checked += value.checked
}

export function over8cm(v: DepthCounts) {
  return v.nearerOver8cm + v.fartherOver8cm
}

function difference(observed: number, rendered: number) {
  if (!(observed > 0)) return 0
  if (!Number.isFinite(rendered)) return 1
  const d = rendered - observed
  if (d < -limits.largeMetres) return 2
  if (d > limits.largeMetres) return 5
  return Math.abs(d) <= limits.closeMetres ? 4 : 3
}

function assess(observed: Float32Array, rendered: Float32Array, width: number) {
  const labels = new Uint8Array(observed.length)
  const edge = new Uint8Array(labels.length)
  const bins = new Uint32Array(groups.length)
  const border = new Uint32Array(groups.length)
  for (let i = 0; i < observed.length; i++) {
    const d = observed[i]
    const k = difference(d, rendered[i])
    labels[i] = k
    bins[k]++
    if (!d) continue
    if (i % width && observed[i - 1] && Math.abs(observed[i - 1] - d) > limits.edgeMetres)
      edge[i] = edge[i - 1] = 1
    if (i >= width && observed[i - width] && Math.abs(observed[i - width] - d) > limits.edgeMetres)
      edge[i] = edge[i - width] = 1
  }
  for (let i = 0; i < labels.length; i++) if (edge[i]) border[labels[i]]++
  const count = (bins: Uint32Array) => {
    const out = empty()
    for (const [i, k] of groups.entries()) {
      out[k] = bins[i]
      if (i) out.checked += bins[i]
    }
    return out
  }
  return { labels, edge, counts: count(bins), edges: count(border) }
}

async function checkFrame(view: ReservedView, scan: Scan, render: ReturnType<typeof depthRenderer>) {
  const { recordingId, frame, time, pose } = view
  const input = scan.frames[frame]
  const step = Math.ceil(Math.max(input.width, input.height) / 320)
  const { width, height, depth, lens } = await depthFrame(scan, frame, { held: true, step, colour: false })
  const camera: PerspectiveCamera = {
    kind: 'perspective',
    width,
    height,
    pose,
    intrinsics: lens,
    near: 0.02,
    far: 100,
  }
  const { depth: rendered, point } = render(camera)
  const { labels, edge, counts, edges } = assess(depth, rendered, width)
  return {
    camera,
    depth,
    rendered,
    point,
    labels,
    edge,
    step,
    row: { recordingId, frame, time, counts, edges },
  }
}

type FrameResult = Awaited<ReturnType<typeof checkFrame>>
type Row = FrameResult['row']

function priority({ counts }: Row) {
  return (over8cm(counts) + counts.missing) / Math.max(1, counts.checked)
}

function exampleScore(row: Row) {
  const density = row.counts.checked / (row.counts.checked + row.counts.noDepth)
  return priority(row) * Math.min(1, density * 4)
}

function markIndex({ labels, camera: { width, height } }: FrameResult) {
  const extent = 6
  const sums = new Uint32Array((width + 1) * (height + 1))
  const stride = width + 1
  for (let y = 0; y < height; y++) {
    let sum = 0
    for (let x = 0; x < width; x++) {
      const value = labels[y * width + x]
      if (value === 1 || value === 2 || value === 5) sum++
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + sum
    }
  }
  let best = -Infinity,
    at = 0
  for (let i = 0; i < labels.length; i++) {
    const k = labels[i]
    if (!k) continue
    const x = i % width,
      y = Math.floor(i / width)
    const l = Math.max(0, x - extent),
      t = Math.max(0, y - extent) * stride
    const r = Math.min(width, x + extent + 1),
      b = Math.min(height, y + extent + 1) * stride
    const issues = sums[b + r] - sums[t + r] - sums[b + l] + sums[t + l]
    const score =
      (k === 4 ? 0 : k === 3 ? 1 : 2) * 200 + issues - ((x / width - 0.5) ** 2 + (y / height - 0.5) ** 2)
    if (score > best) {
      best = score
      at = i
    }
  }
  return at
}

function observation(scan: Scan, frameResult: FrameResult, refined: boolean, pixel?: Pixel) {
  const {
    row: { recordingId, frame },
    camera,
    step,
    depth,
    rendered,
    edge,
    labels,
  } = frameResult
  const raw = scan.frames[frame]
  const turn = uprightTurn(scan, frame)
  const size = uprightSize(raw, turn)
  function sampleAt(p: Pixel) {
    if (p.some((x, i) => !Number.isSafeInteger(x) || x < 0 || x >= size[i]))
      throw new Refusal('outside_image', 'Choose a pixel inside the upright source photo.', 'request', {
        size,
        recordingId,
        frame,
      })
    const [px, py] = toStored(raw, turn, p)
    const u = Math.min(camera.width - 1, Math.round((px * raw.width) / (raw.imageWidth * step)))
    const v = Math.min(camera.height - 1, Math.round((py * raw.height) / (raw.imageHeight * step)))
    return v * camera.width + u
  }
  const at = pixel ? sampleAt(pixel) : markIndex(frameResult)
  const x = at % camera.width,
    y = Math.floor(at / camera.width)
  const value = depth[at]
  const photoPixel = toUpright(raw, turn, [
    Math.min(raw.imageWidth - 1, Math.round((x * step * raw.imageWidth) / raw.width)),
    Math.min(raw.imageHeight - 1, Math.round((y * step * raw.imageHeight) / raw.height)),
  ])
  const measured = !value
    ? null
    : depthObservation(
        recordingId,
        {
          ...raw,
          index: frame,
          step,
          pose: cameraPose(raw.pose),
          lens: camera.intrinsics,
          turn,
        },
        x,
        y,
        value,
        placeAt(camera, x, y, value),
        { group: 1, view: null, placement: refined ? 'refined' : 'home' },
      )
  const hit = Number.isFinite(rendered[at])
  return {
    turn,
    sample: {
      column: x,
      row: y,
      category: groups[labels[at]],
      atDepthEdge: !!edge[at],
      photoPixel,
      photoSize: size,
      requestedPixel: pixel,
      measured,
      model: frameResult.point(at),
      modelDepthMetres: hit ? rendered[at] : null,
      modelPosition: hit ? placeAt(camera, x, y, rendered[at]) : null,
      modelMinusMeasuredMetres: hit && value ? rendered[at] - value : null,
    },
  }
}

function totals(rows: Row[]) {
  const counts = empty(),
    edges = empty()
  for (const row of rows) {
    add(counts, row.counts)
    add(edges, row.edges)
  }
  return { frames: rows.length, counts, edges }
}

export async function checkSurface(model: Model, scans: Map<string, Scan>, request: CheckRequest) {
  const { info } = model
  const selected = await reservedViews(info, scans, request)
  const render = depthRenderer(model)
  const rows: Row[] = []
  let best: FrameResult | undefined
  for (const view of selected.views) {
    const frame = await checkFrame(view, scans.get(view.recordingId) as Scan, render)
    rows.push(frame.row)
    if (frame.row.counts.checked && (!best || exampleScore(frame.row) > exampleScore(best.row))) best = frame
  }
  if (!best)
    throw new Refusal(
      'no_check_depth',
      'No reliable depth was recorded in these views. Choose another reserved frame or a different recording.',
      'unavailable',
      totals(rows),
    )
  const sources = info.sources.map(({ recordingId, sha256, reserved }) => {
    const checked = rows.filter((r) => r.recordingId === recordingId)
    return {
      recordingId,
      sha256,
      available: reserved.length,
      ...totals(checked),
      checkedFrames: checked.map((r) => r.frame),
      examples: checked
        .filter((r) => r.counts.checked)
        .sort((a, b) => exampleScore(b) - exampleScore(a))
        .slice(0, 3),
    }
  })
  const scan = scans.get(best.row.recordingId) as Scan
  const refined = info.refinement.applied
  const { turn, sample } = observation(scan, best, refined, request.pixel)
  const result = {
    kind: 'home-model-check' as const,
    version: 1,
    modelId: info.id,
    method: request.at !== undefined ? (selected.near ? 'nearby' : 'frame') : request.all ? 'all' : 'sample',
    available: selected.available,
    ...totals(rows),
    sources,
    refined,
    limits,
    shown: { ...best.row, near: selected.near, camera: best.camera, turn, step: best.step, sample },
    notes: [
      'This compares the exported surface with reserved depth using poses from the same recordings. Use independent measurements for fit.',
      'All reliable depth samples count, including gaps. A missing surface cannot establish clearance. Pixels without reliable depth are excluded.',
      'Edge counts are a subset of checked samples with a neighbouring depth jump over 9 cm. Direction is relative to the camera.',
      'The picture highlights one checked frame. Examples favour large differences and gaps in views with enough valid depth.',
    ],
  }
  const { point: _, ...frame } = best
  return { result, frame, rows, scan }
}

export type ModelCheck = Awaited<ReturnType<typeof checkSurface>>
