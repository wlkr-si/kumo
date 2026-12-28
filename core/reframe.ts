import type { XYZ } from './capture.ts'
import { multiply } from './places.ts'

type Knot = { frame: number; time: number; segment: number; eye: XYZ; shift: XYZ; yaw: number }
export type CameraTrack = { recordingId: string; breaks: number[]; knots: Knot[] }

export function reframe({ knots, breaks }: CameraTrack, frame: number, time: number, pose: number[]) {
  let lo = 0,
    hi = knots.length
  while (lo < hi) {
    const i = (lo + hi) >> 1
    if (knots[i].frame < frame) lo = i + 1
    else hi = i
  }
  let segment = 0
  while (segment < breaks.length && breaks[segment] <= frame) segment++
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
