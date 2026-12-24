import { type Frame, observations, type Scan, unproject, type XYZ } from './capture.ts'
import { Refusal } from './select.ts'
import { depthToStored, toStored, toUpright, uprightSize, uprightTurn } from './upright.ts'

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
  beside: 0.035,
  step: 0.02,
  straight: 0.015,
  branch: 0.085,
  tip: 0.025,
  occludes: 0.012,
  meets: 0.02,
  contactViews: 2,
  joins: 0.018,
  fine: 0.016,
  offViews: 3,
  clearOfEnd: 0.08,
  restsOn: 3,
  pickReach: 5,
  seedReach: 0.03,
  shortest: 0.1,
  mostThick: 0.2,
  crossing: 0.6,
  longCrossing: 1,
  mostCrossing: 0.45,
  armLong: 0.25,
  mostEdge: 0.4,
  searchFrames: 200,
  atThing: 0.05,
  palette: 16,
  paletteHits: 40,
  dark: 90,
}

export const light = (c: ArrayLike<number>) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]

export function chromaGap(a: ArrayLike<number>, b: ArrayLike<number>) {
  const p = Math.hypot(a[0], a[1], a[2]) || 1,
    q = Math.hypot(b[0], b[1], b[2]) || 1
  const trust = Math.min(1, Math.max(p, q) / settings.dark)
  return trust * Math.hypot(a[0] / p - b[0] / q, a[1] / p - b[1] / q, a[2] / p - b[2] / q)
}

export function lightRatio(a: ArrayLike<number>, b: ArrayLike<number>) {
  const p = light(a) + 20,
    q = light(b) + 20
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

type Tints = { unit: Float32Array; long: Float32Array; light: Float32Array }

function tintsOf({ z, rgba }: Seen): Tints {
  const unit = new Float32Array(3 * z.length),
    long = new Float32Array(z.length),
    lights = new Float32Array(z.length)
  for (let i = 0; i < z.length; i++) {
    const [r, g, b] = [rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2]]
    const size = Math.sqrt(r * r + g * g + b * b) || 1
    unit[3 * i] = r / size
    unit[3 * i + 1] = g / size
    unit[3 * i + 2] = b / size
    long[i] = size
    lights[i] = 0.3 * r + 0.59 * g + 0.11 * b + 20
  }
  return { unit, long, light: lights }
}

function thinAt(
  { width, height, z, pixel }: Seen,
  { unit, long, light }: Tints,
  i: number,
  besideOthers: boolean,
) {
  const x = i % width,
    y = (i - x) / width
  const at = z[i]
  const differs = (j: number) => {
    if (!z[j] || z[j] > at + settings.sideFarther) return true
    const ratio = light[i] / light[j]
    if (ratio > settings.sideLight || ratio * settings.sideLight < 1) return true
    const trust = Math.min(1, Math.max(long[i], long[j]) / settings.dark)
    const [a, b, c] = [
      unit[3 * i] - unit[3 * j],
      unit[3 * i + 1] - unit[3 * j + 1],
      unit[3 * i + 2] - unit[3 * j + 2],
    ]
    return trust * trust * (a * a + b * b + c * c) > settings.sideChroma ** 2
  }
  for (let way = 0; way < 4; way++) {
    const [dx, dy] = ways[way]
    const step = at * pixel * (way > 1 ? Math.SQRT2 : 1)
    const most = Math.floor(settings.widest / step) + 1
    let wide = 1
    let held = true
    let covered = 0
    for (let side = -1; held && side <= 1; side += 2) {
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
          held = besideOthers && !covered++
          break
        }
        if (!differs(j)) continue
        const s = u + side * dx,
          t = v + side * dy
        if (s < 0 || t < 0 || s >= width || t >= height || differs(t * width + s)) break
      }
      if (n > most) held = false
      wide += n - 1
    }
    if (held && (wide - 1) * step <= settings.widest) return true
  }
  return false
}

function thinPixels(seen: Seen, like?: Colour) {
  const { width, height, z, level, rgba } = seen
  const kept = new Uint8Array(z.length)
  const tints = tintsOf(seen)
  let edge: number[] = []
  for (let i = 0; i < z.length; i++) {
    if (!z[i] || !level[i]) continue
    if (like && !sameStrand(like, rgba.subarray(4 * i, 4 * i + 3))) continue
    if (thinAt(seen, tints, i, !!like)) kept[i] = edge.push(i) && 1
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
  around(p: ArrayLike<number>) {
    const [x, y, z] = [this.cell(p[0]), this.cell(p[1]), this.cell(p[2])]
    const found: number[] = []
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        const row = this.key(x + dx, y + dy, z - 1)
        for (let k = 0; k < 3; k++) {
          const held = this.cells.get(row + k)
          if (held) for (const id of held) found.push(id)
        }
      }
    return found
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
      const [dx, dy, dz] = [a.at[0] - b.at[0], a.at[1] - b.at[1], a.at[2] - b.at[2]]
      const long = Math.sqrt(dx * dx + dy * dy + dz * dz)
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
  return [
    ...straightened(line.slice(0, worst + 1), within),
    ...straightened(line.slice(worst), within).slice(1),
  ]
}

export type Strand = {
  members: number[]
  line: XYZ[]
  metres: number
  thick: number
  off: number[]
  branches: { at: XYZ; metres: number }[]
}

export function strandOf(all: Bead[], edges: Edge[][], members: number[], from?: number): Strand {
  const start = from ?? reach(edges, members[0]).end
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
  const beyond = [...off]
  for (const first of off) {
    off.delete(first)
    const queue = [first]
    let nearest = first
    const reachOf = (i: number) =>
      Math.min(...route.filter((_, k) => k % 3 === 0).map((j) => gap(all[i].at, all[j].at)))
    for (const i of queue) for (const { to } of edges[i]) if (off.delete(to)) queue.push(to)
    const away = queue.map(reachOf)
    const metres = Math.max(...away)
    nearest = queue[away.indexOf(Math.min(...away))]
    if (metres > settings.branch) branches.push({ at: all[nearest].at, metres })
  }
  return { members, line, metres: lengthOf(line), thick: outside, off: beyond, branches }
}

export type Room = {
  whose: (p: ArrayLike<number>) => number
  name: (k: number) => string | null
  wider: (line: XYZ[], colour: Colour) => number
  touches: (k: number, q: XYZ) => boolean
  furniture: (k: number) => boolean
  near: (q: XYZ) => number
  nearest: (k: number, q: XYZ) => XYZ | null
}
export type Shot = { frame: number; time: number; at: [number, number] }
export type End = {
  at: XYZ
  state: 'contact seen' | 'disappears' | 'lost'
  thing: string | null
  hiddenBy: string | null
  photograph: Shot | null
  views: { contact: number; hidden: number; open: number; edge: number }
  why: string
}
type Vote = {
  kind: 'contact' | 'hidden' | 'open' | 'edge'
  owner: number
  off: number
  shot: Shot
  border: boolean
}

export function depthPixel(f: Frame, q: ArrayLike<number>) {
  const m = f.pose
  const d = [q[0] - m[12], q[1] - m[13], q[2] - m[14]]
  const z = -(m[8] * d[0] + m[9] * d[1] + m[10] * d[2])
  if (!(z > settings.near)) return null
  const [fx, fy, cx, cy] = f.intrinsics
  return {
    x: ((cx + (fx * (m[0] * d[0] + m[1] * d[1] + m[2] * d[2])) / z) * f.width) / f.imageWidth,
    y: ((cy - (fy * (m[4] * d[0] + m[5] * d[1] + m[6] * d[2])) / z) * f.height) / f.imageHeight,
    z,
  }
}

export function shotOf(scan: Scan, frame: number, x: number, y: number): Shot {
  const f = scan.frames[frame]
  const at = toUpright(f, uprightTurn(scan, frame), depthToStored(f, [x, y])).map(Math.round) as [
    number,
    number,
  ]
  return { frame, time: Number(f.time.toFixed(3)), at }
}

function voteIn(
  scan: Scan,
  n: number,
  seen: Seen,
  room: Room,
  end: XYZ,
  way: XYZ,
  colour: Colour,
): Vote | null {
  const f = scan.frames[n]
  const centre = depthPixel(f, end)
  if (!centre) return null
  const reach = Math.min(8, Math.ceil(0.03 / (centre.z * seen.pixel)) + 1)
  const ahead = depthPixel(
    f,
    end.map((v, k) => v + 0.03 * way[k]),
  )
  if (!ahead) return null
  const aim = [ahead.x - centre.x, ahead.y - centre.y]
  const long = Math.hypot(aim[0], aim[1])
  if (long < 0.6) return null
  const [dx, dy] = [aim[0] / long, aim[1] / long]
  const isCable = (i: number) => seen.z[i] > 0 && sameStrand(colour, seen.rgba.subarray(4 * i, 4 * i + 3))
  let tip: { x: number; y: number; far: number; at: XYZ } | null = null
  for (let v = Math.round(centre.y) - reach; v <= Math.round(centre.y) + reach; v++)
    for (let u = Math.round(centre.x) - reach; u <= Math.round(centre.x) + reach; u++) {
      if (u < 0 || v < 0 || u >= seen.width || v >= seen.height) continue
      const i = v * seen.width + u
      if (!isCable(i) || !seen.level[i]) continue
      const at = unproject(f, u, v, seen.z[i])
      if (gap(at, end) > settings.tip) continue
      const far = (u - centre.x) * dx + (v - centre.y) * dy
      const side = Math.abs((u - centre.x) * dy - (v - centre.y) * dx)
      if (far - 0.5 * side > (tip?.far ?? -Infinity)) tip = { x: u, y: v, far: far - 0.5 * side, at }
    }
  if (!tip) return null
  const shot = shotOf(scan, n, tip.x, tip.y)
  const z = seen.z[tip.y * seen.width + tip.x]
  const { x, y, at: from } = tip
  const border =
    x < seen.width / 8 || y < seen.height / 8 || x > (7 * seen.width) / 8 || y > (7 * seen.height) / 8
  const past = (dx: number, dy: number): Vote | null => {
    for (let step = 1; step <= 4; step++) {
      const u = Math.round(x + dx * step),
        v = Math.round(y + dy * step)
      if (u < 1 || v < 1 || u >= seen.width - 1 || v >= seen.height - 1)
        return { kind: 'edge', owner: -1, off: 0, shot, border }
      const i = v * seen.width + u
      if (!seen.z[i] || !seen.level[i]) continue
      const at = unproject(f, u, v, seen.z[i])
      if (isCable(i) && gap(at, from) < 0.02 + step * z * seen.pixel) continue
      const own = room.whose(at)
      const owner = own === -1 ? room.near(at) : own
      const off = gap(at, from)
      if (seen.z[i] < z - settings.occludes - 0.003 * z) return { kind: 'hidden', owner, off, shot, border }
      if (owner >= 0 && off <= settings.meets + step * z * seen.pixel)
        return { kind: 'contact', owner, off, shot, border }
      return { kind: 'open', owner, off, shot, border }
    }
    return null
  }
  const vote = past(dx, dy)
  if (vote?.kind !== 'open') return vote
  const beside = [
    past(0.8 * dx - 0.6 * dy, 0.8 * dy + 0.6 * dx),
    past(0.8 * dx + 0.6 * dy, 0.8 * dy - 0.6 * dx),
  ]
  return beside.find((v) => v?.kind === 'hidden') ?? vote
}

const most = (values: number[]) => {
  const counts = new Map<number, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1
}

async function shownThrough(
  scan: Scan,
  points: XYZ[],
  colour: Colour,
  also: (q: XYZ) => boolean = () => false,
) {
  const tally = points.map(() => ({ on: 0, off: 0 }))
  for (const f of scan.frames) {
    const placed = points.map((q) => depthPixel(f, q))
    if (!placed.some((q) => q && q.x >= 0 && q.y >= 0 && q.x < f.width && q.y < f.height)) continue
    const seen = await seenIn(scan, f)
    for (const [k, q] of placed.entries()) {
      if (!q || q.z * seen.pixel > settings.fine) continue
      const [a, b] = [placed[Math.max(0, k - 4)], placed[Math.min(points.length - 1, k + 4)]]
      if (!a || !b) continue
      const long = Math.hypot(b.x - a.x, b.y - a.y)
      if (long < 1) continue
      const [nx, ny] = [-(b.y - a.y) / long, (b.x - a.x) / long]
      let on = false,
        blocked = false,
        looked = 0
      for (let step = -2; step <= 2; step++) {
        const [x, y] = [Math.round(q.x + nx * step), Math.round(q.y + ny * step)]
        if (x < 0 || y < 0 || x >= f.width || y >= f.height) continue
        const i = y * f.width + x
        if (!seen.z[i] || !seen.level[i]) continue
        looked++
        if (seen.z[i] < q.z - 0.02) blocked = true
        else if (sameStrand(colour, seen.rgba.subarray(4 * i, 4 * i + 3)) && seen.z[i] < q.z + 0.03) on = true
        else if (step === 0 && also(unproject(f, x, y, seen.z[i]))) on = true
      }
      if (on) tally[k].on++
      else if (!blocked && looked === 5) tally[k].off++
    }
  }
  return tally.map(({ on, off }) => off >= settings.offViews && off > on)
}

async function breaksIn(scan: Scan, line: XYZ[], colour: Colour) {
  const points = spaced(line, 0.005)
  const bad = await shownThrough(scan, points, colour)
  const found: XYZ[] = []
  const edge = Math.ceil(0.02 / 0.005)
  for (let k = edge; k < bad.length - edge; k++) if (bad[k] && !bad[k - 1]) found.push(points[k])
  return found
}

export async function endOf(scan: Scan, room: Room, line: XYZ[], colour: Colour): Promise<End> {
  const end = line[line.length - 1]
  let back = line[0]
  for (let i = line.length - 2, left = 0.05; i >= 0; i--) {
    const long = gap(line[i], line[i + 1])
    if (long >= left) {
      back = line[i + 1].map((v, k) => v + ((line[i][k] - v) * left) / long) as XYZ
      break
    }
    left -= long
  }
  const reach = gap(end, back) || 1
  const way = end.map((v, k) => (v - back[k]) / reach) as XYZ
  const votes: Vote[] = []
  for (const [n, f] of scan.frames.entries()) {
    const at = depthPixel(f, end)
    if (!at || at.x < -2 || at.y < -2 || at.x > f.width + 1 || at.y > f.height + 1) continue
    const vote = voteIn(scan, n, await seenIn(scan, f), room, end, way, colour)
    if (vote) votes.push(vote)
  }
  const of = (kind: Vote['kind']) => votes.filter((v) => v.kind === kind)
  const [contact, hidden, open, edge] = [of('contact'), of('hidden'), of('open'), of('edge')]
  const views = { contact: contact.length, hidden: hidden.length, open: open.length, edge: edge.length }
  const before = spaced(line, 0.02).filter((q) => gap(q, end) > settings.clearOfEnd)
  const rests = (k: number) =>
    room.furniture(k) || before.filter((q) => room.touches(k, q)).length >= settings.restsOn
  const resting = new Set([...new Set(contact.map((v) => v.owner))].filter(rests))
  const thing = most(contact.filter((v) => !resting.has(v.owner)).map((v) => v.owner))
  const touching = contact
    .filter((v) => v.owner === thing)
    .sort((a, b) => Number(a.border) - Number(b.border) || a.off - b.off)
  const base = { at: end, views, thing: null, hiddenBy: null }
  const joined =
    touching.length >= settings.contactViews && touching.length > Math.max(hidden.length, 1.5 * open.length)
  const to = joined ? room.nearest(thing, end) : null
  const tail = spaced([back, end], 0.005)
  const past = to && gap(to, end) > 0.01 ? spaced([end, to], 0.005).slice(1) : []
  const through = past.length
    ? await shownThrough(scan, [...tail, ...past], colour, (q) => room.whose(q) === thing)
    : []
  if (joined && (!to || gap(to, end) > settings.joins || through.slice(tail.length, -1).some(Boolean)))
    return {
      ...base,
      state: 'lost',
      photograph: touching[0].shot,
      why: `It stops about ${Math.round((to ? gap(to, end) : 0.06) * 100)} cm short of ${room.name(thing)}. A plug of another colour or a loose end would look like this.`,
    }
  if (joined)
    return {
      ...base,
      state: 'contact seen',
      thing: room.name(thing),
      photograph: touching[0].shot,
      why: `${touching.length} photographs show it meet ${room.name(thing)}, with nothing in front of the join.`,
    }
  if (hidden.length && hidden.length >= open.length) {
    const owner = most(hidden.map((v) => v.owner))
    const by = room.name(owner)
    return {
      ...base,
      state: 'disappears',
      hiddenBy: by,
      photograph: (hidden.find((v) => v.owner === owner) as Vote).shot,
      why: `It goes out of sight behind ${by ?? 'something Kumo did not list'}. No photograph shows where it goes from there.`,
    }
  }
  const [last] = [...touching, ...open, ...hidden, ...contact, ...edge]
  const why = touching.length
    ? `Too few photographs show whether it meets ${room.name(thing)}: ${touching.length} for and ${hidden.length} with something in front.`
    : open.length || resting.size
      ? 'It stops in plain view. It may be a loose end, or too thin or too much like what is behind it to follow further.'
      : edge.length
        ? 'It leaves the edge of every photograph that shows this end.'
        : 'No photograph shows what is past this point.'
  return { ...base, state: 'lost', photograph: last?.shot ?? null, why }
}

const middleColour = (all: Bead[], ids: number[]) =>
  [0, 1, 2].map((k) => {
    const sorted = ids.map((i) => all[i].colour[k]).sort((a, b) => a - b)
    return sorted[sorted.length >> 1]
  }) as Colour

export async function seedAt(scan: Scan, pick: { frame: number; x: number; y: number }) {
  const f = scan.frames[pick.frame]
  if (!f)
    throw new Refusal(
      'frame_out_of_range',
      `There is no frame ${pick.frame}. This scan has frames 0 to ${scan.frames.length - 1}.`,
      'request',
    )
  const turn = uprightTurn(scan, pick.frame)
  const [width, height] = uprightSize(f, turn)
  if (!(pick.x >= 0 && pick.y >= 0 && pick.x < width && pick.y < height))
    throw new Refusal(
      'outside_image',
      `Pixel ${pick.x},${pick.y} is outside the ${width}×${height} upright picture of frame ${pick.frame}.`,
      'request',
      { pick, width, height },
    )
  const [sx, sy] = toStored(f, turn, [pick.x, pick.y])
  const [cx, cy] = [(sx * f.width) / f.imageWidth, (sy * f.height) / f.imageHeight]
  const seen = await seenIn(scan, f)
  let best: { i: number; away: number } | null = null
  for (const i of thinPixels(seen)) {
    const away = Math.hypot((i % f.width) - cx, Math.floor(i / f.width) - cy)
    if (away < (best?.away ?? settings.pickReach)) best = { i, away }
  }
  if (!best)
    throw new Refusal(
      'not_a_cable',
      `Nothing as thin as a cable was found at pixel ${pick.x},${pick.y} of frame ${pick.frame}. Zoom in with look_closer or ./kumo picture --grid, and pick the middle of the cable where it stands out from what is behind it.`,
      'request',
      { pick },
    )
  const { i } = best
  return {
    at: unproject(f, i % f.width, Math.floor(i / f.width), seen.z[i]),
    colour: [seen.rgba[4 * i], seen.rgba[4 * i + 1], seen.rgba[4 * i + 2]] as Colour,
  }
}

export function isCord(all: Bead[], members: number[], strand: Strand, thick: number) {
  if (strand.thick <= thick) return !strand.branches.length || strand.metres >= settings.longCrossing
  if (strand.metres < settings.longCrossing || strand.thick > settings.mostCrossing) return false
  const some = strand.off.map((i) => all[i])
  const { edges, groups } = strung(some)
  const arms = groups.filter((g) => g.length >= 12)
  const loose = strand.off.length - arms.reduce((sum, g) => sum + g.length, 0)
  if (loose > thick * members.length) return false
  return arms.every((g) => {
    const arm = strandOf(some, edges, g)
    return arm.metres >= settings.armLong && arm.thick <= thick && !arm.branches.length
  })
}

function palette(all: Bead[]) {
  const found: { sum: number[]; n: number }[] = []
  for (const { colour, hits } of all) {
    const near = found.find(({ sum, n }) => {
      const c = sum.map((v) => v / n)
      return chromaGap(c, colour) < 0.07 && lightRatio(c, colour) < 1.5
    })
    if (near) {
      for (let k = 0; k < 3; k++) near.sum[k] += colour[k] * hits
      near.n += hits
    } else if (hits > 1) found.push({ sum: colour.map((v) => v * hits), n: hits })
  }
  return found
    .filter(({ n }) => n > settings.paletteHits)
    .sort((a, b) => b.n - a.n)
    .slice(0, settings.palette)
    .map(({ sum, n }) => sum.map((v) => v / n) as Colour)
}

export type Found = { strand: Strand; colour: Colour; ids: number[] }

export function strandsIn(
  all: Bead[],
  least: number,
  wanted: (s: Strand, some: Bead[], members: number[]) => boolean,
): Found[] {
  const found: Found[] = []
  const used = new Set<number>()
  for (const like of palette(all)) {
    const ids = all.flatMap((b, i) => (sameStrand(like, b.colour) ? [i] : []))
    const some = ids.map((i) => all[i])
    const { edges, groups } = strung(some)
    for (const members of groups) {
      if (members.length < 12) continue
      const strand = strandOf(some, edges, members)
      if (strand.metres < least || !wanted(strand, some, members)) continue
      const own = members.map((i) => ids[i])
      if (own.filter((i) => used.has(i)).length > 0.5 * own.length) continue
      for (const i of own) used.add(i)
      found.push({ strand, colour: middleColour(some, members), ids: own })
    }
  }
  return found
}

export type Trace = {
  colour: Colour
  line: XYZ[]
  metres: number
  frames: number
  ends: [End, End]
  branches: Strand['branches']
  breaks: XYZ[]
  others: { line: XYZ[]; metres: number; gapMetres: number; from: XYZ; to: XYZ }[]
}

const cableLike = (s: Strand) =>
  s.metres >= settings.shortest && s.thick <= (s.branches.length ? settings.crossing : settings.mostThick)
const isEdge = (line: XYZ[], colour: Colour, room: Room) => room.wider(line, colour) > settings.mostEdge

export function spaced(line: XYZ[], step: number) {
  const out: XYZ[] = [line[0]]
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]]
    const parts = Math.max(1, Math.round(gap(a, b) / step))
    for (let k = 1; k <= parts; k++) out.push(a.map((v, j) => v + ((b[j] - v) * k) / parts) as XYZ)
  }
  return out
}

function endsApart(a: XYZ[], b: XYZ[]) {
  let best = { metres: Infinity, from: a[0], to: b[0] }
  for (const from of [a[0], a[a.length - 1]])
    for (const to of [b[0], b[b.length - 1]])
      if (gap(from, to) < best.metres) best = { metres: gap(from, to), from, to }
  return best
}

export async function follow(
  scan: Scan,
  room: Room,
  seed: { at: XYZ; colour: Colour },
  from?: XYZ,
): Promise<Trace> {
  const all = await beads(scan, { like: seed.colour })
  const { edges, groups } = strung(all)
  let chosen = -1,
    least = settings.seedReach
  for (const [g, members] of groups.entries()) {
    if (members.length < 4) continue
    for (const i of members) {
      const away = gap(all[i].at, seed.at)
      if (away >= least || !sameStrand(all[i].colour, seed.colour)) continue
      least = away
      chosen = g
    }
  }
  const start =
    from && chosen >= 0
      ? groups[chosen].reduce((a, b) => (gap(all[a].at, from) <= gap(all[b].at, from) ? a : b))
      : undefined
  const path = chosen < 0 ? null : strandOf(all, edges, groups[chosen], start)
  if (!path || path.metres < settings.shortest)
    throw new Refusal(
      'cable_too_short',
      'Kumo can follow this for less than 10 cm. It may be too thin, too much like what is behind it, or not a cable. Pick another place on it, or another photograph.',
      'request',
      { near: seed.at.map((v) => Number(v.toFixed(3))) },
    )
  if (!cableLike(path) || isEdge(path.line, seed.colour, room))
    throw new Refusal(
      'not_a_cable',
      'What was picked is the edge or face of something wider than a cable, so it was not traced. Pick the middle of the cable.',
      'request',
      { near: seed.at.map((v) => Number(v.toFixed(3))) },
    )
  const colour = middleColour(all, path.members)
  const ends: [End, End] = [
    await endOf(scan, room, [...path.line].reverse(), colour),
    await endOf(scan, room, path.line, colour),
  ]
  const others = groups
    .filter(
      (members, g) => g !== chosen && members.length >= 12 && sameStrand(middleColour(all, members), colour),
    )
    .map((members) => strandOf(all, edges, members))
    .filter((s) => cableLike(s) && !s.branches.length && !isEdge(s.line, colour, room))
    .map(({ line, metres }) => {
      const { metres: gapMetres, from, to } = endsApart(path.line, line)
      return { line, metres, gapMetres, from, to }
    })
    .sort((a, b) => a.gapMetres - b.gapMetres)
    .slice(0, 4)
  const frames = new Set(path.members.map((i) => all[i].last)).size
  return {
    colour,
    line: path.line,
    metres: path.metres,
    frames,
    ends,
    branches: path.branches,
    breaks: await breaksIn(scan, path.line, colour),
    others,
  }
}

export async function followFrom(scan: Scan, room: Room, thing: number, points: XYZ[]) {
  const all = await beads(scan, { most: settings.searchFrames })
  const near = new Near(settings.atThing)
  for (const [i, p] of points.entries()) near.add(p, i)
  const away = (p: XYZ) => near.around(p).reduce((least, i) => Math.min(least, gap(points[i], p)), Infinity)
  const reaches = (p: XYZ) => away(p) <= settings.atThing
  const found: Trace[] = []
  for (const { strand, colour, ids } of strandsIn(all, 0.15, cableLike)) {
    const crossing = strand.branches.length > 0
    const nearest = ids.reduce((a, b) => (away(all[a].at) <= away(all[b].at) ? a : b))
    const ends = crossing ? [all[nearest].at] : [strand.line[0], strand.line[strand.line.length - 1]]
    if (!ends.some(reaches)) continue
    if (isEdge(strand.line, colour, room)) continue
    const seed = ids.reduce((best, i) => (all[i].hits > all[best].hits ? i : best), ids[0])
    const trace = await follow(
      scan,
      room,
      { at: all[seed].at, colour },
      crossing ? all[nearest].at : undefined,
    ).catch((e) => {
      if (e instanceof Refusal) return null
      throw e
    })
    if (
      !trace ||
      found.some(
        (t) => endsApart(t.line, trace.line).metres < 0.02 && Math.abs(t.metres - trace.metres) < 0.05,
      )
    )
      continue
    if (trace.ends.some((e) => e.thing === room.name(thing) || e.hiddenBy === room.name(thing)))
      found.push(trace)
  }
  return found.sort((a, b) => b.metres - a.metres)
}

export function verdict({ ends, branches, breaks }: Trace) {
  const [a, b] = ends
  const reached = ends.filter((e) => e.state === 'contact seen')
  if (reached.length === 2 && a.thing !== b.thing && !branches.length && !breaks.length)
    return {
      status: 'verified' as const,
      between: [a.thing, b.thing],
      why: 'One unbroken path was seen from end to end, and both contacts were seen.',
    }
  const reasons = [
    ...(breaks.length
      ? ['What is behind it shows through at a place along it, so it may be broken or two cables there.']
      : []),
    ...(branches.length
      ? ['It meets another strand that looks the same, so which way each one goes is not proven.']
      : []),
    ...(reached.length === 2 && a.thing === b.thing ? [`Both ends are at ${a.thing}.`] : []),
    ...ends.flatMap((e) => (e.state === 'contact seen' ? [] : [e.why])),
  ]
  return { status: 'unproven' as const, between: reached.map((e) => e.thing), why: reasons.join(' ') }
}
