import { type PerspectiveCamera, project } from './camera.ts'
import { type Frame, observations, type Scan, transform, type XYZ } from './capture.ts'
import { bestReading, type Doorway, floorOf, type Home, type Part, walkedCrossings } from './home.ts'
import { cameraPose, isPose } from './walkframes.ts'

type DoorPhoto = {
  from: string
  to: string
  lookCloser: { room: string; frame: number }
  crossedAtFrame: number
  pathOffsetMetres?: number
  sampleTopMetres?: number
}

export type Approach = DoorPhoto & { reverse?: DoorPhoto }

type Picked = { score: number; photo: DoorPhoto }

type Crossing = ReturnType<typeof walkedCrossings>[number]
type Shot = Crossing['before'][number]
type Visit = (room: string, use: (scan: Scan) => Promise<void>) => Promise<void>

function frameOf({ pose, width, height, imageWidth, imageHeight, intrinsics }: Frame): PerspectiveCamera {
  const [fx, fy, cx, cy] = intrinsics
  const x = width / imageWidth,
    y = height / imageHeight
  return {
    kind: 'perspective',
    pose: cameraPose(pose),
    width,
    height,
    intrinsics: [fx * x, fy * y, cx * x, cy * y],
    near: 0.3,
    far: 5,
  }
}

function framing(scan: Scan, crossing: Crossing, shot: Shot, row: XYZ[]) {
  const { frame, across, distance } = shot
  const f = scan.frames[frame]
  if (!f.jpegBytes || !isPose(f) || scan.frames[crossing.crossedAtFrame].time - f.time > 14) return null
  if (distance < 0.72 || distance > 3.6 || across < 0.55 * distance) return null
  const camera = frameOf(f)
  const [[a, , b], , centre, , [u, , v]] = row
  const dx = u - a,
    dz = v - b
  const sx = camera.pose[8],
    sz = camera.pose[10]
  if (!(Math.abs(sx * dz - sz * dx) > 0.5 * Math.hypot(sx, sz) * Math.hypot(dx, dz))) return null
  const { width, height } = f
  const [x, y, z] = centre
  const middle = project(camera, centre)
  const low = project(camera, [x, y - 0.55, z])
  const high = project(camera, [x, y + 0.55, z])
  if (!middle?.inside || !low || !high) return null
  const offset = Math.hypot(middle.x / width - 0.5, middle.y / height - 0.5)
  const size = Math.hypot((high.x - low.x) / width, (high.y - low.y) / height)
  if (offset > 0.35 || size < 0.2 || size > 0.97) return null
  const score = across / distance - 2 * offset - Math.abs(size - 0.43)
  return { frame, camera, across, score }
}

async function support(
  scan: Scan,
  { frame, camera, across }: NonNullable<ReturnType<typeof framing>>,
  grid: XYZ[][],
  middle?: XYZ[],
) {
  const { depth, confidence } = await observations(scan, scan.frames[frame], false)
  const sample = (point: XYZ) => {
    const p = project(camera, point)
    if (!p?.inside) return
    const at = Math.round(p.y) * camera.width + Math.round(p.x)
    if (confidence[at] !== 1 && confidence[at] !== 2) return
    const d = depth.getFloat32(4 * at, true)
    if (!(d > 0 && Number.isFinite(d))) return
    return { at, beyond: (d / p.depth - 1) * across }
  }
  let rows = 0,
    past = 0,
    deep = 0,
    centre = 0
  const pixels = new Set<number>()
  for (const row of grid) {
    let clear = 0
    for (const [column, point] of row.entries()) {
      const hit = sample(point)
      if (!hit || pixels.has(hit.at)) continue
      const { at, beyond } = hit
      pixels.add(at)
      if (beyond > 0.5) deep++
      if (beyond > 0.22) {
        clear++
        if (column === 2) centre++
      } else if (column === 2 && beyond < 0.1) return 0
    }
    if (clear >= 3) rows++
    past += clear
  }
  if (rows < 4 || past < 18 || deep < 12 || centre < 3) return 0
  if (middle) {
    const visible = new Set<number>()
    for (const p of middle) {
      const hit = sample(p)
      if (!hit) continue
      if (hit.beyond < 0.1) return 0
      if (hit.beyond > 0.22) visible.add(hit.at)
    }
    if (visible.size < 3) return 0
  }
  return past
}

async function choose(scan: Scan, part: Part, crossing: Crossing, alongPath = false) {
  const { door, before, crossedAtFrame, from, to } = crossing
  let earliest = crossing.arrivedAtFrame
  while (earliest > before[before.length - 1].frame) {
    const f = scan.frames[earliest]
    if (!isPose(f) || f.time - scan.frames[earliest - 1].time > Math.max(1, 3 / scan.info.hz)) break
    earliest--
  }
  if (earliest >= crossedAtFrame) return
  const [[x, z], [u, v]] = bestReading(door).ends
  const ground = floorOf(part)
  const width = Math.hypot(u - x, v - z)
  const limit = Math.min(0.2, 0.15 / width)
  const shift = alongPath ? Math.max(-limit, Math.min(limit, crossing.position - 0.5)) : 0
  const offset = Math.abs(shift) * width
  if (alongPath && (width < 0.45 || offset < 0.045)) return
  const heights = [0.55, 0.85, 1.1, 1.4, 1.65]
  const at = (h: number, t: number) => transform(part.into, x + (u - x) * t, ground + h, z + (v - z) * t)
  const row = (h: number) => [0.3, 0.4, 0.5, 0.6, 0.7].map((t) => at(h, t + shift))
  const grid = heights.map(row)
  const middle = alongPath ? heights.map((h) => at(h, 0.5)) : undefined
  const frames = before
    .flatMap((shot) => {
      if (shot.frame < earliest) return []
      const candidate = framing(scan, crossing, shot, grid[2])
      return candidate ? [candidate] : []
    })
    .sort((a, b) => b.score - a.score)
  let best: Picked | undefined
  for (const candidate of frames.slice(0, 8)) {
    if (best && candidate.score + 1 <= best.score) break
    const visible = (p: XYZ) => project(candidate.camera, p)?.inside
    const cropped = !grid[4].some(visible) && grid[3].every(visible)
    const samples = cropped ? [grid[0], grid[1], grid[2], row(1.25), grid[3]] : grid
    const past = await support(scan, candidate, samples, middle)
    const score = candidate.score + past / 25 - Math.abs(shift)
    if (!past || (best && score <= best.score)) continue
    const lookCloser = { room: part.recordingId, frame: candidate.frame }
    const photo: DoorPhoto = { from, to, lookCloser, crossedAtFrame }
    if (cropped) photo.sampleTopMetres = 1.4
    if (alongPath) photo.pathOffsetMetres = +offset.toFixed(3)
    best = { score, photo }
  }
  return best
}

export async function approachPhotos(home: Home, visit: Visit) {
  const views: (Picked & { door: Doorway })[] = []
  for (const group of home.groups)
    for (const storey of group.storeys)
      for (const part of storey.parts) {
        const crossings = walkedCrossings(storey, part)
        if (!crossings.length) continue
        await visit(part.recordingId, async (scan) => {
          for (const crossing of crossings) {
            const best = (await choose(scan, part, crossing)) ?? (await choose(scan, part, crossing, true))
            if (best) views.push({ ...best, door: crossing.door })
          }
        })
      }
  const photos = new Map<Doorway, Approach>()
  const used = new Set<string>()
  for (const { door, photo } of views.sort((a, b) => b.score - a.score)) {
    const other = photos.get(door)
    if (other && (other.reverse || other.from !== photo.to || other.to !== photo.from)) continue
    const key = `${photo.lookCloser.room}:${photo.lookCloser.frame}`
    if (used.has(key)) continue
    used.add(key)
    photos.set(door, other ? { ...other, reverse: photo } : photo)
  }
  return photos
}
