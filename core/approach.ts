import { type PerspectiveCamera, project } from './camera.ts'
import { type Frame, observations, type Scan, transform, type XYZ } from './capture.ts'
import { bestReading, type Doorway, floorOf, type Home, type Part, walkedCrossings } from './home.ts'
import { cameraPose, isPose } from './walkframes.ts'

export type Approach = {
  from: string
  to: string
  lookCloser: { room: string; frame: number }
  crossedAtFrame: number
}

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

function framing(scan: Scan, crossing: Crossing, shot: Shot, centre: XYZ) {
  const { frame, across, distance } = shot
  const f = scan.frames[frame]
  if (!f.jpegBytes || !isPose(f) || scan.frames[crossing.crossedAtFrame].time - f.time > 14) return null
  if (distance < 0.72 || distance > 3.6 || across < 0.55 * distance) return null
  const camera = frameOf(f)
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
) {
  const { depth, confidence } = await observations(scan, scan.frames[frame], false)
  let rows = 0,
    past = 0,
    deep = 0,
    centre = 0
  const pixels = new Set<number>()
  for (const row of grid) {
    let clear = 0
    for (const [column, point] of row.entries()) {
      const p = project(camera, point)
      if (!p?.inside) continue
      const at = Math.round(p.y) * camera.width + Math.round(p.x)
      if ((confidence[at] !== 1 && confidence[at] !== 2) || pixels.has(at)) continue
      pixels.add(at)
      const d = depth.getFloat32(4 * at, true)
      if (!(d > 0 && Number.isFinite(d))) continue
      const beyond = (d / p.depth - 1) * across
      if (beyond > 0.5) deep++
      if (beyond > 0.22) {
        clear++
        if (column === 2) centre++
      } else if (column === 2 && beyond < 0.1) return 0
    }
    if (clear >= 3) rows++
    past += clear
  }
  return rows >= 4 && past >= 18 && deep >= 12 && centre >= 3 ? past : 0
}

async function choose(scan: Scan, part: Part, crossing: Crossing) {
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
  const grid = [0.55, 0.85, 1.1, 1.4, 1.65].map((h) =>
    [0.3, 0.4, 0.5, 0.6, 0.7].map((t) => transform(part.into, x + (u - x) * t, ground + h, z + (v - z) * t)),
  )
  const frames = before
    .flatMap((shot) => {
      if (shot.frame < earliest) return []
      const candidate = framing(scan, crossing, shot, grid[2][2])
      return candidate ? [candidate] : []
    })
    .sort((a, b) => b.score - a.score)
  let best: { score: number; photo: Approach } | undefined
  for (const candidate of frames.slice(0, 8)) {
    if (best && candidate.score + 1 <= best.score) break
    const past = await support(scan, candidate, grid)
    const score = candidate.score + past / 25
    if (!past || (best && score <= best.score)) continue
    const lookCloser = { room: part.recordingId, frame: candidate.frame }
    best = { score, photo: { from, to, lookCloser, crossedAtFrame } }
  }
  return best
}

export async function approachPhotos(home: Home, visit: Visit) {
  const photos = new Map<Doorway, Approach>()
  const scores = new Map<Doorway, number>()
  for (const group of home.groups)
    for (const storey of group.storeys)
      for (const part of storey.parts) {
        const crossings = walkedCrossings(storey, part)
        if (!crossings.length) continue
        await visit(part.recordingId, async (scan) => {
          for (const crossing of crossings) {
            const best = await choose(scan, part, crossing)
            if (!best || best.score <= (scores.get(crossing.door) ?? -Infinity)) continue
            scores.set(crossing.door, best.score)
            photos.set(crossing.door, best.photo)
          }
        })
      }
  return photos
}
