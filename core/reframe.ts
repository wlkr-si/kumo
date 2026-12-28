import type { XYZ } from './capture.ts'
import { multiply } from './places.ts'

type Knot = { frame: number; time: number; segment: number; eye: XYZ; shift: XYZ; yaw: number }
export type LocalMotion = Omit<Knot, 'yaw'> & { spin: XYZ }
export type CameraTrack = { recordingId: string; breaks: number[]; knots: Knot[]; motions?: LocalMotion[] }

export function segmentAt(breaks: number[], frame: number) {
  let segment = 0
  while (segment < breaks.length && breaks[segment] <= frame) segment++
  return segment
}

export function reframe(
  { knots, breaks, motions }: CameraTrack,
  frame: number,
  time: number,
  pose: number[],
) {
  const segment = segmentAt(breaks, frame)
  const adjusted = alongWalk(knots, segment, frame, time, pose)
  return motions ? localCamera(motions, segment, time, adjusted) : adjusted
}

function alongWalk(knots: Knot[], segment: number, frame: number, time: number, pose: number[]) {
  let lo = 0,
    hi = knots.length
  while (lo < hi) {
    const i = (lo + hi) >> 1
    if (knots[i].frame < frame) lo = i + 1
    else hi = i
  }
  const l = knots[lo - 1]?.segment === segment ? knots[lo - 1] : null
  const r = knots[lo]?.segment === segment ? knots[lo] : null
  const a = l ?? r,
    b = r ?? l
  if (!a || !b) return pose
  const w = a.time === b.time ? 0 : Math.min(1, Math.max(0, (time - a.time) / (b.time - a.time)))
  function camera(k: Knot) {
    const x = pose[12] - k.eye[0],
      z = pose[14] - k.eye[2]
    const c = Math.cos(k.yaw),
      s = Math.sin(k.yaw)
    return [
      k.eye[0] + k.shift[0] + c * x + s * z,
      pose[13] + k.shift[1],
      k.eye[2] + k.shift[2] + c * z - s * x,
    ]
  }
  const from = camera(a),
    to = camera(b)
  const angle = a.yaw + w * (b.yaw - a.yaw)
  const c = Math.cos(angle),
    s = Math.sin(angle)
  const result = multiply([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1], pose)
  for (let k = 0; k < 3; k++) result[12 + k] = from[k] + w * (to[k] - from[k])
  return result
}

export function localCamera(motions: LocalMotion[], segment: number, time: number, pose: number[]) {
  const seconds = 0.35
  let lo = 0,
    hi = motions.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (motions[mid].time < time - 3 * seconds) lo = mid + 1
    else hi = mid
  }
  const move: XYZ = [0, 0, 0],
    turn: XYZ = [0, 0, 0]
  let total = 0
  for (let i = lo; i < motions.length && motions[i].time < time + 3 * seconds; i++) {
    const m = motions[i]
    if (m.segment !== segment) continue
    const w = Math.exp(-0.5 * ((m.time - time) / seconds) ** 2)
    const dx = pose[12] - m.eye[0],
      dy = pose[13] - m.eye[1],
      dz = pose[14] - m.eye[2]
    const [x, y, z] = m.spin
    move[0] += w * (m.shift[0] + y * dz - z * dy)
    move[1] += w * (m.shift[1] + z * dx - x * dz)
    move[2] += w * (m.shift[2] + x * dy - y * dx)
    for (let k = 0; k < 3; k++) turn[k] += w * m.spin[k]
    total += w
  }
  if (!total) return pose
  const scale = Math.min(
    0.6 / Math.max(0.2, total),
    0.04 / Math.hypot(...move),
    Math.PI / 180 / Math.hypot(...turn),
  )
  const [x, y, z] = turn.map((v) => v * scale)
  const angle = Math.hypot(x, y, z)
  const a = angle ? Math.sin(angle) / angle : 1
  const b = angle ? (1 - Math.cos(angle)) / (angle * angle) : 0.5
  const result = pose.slice()
  for (let i = 0; i <= 8; i += 4) {
    const u = y * pose[i + 2] - z * pose[i + 1],
      v = z * pose[i] - x * pose[i + 2],
      w = x * pose[i + 1] - y * pose[i]
    result[i] += a * u + b * (y * w - z * v)
    result[i + 1] += a * v + b * (z * u - x * w)
    result[i + 2] += a * w + b * (x * v - y * u)
  }
  for (let k = 0; k < 3; k++) result[12 + k] += scale * move[k]
  return result
}
