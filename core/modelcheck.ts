import { placeAt } from './camera.ts'
import type { Scan } from './capture.ts'
import { depthRenderer } from './checkmesh.ts'
import {
  byConfidence,
  checkFrameDepth,
  checkPatch,
  type DepthCounts,
  depthCell,
  difference,
  empty,
  groups,
  jump,
  limits,
  patchConfidence,
  sensorConfidence,
} from './depthcheck.ts'
import { depthObservation } from './homeframe.ts'
import { checkedFragment } from './modellink.ts'
import type { Model } from './readmodel.ts'
import { Refusal } from './recording.ts'
import type { CameraTrack } from './reframe.ts'
import { type CheckRequest, type ReservedView, reservedViews } from './reserved.ts'
import { type Pixel, toStored, toUpright, uprightSize, uprightTurn } from './upright.ts'
import { cameraPose } from './walkframes.ts'

export type { DepthCounts } from './depthcheck.ts'

function add(total: DepthCounts, value: DepthCounts) {
  for (const k of groups) total[k] += value[k]
  total.checked += value.checked
}

export function over8cm(v: DepthCounts) {
  return v.nearerOver8cm + v.fartherOver8cm
}

const sides = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const

function match(i: number, width: number, a: Float32Array, b: Float32Array) {
  const x = i % width
  const gap = Math.abs(a[i] - b[i])
  let best = Infinity,
    found = -1
  for (let k = 0; k < sides.length; k++) {
    const [dx, dy] = sides[k]
    if (x + dx < 0 || x + dx >= width) continue
    const j = i + dx + dy * width
    if (j < 0 || j >= a.length || !a[j] || !Number.isFinite(b[j])) continue
    const d = Math.abs(a[j] - b[j])
    if (d > limits.largeMetres || gap - d < limits.largeMetres || d >= best) continue
    const u = Math.abs(a[i] - a[j]),
      v = Math.abs(b[i] - b[j])
    if (Math.max(u, v) <= limits.edgeMetres || Math.min(u, v) > limits.closeMetres) continue
    best = d
    found = j
  }
  return found
}

function assess(observed: Float32Array, rendered: Float32Array, width: number, levels: Uint8Array) {
  const labels = new Uint8Array(observed.length)
  const bins = new Uint32Array(groups.length)
  const high = new Uint32Array(groups.length)
  const medium = new Uint32Array(groups.length)
  for (let i = 0; i < observed.length; i++) {
    const k = difference(observed[i], rendered[i])
    labels[i] = k
    bins[k]++
    if (k) {
      if (levels[i] === 2) high[k]++
      else medium[k]++
    }
  }
  const count = (bins: Uint32Array) => {
    const out = empty()
    for (const [i, k] of groups.entries()) {
      out[k] = bins[i]
      if (i) out.checked += bins[i]
    }
    return out
  }
  function borders(values: Float32Array) {
    const edge = new Uint8Array(labels.length)
    const border = new Uint32Array(groups.length)
    for (let i = 0; i < values.length; i++) {
      const d = values[i]
      if (i % width && jump(d, values[i - 1])) edge[i] = edge[i - 1] = 1
      if (i >= width && jump(d, values[i - width])) edge[i] = edge[i - width] = 1
    }
    for (let i = 0; i < labels.length; i++) if (labels[i] && edge[i]) border[labels[i]]++
    return { edge, counts: count(border) }
  }
  const recorded = borders(observed)
  const model = borders(rendered)
  const paired = new Int32Array(labels.length).fill(-1)
  const outlines = { possible: 0, withoutDepthEdge: 0 }
  for (let i = 0; i < labels.length; i++) {
    if ((labels[i] !== 2 && labels[i] !== 5) || !(recorded.edge[i] || model.edge[i])) continue
    paired[i] = match(i, width, observed, rendered)
    if (paired[i] < 0) continue
    outlines.possible++
    if (!recorded.edge[i]) outlines.withoutDepthEdge++
  }
  return {
    labels,
    paired,
    counts: count(bins),
    byConfidence: { high: count(high), medium: count(medium) },
    edges: recorded.counts,
    modelEdges: model.counts,
    outlines,
  }
}

async function checkFrame(
  view: ReservedView,
  scan: Scan,
  render: ReturnType<typeof depthRenderer>['render'],
) {
  const { recordingId, frame, time, pose } = view
  const { camera, step, depth, levels } = await checkFrameDepth(scan, frame, pose)
  const { depth: rendered, point } = render(camera)
  const { labels, paired, ...summary } = assess(depth, rendered, camera.width, levels)
  return {
    camera,
    depth,
    rendered,
    levels,
    point,
    labels,
    paired,
    step,
    row: { recordingId, frame, time, ...summary },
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
    const [u, v] = depthCell(raw, camera, step, toStored(raw, turn, p))
    return v * camera.width + u
  }
  const at = pixel ? sampleAt(pixel) : markIndex(frameResult)
  const x = at % camera.width,
    y = Math.floor(at / camera.width)
  const value = depth[at]
  const photoAt = (column: number, row: number) =>
    toUpright(raw, turn, [
      Math.min(raw.imageWidth - 1, Math.round((column * step * raw.imageWidth) / raw.width)),
      Math.min(raw.imageHeight - 1, Math.round((row * step * raw.imageHeight) / raw.height)),
    ])
  const neighbours = []
  let possibleOutline = null
  for (const [dx, dy] of sides) {
    const column = x + dx,
      row = y + dy
    if (column < 0 || row < 0 || column >= camera.width || row >= camera.height) continue
    const id = row * camera.width + column
    const neighbour = {
      column,
      row,
      photoPixel: photoAt(column, row),
      measuredDepthMetres: depth[id] || null,
      modelDepthMetres: Number.isFinite(rendered[id]) ? rendered[id] : null,
      depthJump: jump(value, depth[id]),
      modelJump: jump(rendered[at], rendered[id]),
    }
    neighbours.push(neighbour)
    if (id === frameResult.paired[at])
      possibleOutline = {
        jump: neighbour.modelJump ? ('model' as const) : ('recording' as const),
        neighbour: { ...neighbour, measuredDepthMetres: depth[id], modelDepthMetres: rendered[id] },
        differenceMetres: Math.abs(depth[id] - rendered[id]),
        explanation:
          'The two rays may hit different surfaces at an outline. The difference cannot establish an offset or clearance.',
      }
  }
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
  const patch = checkPatch(frameResult, rendered, x, y)
  const level = frameResult.levels[at]
  return {
    turn,
    sample: {
      column: x,
      row: y,
      category: groups[labels[at]],
      atDepthEdge: neighbours.some((n) => n.depthJump),
      atModelEdge: neighbours.some((n) => n.modelJump),
      neighbours,
      possibleOutline,
      photoPixel: photoAt(x, y),
      photoSize: size,
      requestedPixel: pixel,
      measured: measured && {
        ...measured,
        level,
        confidence: sensorConfidence(level),
        buildDetail: { ...measured.buildDetail, holdOut: true },
      },
      patch,
      patchByConfidence: patchConfidence(frameResult, rendered, patch),
      model: frameResult.point(at),
      modelDepthMetres: hit ? rendered[at] : null,
      modelPosition: hit ? placeAt(camera, x, y, rendered[at]) : null,
      modelMinusMeasuredMetres: hit && value ? rendered[at] - value : null,
    },
  }
}

function totals(rows: Row[]) {
  const confidence = byConfidence()
  const counts = empty(),
    edges = empty(),
    modelEdges = empty()
  const outlines = { possible: 0, withoutDepthEdge: 0 }
  for (const row of rows) {
    add(counts, row.counts)
    add(confidence.medium, row.byConfidence.medium)
    add(confidence.high, row.byConfidence.high)
    add(edges, row.edges)
    add(modelEdges, row.modelEdges)
    outlines.possible += row.outlines.possible
    outlines.withoutDepthEdge += row.outlines.withoutDepthEdge
  }
  return { frames: rows.length, counts, byConfidence: confidence, edges, modelEdges, outlines }
}

export async function checkSurface(
  model: Model,
  scans: Map<string, Scan>,
  request: CheckRequest,
  saved?: CameraTrack[],
) {
  const { info } = model
  const selected = await reservedViews(info, scans, request, saved)
  const { render, picture } = depthRenderer(model)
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
  const fragment = sample.model ? checkedFragment(info.id, best.camera, sample.column, sample.row) : undefined
  const result = {
    kind: 'home-model-check' as const,
    version: 1,
    modelId: info.id,
    method: request.at !== undefined ? (selected.near ? 'nearby' : 'frame') : request.all ? 'all' : 'sample',
    available: selected.available,
    ...totals(rows),
    sources,
    refined,
    surfaceAdjusted: info.refinement.surface?.applied === true,
    limits,
    shown: {
      ...best.row,
      near: selected.near,
      camera: best.camera,
      turn,
      step: best.step,
      sample: { ...sample, fragment },
    },
    notes: [
      'Use measured.buildDetail with build_detail for a separate reconstruction from nearby frames. Compare the same patch, including gaps, with anchor.patch.',
      'byConfidence splits reliable readings by camera level. Medium is 1 and high is 2. Confidence is a sensor flag. It cannot certify an individual distance.',
      'This compares the exported surface with reserved depth using poses from the same recordings. Use independent measurements for fit.',
      'All reliable depth samples count, including gaps. A missing surface cannot establish clearance. Pixels without reliable depth are excluded.',
      'edges and modelEdges count checked samples next to a depth jump over 9 cm in the recording and the model respectively. They can overlap. Direction is relative to the camera.',
      'outlines.possible counts large differences with a matching neighbour. withoutDepthEdge counts those missed by recorded depth jumps alone. A missing warning cannot rule out an outline.',
      'The picture highlights one checked frame. Examples favour large differences and gaps in views with enough valid depth.',
    ],
  }
  const { point: _, ...frame } = best
  return { result, frame, rows, scan, tracks: selected.tracks, picture }
}

export type ModelCheck = Awaited<ReturnType<typeof checkSurface>>
