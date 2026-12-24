import { type Frame, observations, type Scan, unproject, type XYZ } from './capture.ts'
import { Refusal } from './select.ts'

export type Colour = [number, number, number]

const settings = {
  near: 0.12,
  far: 5,
  widest: 0.036,
  voxel: 0.01,
  link: 0.023,
  sideNearer: 0.03,
  sideFarther: 0.05,
  sideChroma: 0.12,
  sideLight: 1.3,
  grown: 2,
  beside: 0.03,
  step: 0.02,
  straight: 0.01,
  branch: 0.06,
  dark: 60,
}

export const light = (c: ArrayLike<number>) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]

export function chromaGap(a: ArrayLike<number>, b: ArrayLike<number>) {
  const p = Math.hypot(a[0], a[1], a[2]) || 1,
    q = Math.hypot(b[0], b[1], b[2]) || 1
  const trust = Math.min(1, Math.min(p, q) / settings.dark)
  return trust * Math.hypot(a[0] / p - b[0] / q, a[1] / p - b[1] / q, a[2] / p - b[2] / q)
}

export function lightRatio(a: ArrayLike<number>, b: ArrayLike<number>) {
  const p = light(a) + 12,
    q = light(b) + 12
  return p > q ? p / q : q / p
}

export const coloured = (c: ArrayLike<number>) => chromaGap(c, [128, 128, 128]) > 0.15

export function sameStrand(a: ArrayLike<number>, b: ArrayLike<number>) {
  return chromaGap(a, b) < 0.13 && lightRatio(a, b) < (coloured(a) && coloured(b) ? 2.4 : 1.6)
}

export type Seen = {
  width: number
  height: number
  z: Float32Array
  level: Uint8Array
  rgba: Uint8Array
  pixel: number
}

export async function seenIn(scan: Scan, f: Frame): Promise<Seen> {
  const { depth, confidence, rgba } = await observations(scan, f)
  const count = f.width * f.height
  const z = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const d = depth.getFloat32(4 * i, true)
    z[i] = d >= settings.near && d <= settings.far && confidence[i] <= 2 ? d : 0
  }
  return {
    width: f.width,
    height: f.height,
    z,
    level: confidence,
    rgba,
    pixel: f.imageWidth / f.width / f.intrinsics[0],
  }
}

const ways = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
]

function thinAt(seen: Seen, i: number) {
  const { width, height, z, rgba, pixel } = seen
  const x = i % width,
    y = (i - x) / width
  const at = z[i]
  const c = rgba.subarray(4 * i, 4 * i + 3)
  for (const [dx, dy] of ways) {
    const step = at * pixel * Math.hypot(dx, dy)
    const most = Math.floor(settings.widest / step) + 1
    let wide = 1
    let held = true
    for (const side of [-1, 1]) {
      let n = 1
      for (; n <= most; n++) {
        const u = x + side * n * dx,
          v = y + side * n * dy
        if (u < 0 || v < 0 || u >= width || v >= height) {
          held = false
          break
        }
        const j = v * width + u
        if (!z[j]) continue
        if (z[j] < at - settings.sideNearer) {
          held = false
          break
        }
        const other = rgba.subarray(4 * j, 4 * j + 3)
        if (
          z[j] > at + settings.sideFarther ||
          chromaGap(c, other) > settings.sideChroma ||
          lightRatio(c, other) > settings.sideLight
        )
          break
      }
      if (n > most) held = false
      if (!held) break
      wide += n - 1
    }
    if (held && (wide - 1) * step <= settings.widest) return true
  }
  return false
}

function thinPixels(seen: Seen, like?: Colour) {
  const { width, height, z, level, rgba } = seen
  const kept = new Uint8Array(z.length)
  let edge: number[] = []
  for (let i = 0; i < z.length; i++) {
    if (!z[i] || !level[i]) continue
    if (like && !sameStrand(like, rgba.subarray(4 * i, 4 * i + 3))) continue
    if (thinAt(seen, i)) kept[i] = edge.push(i) && 1
  }
  const all = [...edge]
  for (let round = 0; round < settings.grown; round++) {
    const next: number[] = []
    for (const i of edge) {
      const x = i % width,
        y = (i - x) / width
      for (const [dx, dy] of [...ways, ...ways.map(([a, b]) => [-a, -b])]) {
        const u = x + dx,
          v = y + dy
        const j = v * width + u
        if (u < 0 || v < 0 || u >= width || v >= height || kept[j] || !z[j] || !level[j]) continue
        if (Math.abs(z[j] - z[i]) > settings.sideNearer) continue
        if (!sameStrand(rgba.subarray(4 * i, 4 * i + 3), rgba.subarray(4 * j, 4 * j + 3))) continue
        kept[j] = 1
        next.push(j)
      }
    }
    all.push(...next)
    edge = next
  }
  return all
}

export class Near {
  private cells = new Map<number, number[]>()
  private size: number
  constructor(size: number) {
    this.size = size
  }
  private key(x: number, y: number, z: number) {
    return ((x + 65536) * 131072 + y + 65536) * 131072 + z + 65536
  }
  private cell = (v: number) => Math.floor(v / this.size)
  add(p: ArrayLike<number>, id: number) {
    const key = this.key(this.cell(p[0]), this.cell(p[1]), this.cell(p[2]))
    const held = this.cells.get(key)
    if (held) held.push(id)
    else this.cells.set(key, [id])
  }
  *around(p: ArrayLike<number>) {
    const [x, y, z] = [this.cell(p[0]), this.cell(p[1]), this.cell(p[2])]
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) yield* this.cells.get(this.key(x + dx, y + dy, z + dz)) ?? []
  }
  here(p: ArrayLike<number>) {
    return this.cells.get(this.key(this.cell(p[0]), this.cell(p[1]), this.cell(p[2]))) ?? []
  }
}

export type Bead = { at: XYZ; colour: Colour; hits: number; frames: number; last: number }

export async function beads(scan: Scan, { like, most = Infinity }: { like?: Colour; most?: number } = {}) {
  const grid = new Near(settings.voxel)
  const all: Bead[] = []
  const every = Math.max(1, Math.ceil(scan.frames.length / most))
  for (let n = 0; n < scan.frames.length; n += every) {
    const f = scan.frames[n]
    const seen = await seenIn(scan, f)
    for (const i of thinPixels(seen, like)) {
      const colour = seen.rgba.subarray(4 * i, 4 * i + 3)
      const at = unproject(f, i % f.width, Math.floor(i / f.width), seen.z[i])
      const held = grid.here(at).find((id) => sameStrand(all[id].colour, colour))
      if (held === undefined) {
        grid.add(at, all.length)
        all.push({ at, colour: [colour[0], colour[1], colour[2]], hits: 1, frames: 1, last: n })
        continue
      }
      const bead = all[held]
      const share = 1 / ++bead.hits
      for (let k = 0; k < 3; k++) {
        bead.at[k] += (at[k] - bead.at[k]) * share
        bead.colour[k] += (colour[k] - bead.colour[k]) * share
      }
      if (bead.last !== n) bead.frames++
      bead.last = n
    }
  }
  return all
}

export type Edge = { to: number; long: number }

export function strung(all: Bead[]) {
  const grid = new Near(settings.link)
  for (const [i, bead] of all.entries()) grid.add(bead.at, i)
  const edges = all.map((): Edge[] => [])
  for (const [i, a] of all.entries())
    for (const j of grid.around(a.at)) {
      if (j <= i) continue
      const b = all[j]
      const long = Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1], a.at[2] - b.at[2])
      if (long > settings.link || !sameStrand(a.colour, b.colour)) continue
      edges[i].push({ to: j, long })
      edges[j].push({ to: i, long })
    }
  const group = new Int32Array(all.length).fill(-1)
  const groups: number[][] = []
  for (let i = 0; i < all.length; i++) {
    if (group[i] >= 0) continue
    const members = [i]
    group[i] = groups.length
    for (const at of members)
      for (const { to } of edges[at])
        if (group[to] < 0) {
          group[to] = groups.length
          members.push(to)
        }
    groups.push(members)
  }
  return { edges, groups }
}

function reach(edges: Edge[][], from: number) {
  const far = new Map<number, number>([[from, 0]])
  const back = new Map<number, number>()
  const heap: [number, number][] = [[0, from]]
  const swap = (a: number, b: number) => {
    const held = heap[a]
    heap[a] = heap[b]
    heap[b] = held
  }
  while (heap.length) {
    const [d, at] = heap[0]
    const last = heap.pop() as [number, number]
    if (heap.length) {
      heap[0] = last
      for (let i = 0; ; ) {
        const [l, r] = [2 * i + 1, 2 * i + 2]
        let least = i
        if (l < heap.length && heap[l][0] < heap[least][0]) least = l
        if (r < heap.length && heap[r][0] < heap[least][0]) least = r
        if (least === i) break
        swap(i, least)
        i = least
      }
    }
    if (d > (far.get(at) as number)) continue
    for (const { to, long } of edges[at]) {
      const next = d + long
      if (next >= (far.get(to) ?? Infinity)) continue
      far.set(to, next)
      back.set(to, at)
      heap.push([next, to])
      for (let i = heap.length - 1; i; ) {
        const up = (i - 1) >> 1
        if (heap[up][0] <= heap[i][0]) break
        swap(i, up)
        i = up
      }
    }
  }
  let end = from
  for (const [i, d] of far) if (d > (far.get(end) as number)) end = i
  return { far, back, end }
}

const gap = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const lengthOf = (line: XYZ[]) => line.slice(1).reduce((sum, p, i) => sum + gap(p, line[i]), 0)

function straightened(line: XYZ[], within: number): XYZ[] {
  if (line.length < 3) return line
  const [a, b] = [line[0], line[line.length - 1]]
  const d = b.map((v, k) => v - a[k])
  const long = d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1e-12
  let worst = 0,
    most = 0
  for (let i = 1; i < line.length - 1; i++) {
    const t = Math.min(1, Math.max(0, line[i].reduce((sum, v, k) => sum + (v - a[k]) * d[k], 0) / long))
    const off = gap(
      line[i],
      a.map((v, k) => v + t * d[k]),
    )
    if (off > most) {
      most = off
      worst = i
    }
  }
  if (most <= within) return [a, b]
  return [...straightened(line.slice(0, worst + 1), within), ...straightened(line.slice(worst), within).slice(1)]
}

export type Strand = {
  members: number[]
  line: XYZ[]
  metres: number
  thick: number
  branches: { at: XYZ; metres: number }[]
}

export function strandOf(all: Bead[], edges: Edge[][], members: number[]): Strand {
  const start = reach(edges, members[0]).end
  const { far, back, end } = reach(edges, start)
  const route = [end]
  while (route[route.length - 1] !== start) route.push(back.get(route[route.length - 1]) as number)
  route.reverse()
  const along = new Near(settings.beside)
  for (const i of route) along.add(all[i].at, i)
  const beside = members.map((i) => {
    let least = Infinity
    for (const j of along.around(all[i].at)) least = Math.min(least, gap(all[i].at, all[j].at))
    return least
  })
  const total = far.get(end) as number
  const bins = Math.max(1, Math.round(total / settings.step))
  const sums = Array.from({ length: bins + 1 }, () => [0, 0, 0, 0])
  for (const [n, i] of members.entries()) {
    if (beside[n] > settings.beside) continue
    const sum = sums[Math.round(((far.get(i) as number) / (total || 1)) * bins)]
    for (let k = 0; k < 3; k++) sum[k] += all[i].at[k]
    sum[3]++
  }
  const centres = sums.filter((s) => s[3]).map(([x, y, z, n]): XYZ => [x / n, y / n, z / n])
  const line = straightened([all[start].at, ...centres.slice(1, -1), all[end].at], settings.straight)
  const off = new Set(members.filter((_, n) => beside[n] > settings.beside))
  const branches: Strand['branches'] = []
  const outside = off.size / members.length
  for (const first of off) {
    off.delete(first)
    const queue = [first]
    let nearest = first
    const reachOf = (i: number) => Math.min(...route.filter((_, k) => k % 3 === 0).map((j) => gap(all[i].at, all[j].at)))
    for (const i of queue)
      for (const { to } of edges[i])
        if (off.delete(to)) queue.push(to)
    const away = queue.map(reachOf)
    const metres = Math.max(...away)
    nearest = queue[away.indexOf(Math.min(...away))]
    if (metres > settings.branch) branches.push({ at: all[nearest].at, metres })
  }
  return { members, line, metres: lengthOf(line), thick: outside, branches }
}
