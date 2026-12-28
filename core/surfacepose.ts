import type { XYZ } from './capture.ts'
import { solve } from './linear.ts'
import { normalFace, samplePatches } from './overlap.ts'
import { compareTracks, type Refinement, type TrackInput } from './refinement.ts'
import { type CameraTrack, localCamera, type LocalMotion, segmentAt } from './reframe.ts'
import type { DepthFrame } from './walkframes.ts'

type Cell = { centre: XYZ; normal: XYZ; count: number; last: number; views: number }
type Sample = {
  track: CameraTrack
  frame: number
  time: number
  pose: number[]
  points: Float64Array
}

function cellKey([x, y, z]: XYZ, normal: XYZ) {
  const a = Math.floor(x / 0.18),
    b = Math.floor(y / 0.18),
    c = Math.floor(z / 0.18)
  if (!(Math.max(Math.abs(a), Math.abs(b), Math.abs(c)) < 32768)) return null
  return ((a * 65536 + b) * 65536 + c) * 8 + normalFace(...normal)
}

function motion({ track, frame, time, pose, points }: Sample, cells: Cell[]): LocalMotion | null {
  const eye: XYZ = [pose[12], pose[13], pose[14]]
  const matrix = Array.from({ length: 6 }, () => new Array<number>(6).fill(0))
  const rhs = new Array<number>(6).fill(0)
  const row = new Array<number>(6)
  let support = 0
  for (let i = 0; i < points.length; i += 7) {
    const cell = cells[points[i + 6]]
    if (cell.views < 2) continue
    const [u, v, w] = cell.normal
    const a = points[i + 3],
      b = points[i + 4],
      c = points[i + 5]
    if (a * u + b * v + c * w < 0.9) continue
    const x = points[i],
      y = points[i + 1],
      z = points[i + 2]
    const nx = (a + u) * 0.5,
      ny = (b + v) * 0.5,
      nz = (c + w) * 0.5
    const gap = nx * (x - cell.centre[0]) + ny * (y - cell.centre[1]) + nz * (z - cell.centre[2])
    if (Math.abs(gap) > 0.09) continue
    const weight = Math.min(1, (cell.views - 1) / 3) / (1 + (gap / 0.035) ** 2)
    const dx = x - eye[0],
      dy = y - eye[1],
      dz = z - eye[2]
    row[0] = nx
    row[1] = ny
    row[2] = nz
    row[3] = dy * nz - dz * ny
    row[4] = dz * nx - dx * nz
    row[5] = dx * ny - dy * nx
    for (let j = 0; j < 6; j++) {
      const q = weight * row[j]
      rhs[j] -= q * gap
      for (let k = 0; k <= j; k++) matrix[j][k] += q * row[k]
    }
    support += weight
  }
  if (support < 12) return null
  for (let j = 0; j < 6; j++) {
    matrix[j][j] += j < 3 ? 3 : 15
    for (let k = 0; k < j; k++) matrix[k][j] = matrix[j][k]
  }
  const fit = solve(matrix, rhs)
  if (!fit?.every(Number.isFinite)) return null
  return {
    frame,
    time,
    segment: segmentAt(track.breaks, frame),
    eye,
    shift: [fit[0], fit[1], fit[2]],
    spin: [fit[3], fit[4], fit[5]],
  }
}

export function surfaceFit() {
  const index = new Map<number, number>()
  const cells: Cell[] = []
  const samples: Sample[] = []
  let full = false
  function add(track: CameraTrack, view: DepthFrame, time: number) {
    if (full) return
    const step = Math.max(1, Math.round(Math.sqrt((view.width * view.height) / 640)))
    const patches = samplePatches(view, step)
    const points = new Float64Array(7 * patches.length)
    let offset = 0
    for (const { point, n } of patches) {
      const key = cellKey(point, n)
      if (key === null) continue
      let id = index.get(key)
      if (id === undefined) {
        if (cells.length >= 262144) {
          full = true
          return
        }
        id = cells.length
        index.set(key, id)
        cells.push({ centre: [0, 0, 0], normal: [0, 0, 0], count: 0, views: 0, last: -1 })
      }
      const cell = cells[id]
      for (let k = 0; k < 3; k++) {
        cell.centre[k] += point[k]
        cell.normal[k] += n[k]
        points[offset + k] = point[k]
        points[offset + k + 3] = n[k]
      }
      points[offset + 6] = id
      offset += 7
      cell.count++
      if (cell.last !== samples.length) {
        cell.last = samples.length
        cell.views++
      }
    }
    samples.push({ track, frame: view.index, time, pose: view.pose, points: points.subarray(0, offset) })
  }
  function finish(base: Refinement, walks: TrackInput[]) {
    if (!base.applied) return { tracks: base.tracks, surface: undefined, poses: undefined }
    if (full)
      return {
        tracks: base.tracks,
        poses: undefined,
        surface: {
          applied: false,
          code: 'too_many_patches',
          message: 'Used the walk correction alone. Try a smaller group of walks.',
        },
      }
    let patches = 0
    for (const cell of cells) {
      const size = Math.hypot(...cell.normal)
      if (cell.views < 2 || size <= 0.9 * cell.count) {
        cell.views = 0
        continue
      }
      for (let k = 0; k < 3; k++) {
        cell.centre[k] /= cell.count
        cell.normal[k] /= size
      }
      patches++
    }
    const motions = new Map<string, LocalMotion[]>()
    const tracks = base.tracks.map((track) => {
      const list: LocalMotion[] = []
      motions.set(track.recordingId, list)
      return { ...track, motions: list }
    })
    let fitted = 0
    for (const sample of samples) {
      const m = motion(sample, cells)
      if (!m) continue
      motions.get(sample.track.recordingId)?.push(m)
      fitted++
    }
    for (const track of tracks) track.motions.sort((a, b) => a.time - b.time)
    const pairs = base.comparisons.filter((p, i) => p.from !== p.to && i % 2 === 0)
    const { comparisons, total, sparse, worse } = compareTracks(walks, tracks, pairs, base.tracks)
    const conflicts =
      worse ||
      comparisons.some(
        (c) =>
          c.after < c.before ||
          c.afterFree > c.beforeFree + Math.max(10, c.before * 0.005) ||
          c.afterMissing > c.beforeMissing + Math.max(20, c.before * 0.01),
      )
    const gain = total.after - total.before
    const code = sparse
      ? 'sparse_overlap'
      : conflicts
        ? 'conflicting_views'
        : gain < Math.max(30, 0.01 * total.before)
          ? 'no_gain'
          : 'checked'
    const applied = code === 'checked'
    const messages = {
      sparse_overlap: 'Kept the walk correction. Too few other views see the same area.',
      conflicting_views: 'Kept the walk correction. Compare the affected join or return visit locally.',
      no_gain: 'Kept the walk correction. Other views showed little gain.',
      checked:
        'Adjusted the model cameras. Check reserved views with model-check before relying on a surface.',
    }
    let maxShiftMetres = 0,
      maxTurnDegrees = 0
    const poses = samples.map(({ track, frame, time, pose }) => {
      const moves = motions.get(track.recordingId) as LocalMotion[]
      const p = localCamera(moves, segmentAt(track.breaks, frame), time, pose)
      const distance = Math.hypot(p[12] - pose[12], p[13] - pose[13], p[14] - pose[14])
      let difference = 0
      for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) difference += (p[i] - pose[i]) ** 2
      const angle = 2 * Math.asin(Math.sqrt(difference / 8))
      maxShiftMetres = Math.max(maxShiftMetres, distance)
      maxTurnDegrees = Math.max(maxTurnDegrees, (angle * 180) / Math.PI)
      return p
    })
    const surface = {
      applied,
      code,
      message: messages[code],
      fitted,
      patches,
      maxShiftMetres,
      maxTurnDegrees,
      comparisons,
      total,
    }
    return { tracks: applied ? tracks : base.tracks, surface, poses: applied ? poses : undefined }
  }
  return { add, finish }
}
