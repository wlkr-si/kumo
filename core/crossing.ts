import type { Scan, XYZ } from './capture.ts'
import type { Flat } from './plan.ts'
import { cameraPose, isPose } from './walkframes.ts'

type Line = { along: Flat; normal: Flat; offset: number }
export type Eye = { frame: number; at: XYZ; breakBefore?: boolean }

export const stride = 1
export const body = 0.35

export function cameraPath(scan: Scan): Eye[] {
  const delay = Math.max(1, 3 / scan.info.hz)
  let previousValid = false
  return scan.frames.map((f, frame) => {
    const valid = isPose(f)
    const pose = valid ? cameraPose(f.pose) : f.pose
    const prev = scan.frames[frame - 1]
    const gap = prev && (!valid || !previousValid || f.time - prev.time > delay)
    previousValid = valid
    return { frame, at: [pose[12], pose[13], pose[14]], ...(gap ? { breakBefore: true } : {}) }
  })
}

export function continuous(eyes: Eye[], i: number) {
  const a = eyes[i - 1]
  const b = eyes[i]
  if (b.breakBefore || b.frame !== a.frame + 1) return false
  return Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1], a.at[2] - b.at[2]) < stride
}

export function levelStep(eyes: Eye[], i: number) {
  return continuous(eyes, i) && Math.abs(eyes[i].at[1] - eyes[i - 1].at[1]) <= body
}

const side = (wall: Line, p: Flat) => p[0] * wall.normal[0] + p[1] * wall.normal[1] - wall.offset

export function crossingOf(wall: Line, a: Flat, b: Flat) {
  const from = side(wall, a)
  const to = side(wall, b)
  if (from * to > 0 || from === to) return null
  const t = from / (from - to)
  return (a[0] + t * (b[0] - a[0])) * wall.along[0] + (a[1] + t * (b[1] - a[1])) * wall.along[1]
}

export function wentThrough(wall: Line, path: Flat[], n: number, eyes: Eye[]) {
  if (!levelStep(eyes, n)) return false
  const before = Math.sign(side(wall, path[n - 1]))
  if (!before) return false
  const clear = (from: number, step: 1 | -1) => {
    for (let i = from, travel = 0; path[i] && travel < 2; i += step) {
      if (i !== from && !levelStep(eyes, step === 1 ? i : i + 1)) break
      const distance = -step * before * side(wall, path[i])
      if (distance < 0) break
      if (distance > body) return true
      const next = path[i + step]
      if (next) travel += Math.hypot(path[i][0] - next[0], path[i][1] - next[1])
    }
    return false
  }
  return clear(n - 1, -1) && clear(n, 1)
}

export function firstCrossing(
  wall: Line,
  from: number,
  to: number,
  path: Flat[],
  eyes: Eye[],
  supported: (at: number, i: number) => boolean,
) {
  for (let i = 1; i < path.length; i++) {
    const at = crossingOf(wall, path[i - 1], path[i])
    if (at === null || at <= from || at >= to) continue
    if (wentThrough(wall, path, i, eyes) && supported(at, i)) return eyes[i].frame
  }
}
