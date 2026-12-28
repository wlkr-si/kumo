import { Adjustment } from './adjustment.ts'
import type { XYZ } from './capture.ts'
import { patches } from './overlap.ts'
import type { DepthFrame } from './walkframes.ts'

export type Stop = {
  frame: number
  time: number
  segment: number
  eye: XYZ
  samples: Float32Array
}

export function stop(f: DepthFrame, time: number, segment: number): Stop {
  const eye: XYZ = [f.pose[12], f.pose[13], f.pose[14]]
  const points = patches(f, 15)
  const samples = new Float32Array(6 * points.length)
  for (let i = 0; i < points.length; i++) {
    const { point, n } = points[i]
    for (let k = 0; k < 3; k++) {
      samples[6 * i + k] = point[k] - eye[k]
      samples[6 * i + k + 3] = n[k]
    }
  }
  return { frame: f.index, time, segment, eye, samples }
}

function motion(fit: Adjustment, state: Float64Array, stops: Stop[], i: number) {
  const a = stops[i],
    b = stops[i + 1]
  const dx = (b.eye[0] - a.eye[0]) * 0.5,
    dy = (b.eye[1] - a.eye[1]) * 0.5,
    dz = (b.eye[2] - a.eye[2]) * 0.5
  const w = a.segment === b.segment ? 340 / (0.2 + 2 * Math.hypot(dx, dy, dz) + 0.05 * (b.time - a.time)) : 3
  const k = i * 4
  const p = state[k + 3],
    q = state[k + 7]
  const ax = Math.cos(p) * dx + Math.sin(p) * dz,
    az = Math.cos(p) * dz - Math.sin(p) * dx
  const bx = Math.cos(q) * dx + Math.sin(q) * dz,
    bz = Math.cos(q) * dz - Math.sin(q) * dx
  fit.link(i, i + 1, [1, 0, 0, az], [1, 0, 0, -bz], state[k] - state[k + 4] + ax + bx - 2 * dx, w)
  fit.link(i, i + 1, [0, 1, 0, 0], [0, 1, 0, 0], state[k + 1] - state[k + 5], w)
  fit.link(i, i + 1, [0, 0, 1, -ax], [0, 0, 1, bx], state[k + 2] - state[k + 6] + az + bz - 2 * dz, w)
  fit.link(i, i + 1, [0, 0, 0, 1], [0, 0, 0, 1], p - q, w * 1.7 ** 2)
}

function correspondences(stops: Stop[], ids: number[]) {
  const total = stops.reduce((n, s) => n + s.samples.length / 6, 0)
  const size = 2 ** Math.ceil(Math.log2(2 * total + 1))
  const heads = new Int32Array(size),
    ends = new Int32Array(size),
    counts = new Int32Array(size),
    keys = new Float64Array(size)
  const cells = new Uint32Array(total),
    next = new Uint32Array(total),
    owners = new Uint32Array(total)
  const world = new Float64Array(6 * total)
  const a = [0, 0, 0, 0],
    b = [0, 0, 0, 0]
  return (fit: Adjustment, state: Float64Array, level: number) => {
    const scale = Math.min(1, (1.3 * level) / 6)
    const length = 0.25 * 0.64 ** scale
    const tolerance = 0.065 * (0.015 / 0.065) ** scale
    const ox = (level * 0.754877666 + 0.51) % 1,
      oy = (level * 0.569840291 + 0.28) % 1,
      oz = (level * 0.438447187 + 0.73) % 1
    counts.fill(0)
    let used = 0,
      n = 0
    for (let i = 0; i < stops.length; i++) {
      const { samples, eye } = stops[i]
      const cos = Math.cos(state[4 * i + 3]),
        sin = Math.sin(state[4 * i + 3])
      const dx = eye[0] + state[4 * i],
        dy = eye[1] + state[4 * i + 1],
        dz = eye[2] + state[4 * i + 2]
      for (let t = 0; t < samples.length; t += 6) {
        const x = cos * samples[t] + sin * samples[t + 2] + dx,
          y = samples[t + 1] + dy,
          z = cos * samples[t + 2] - sin * samples[t] + dz
        const nx = cos * samples[t + 3] + sin * samples[t + 5],
          ny = samples[t + 4],
          nz = cos * samples[t + 5] - sin * samples[t + 3]
        const u = Math.floor(x / length + ox),
          v = Math.floor(y / length + oy),
          w = Math.floor(z / length + oz)
        const axis =
          Math.abs(nx) >= Math.max(Math.abs(ny), Math.abs(nz))
            ? nx > 0
              ? 1
              : 0
            : Math.abs(ny) >= Math.abs(nz)
              ? ny > 0
                ? 3
                : 2
              : nz > 0
                ? 5
                : 4
        const key = ((u * 65536 + v) * 65536 + w) * 8 + axis
        let h =
          (Math.imul(u, 73856093) ^
            Math.imul(v, 19349663) ^
            Math.imul(w, 83492791) ^
            Math.imul(axis, 2246822519)) &
          (size - 1)
        while (counts[h] && keys[h] !== key) h = (h + 1) & (size - 1)
        if (!counts[h]++) {
          keys[h] = key
          cells[used++] = h
          heads[h] = n
        } else next[ends[h]] = n
        ends[h] = n
        owners[n] = i
        const p = n++ * 6
        world[p] = x
        world[p + 1] = y
        world[p + 2] = z
        world[p + 3] = nx
        world[p + 4] = ny
        world[p + 5] = nz
      }
    }
    for (let h = 0; h < used; h++) {
      const slot = cells[h],
        count = counts[slot]
      if (count < 2) continue
      let first = heads[slot],
        second = first
      for (let k = 0; k < count >> 1; k++) second = next[second]
      for (let k = count >> 1; k < count; k++, first = next[first], second = next[second]) {
        const i = owners[first],
          j = owners[second]
        if (i === j) continue
        const u = first * 6,
          v = second * 6
        if (world[u + 3] * world[v + 3] + world[u + 4] * world[v + 4] + world[u + 5] * world[v + 5] < 0.88)
          continue
        const dx = world[u] - world[v],
          dy = world[u + 1] - world[v + 1],
          dz = world[u + 2] - world[v + 2]
        if (dx * dx + dy * dy + dz * dz > (length * 1.25) ** 2) continue
        const nx = (world[u + 3] + world[v + 3]) * 0.5,
          ny = (world[u + 4] + world[v + 4]) * 0.5,
          nz = (world[u + 5] + world[v + 5]) * 0.5
        const r = nx * dx + ny * dy + nz * dz
        const local =
          ids[i] === ids[j] && stops[i].segment === stops[j].segment && stops[j].time - stops[i].time < 9
        const derivative = (p: number, s: number) =>
          nx * (world[p + 2] - stops[s].eye[2] - state[4 * s + 2]) -
          nz * (world[p] - stops[s].eye[0] - state[4 * s])
        a[0] = b[0] = nx
        a[1] = b[1] = ny
        a[2] = b[2] = nz
        a[3] = derivative(u, i)
        b[3] = derivative(v, j)
        fit.link(i, j, a, b, r, (local ? 0.26 : 1) / (1 + (r / tolerance) ** 2))
      }
    }
  }
}

export function trajectory(walks: Stop[][]) {
  const stops = walks.flat(),
    ids = walks.flatMap((walk, i) => walk.map(() => i))
  const state = new Float64Array(stops.length * 4)
  const match = correspondences(stops, ids)
  for (let level = 0; level < 7; level++) {
    const fit = new Adjustment(state)
    for (let i = 0; i + 1 < stops.length; i++) if (ids[i] === ids[i + 1]) motion(fit, state, stops, i)
    match(fit, state, level)
    const step = fit.solve()
    for (let k = 0; k < state.length; k++) state[k] += step[k]
  }
  let at = 0
  return walks.map((walk) =>
    walk.map(({ samples: _, ...stop }) => ({
      ...stop,
      shift: [state[at++], state[at++], state[at++]] as XYZ,
      yaw: state[at++],
    })),
  )
}
