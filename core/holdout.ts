import { type PerspectiveCamera, placeAt, project } from './camera.ts'
import type { Scan } from './capture.ts'
import { checkFrameDepth, depthCell, jump, ratedDepth } from './depthcheck.ts'
import { modelFrames } from './model.ts'
import { Refusal } from './recording.ts'
import type { PickAt } from './size.ts'
import type { Pixel } from './upright.ts'
import { type ColourFrame, cameraPose, isPose, worldPoint } from './walkframes.ts'

type Reading = {
  frame: number
  time: number
  pixel: Pixel
  depthMetres: number
  projectedDepthMetres: number
  offsetCells: number
}

export function closest(
  frame: ColourFrame,
  camera: PerspectiveCamera,
  column: number,
  row: number,
  step: number,
  time: number,
) {
  let nearest = 1.5 ** 2
  let hit: Reading | undefined
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      if (!frame.depth[y * frame.width + x]) continue
      const p = project(camera, worldPoint(frame, x, y))
      if (!p?.inside) continue
      const d = (p.x - column) ** 2 + (p.y - row) ** 2
      if (d >= nearest) continue
      nearest = d
      hit = {
        frame: frame.index,
        time,
        pixel: [x * step, y * step],
        depthMetres: frame.depth[y * frame.width + x],
        projectedDepthMetres: p.depth,
        offsetCells: Math.sqrt(d),
      }
    }
  }
  return hit
}

export function centreFrom({
  camera,
  column,
  row,
  rays,
}: {
  camera: PerspectiveCamera
  column: number
  row: number
  rays: Reading[]
}) {
  if (rays.length < 3)
    throw new Refusal(
      'few_views',
      'Fewer than three consistent nearby views see this ray. Choose a point with more overlap or omit the hold-out check.',
      'unavailable',
      { otherFrames: rays.map((r) => r.frame) },
    )
  const sorted = rays.map((r) => r.projectedDepthMetres).sort((a, b) => a - b)
  return placeAt(camera, column, row, sorted[Math.floor(sorted.length / 2)])
}

export async function heldRegion(
  scan: Scan,
  pixel: PickAt,
  stored: Pixel,
  range: { first: number; last: number },
) {
  const at = pixel.frame,
    raw = scan.frames[at]
  const check = await checkFrameDepth(scan, at)
  const { camera, step, depth } = check
  const [column, row] = depthCell(raw, camera, step, stored)
  const i = row * camera.width + column
  const reading = depth[i]
  if (!reading)
    throw new Refusal(
      'no_check_depth',
      'No reliable depth at this exact sample. Choose a marked point with recorded depth.',
      'unavailable',
    )
  const reserved = new Set(modelFrames(scan).reserved)
  const candidates: number[] = []
  for (let j = range.first; j <= range.last; j++)
    if (j !== at && !reserved.has(j) && isPose(scan.frames[j])) candidates.push(j)
  const elapsed = (j: number) => Math.abs(scan.frames[j].time - raw.time)
  candidates.sort((a, b) => elapsed(a) - elapsed(b) || a - b)
  const frames: ColourFrame[] = [],
    rays: Reading[] = []
  const sourceLevels = new Map<number, number>()
  for (const index of candidates.slice(0, 32)) {
    const { view: f, levels, step: stride } = await ratedDepth(scan, index, false)
    f.pose = cameraPose(f.pose)
    frames.push(f)
    if (rays.length < 9) {
      const source = scan.frames[index]
      const hit = closest(f, camera, column, row, stride, source.time)
      if (hit) {
        rays.push(hit)
        sourceLevels.set(index, levels[(hit.pixel[1] * f.width + hit.pixel[0]) / stride])
      }
    }
  }
  const reference = { ...check, column, row, rays, sourceLevels, reserved }
  const centre = centreFrom(reference)
  const edge =
    (column > 0 && jump(reading, depth[i - 1])) ||
    (column + 1 < camera.width && jump(reading, depth[i + 1])) ||
    (row > 0 && jump(reading, depth[i - camera.width])) ||
    (row + 1 < camera.height && jump(reading, depth[i + camera.width]))
  const level = check.levels[i]
  const anchor = {
    ...pixel,
    stored,
    time: raw.time,
    depth: reading,
    world: placeAt(camera, column, row, reading),
    level,
    edge,
    weak: false,
  }
  return {
    frames: frames.sort((a, b) => a.index - b.index),
    centre,
    anchor,
    reference,
  }
}
