import { classes, type Frame, type Scan, unproject, type XYZ } from './capture.ts'
import { damagedNote, damagedSections, roomSurface, type Surface } from './geometry.ts'
import { Refusal } from './recording.ts'
import { onTriangle, readyMesh, within } from './render.ts'
import { limits as sizeLimits } from './size.ts'

export const routeLimits = {
  radiusMetres: 0.003,
  soldMetres: [0.5, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 20, 25, 30, 50],
  surfaceMetres: 0.03,
  bumpMetres: 0.02,
  errorMetres: 0.01,
  endMetres: 0.03,
  endShare: 0.25,
  runMetres: 0.05,
  runDegrees: 35,
  solidMetres: 0.1,
  sampleMetres: 0.04,
  readings: 3,
  outweighed: 10,
  mostRadiusMetres: 0.15,
  mostClearanceMetres: 0.2,
  mostPathMetres: 100,
  mostSold: 100,
} as const

export const stepMetres = 0.01
const matching = Math.SQRT1_2
const contactMetres = 0.001
const doubtMetres = 0.0075
const shortestSeenMetres = 0.03
const depthReach = { near: 0.12, far: 5 }
const sides = 12
const work = {
  samples: 1.2e7,
  pairs: 2.2e7,
  cells: 1.2e6,
  carving: 8e6,
  readings: 5e7,
  crowded: 64,
  thinning: 16,
  carvingFrames: [30, 150],
  sampleFrames: 60,
}
const shares = { real: 0.2, stray: 0.125 }

export type State = 'clear' | 'touching' | 'blocked' | 'unknown'
export type Reason =
  'outside_view' | 'no_depth' | 'hidden' | 'too_close' | 'leaving' | 'sampled' | 'uncertain'

type Element = {
  from: 'mesh' | 'depth'
  normal: XYZ
  corners: XYZ[] | null
  centre: XYZ
  reach: number
  label: number
  count: number
  thin: boolean
  loose: boolean
}
type Plane = { normal: XYZ; on: XYZ }
type Face = Plane & {
  from: Element['from']
  middle: XYZ
  height: number
  count: number
  covered: boolean
  loose: boolean
  element: Element
}
export type Collision = {
  kind: 'passes_through' | 'within_clearance'
  element: Element
  point: XYZ
  gap: number
  endFace?: 'start' | 'finish'
}
export type Sight = { frame: number; x: number; y: number; off: number; world: XYZ }
export type Piece = {
  segment: number
  a: number
  b: number
  span: number
  state: State
  reason: Reason | null
  collision: Collision | null
  end: boolean
  contact: boolean
  near: Element | null
  gap: number
  leaving: boolean
  views: number
}
export type Span = {
  a: number
  b: number
  points: XYZ[]
  open: Uint8Array
  passed: number
  shown: boolean
  image: boolean
  depth: boolean
  skipped: boolean
  hidden: Sight | null
}

export const round = (v: number) => Math.round(v * 1e4) / 1e4 + 0
export const tidy = (p: XYZ) => p.map(round) as XYZ
export const minus = (a: XYZ, b: XYZ): XYZ => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const along = (p: XYZ, d: XYZ, t: number): XYZ => [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t]
export const dot = (a: XYZ, b: XYZ) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const size = (a: XYZ) => Math.sqrt(dot(a, a))
export const unit = (a: XYZ): XYZ => {
  const n = size(a)
  return n ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0]
}
const shallow = Math.sin((routeLimits.runDegrees * Math.PI) / 180)

const tooMuch = (message: string) => new Refusal('too_much_work', message, 'request')
const reduce =
  'Give a smaller clearance or radius, split the path and check each part, or check two routes one at a time.'

export async function routeGeometry(scan: Scan) {
  const stored = scan.meshes.length ? await roomSurface(scan) : null
  const ready = stored?.indices.length ? readyMesh(scan, stored) : null
  const damaged = await damagedSections(scan)
  if (!ready && !scan.frames.length) throw nothingScanned(damaged)
  return { ready, damaged }
}
export type RouteGeometry = Awaited<ReturnType<typeof routeGeometry>>

const nothingScanned = (damaged: number) =>
  new Refusal(
    'missing_geometry',
    `This scan has no ${damaged ? 'readable ' : ''}mesh and no usable depth, so there is nothing to check a path against. ${damaged ? `${damagedNote(damaged)} ` : ''}Scan the room again.`,
    'unavailable',
  )

const span = 65536
const cellKey = (x: number, y: number, z: number) =>
  ((x + span / 2) * span + y + span / 2) * span + z + span / 2

function finder(lines: [XYZ, XYZ][], reach: number, spend: (pairs: number) => void) {
  const cell = Math.max(0.1, reach)
  const at = (v: number) => Math.floor(v / cell)
  const cells = new Map<number, number[]>()
  const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  const boxes = lines.map(([p, q], i) => {
    const box = [0, 1, 2, 3, 4, 5].map((k) =>
      k < 3 ? Math.min(p[k], q[k]) - reach : Math.max(p[k - 3], q[k - 3]) + reach,
    )
    for (let k = 0; k < 6; k++) bounds[k] = (k < 3 ? Math.min : Math.max)(bounds[k], box[k])
    for (let x = at(box[0]); x <= at(box[3]); x++)
      for (let y = at(box[1]); y <= at(box[4]); y++)
        for (let z = at(box[2]); z <= at(box[5]); z++) {
          const list = cells.get(cellKey(x, y, z))
          if (list) list.push(i)
          else cells.set(cellKey(x, y, z), [i])
        }
    return box
  })
  const all = lines.map((_, i) => i)
  const stamp = new Int32Array(lines.length)
  let turn = 0
  return (
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    use: (i: number) => void,
  ) => {
    if (
      x0 > bounds[3] ||
      y0 > bounds[4] ||
      z0 > bounds[5] ||
      x1 < bounds[0] ||
      y1 < bounds[1] ||
      z1 < bounds[2]
    )
      return
    turn++
    const visit = (list: number[] | undefined) => {
      if (!list) return
      spend(list.length)
      for (const i of list) {
        if (stamp[i] === turn) continue
        stamp[i] = turn
        const b = boxes[i]
        if (x0 > b[3] || y0 > b[4] || z0 > b[5] || x1 < b[0] || y1 < b[1] || z1 < b[2]) continue
        use(i)
      }
    }
    const [i0, j0, k0, i1, j1, k1] = [at(x0), at(y0), at(z0), at(x1), at(y1), at(z1)]
    if ((i1 - i0 + 1) * (j1 - j0 + 1) * (k1 - k0 + 1) > 4 * cells.size) return visit(all)
    for (let x = i0; x <= i1; x++)
      for (let y = j0; y <= j1; y++) for (let z = k0; z <= k1; z++) visit(cells.get(cellKey(x, y, z)))
  }
}

function eachNear(
  ready: RouteGeometry['ready'],
  cells: Element[],
  lines: [XYZ, XYZ][],
  reach: number,
  spend: (pairs: number) => void,
  use: (i: number, e: Element) => void,
) {
  const find = finder(lines, reach, spend)
  if (ready) {
    const { mesh, normals } = ready
    const { positions: p, indices } = mesh
    const corner = (i: number): XYZ => [p[3 * indices[i]], p[3 * indices[i] + 1], p[3 * indices[i] + 2]]
    for (let i = 0; i < indices.length; i += 3) {
      const a = 3 * indices[i],
        b = 3 * indices[i + 1],
        c = 3 * indices[i + 2]
      let element: Element | null = null
      find(
        Math.min(p[a], p[b], p[c]),
        Math.min(p[a + 1], p[b + 1], p[c + 1]),
        Math.min(p[a + 2], p[b + 2], p[c + 2]),
        Math.max(p[a], p[b], p[c]),
        Math.max(p[a + 1], p[b + 1], p[c + 1]),
        Math.max(p[a + 2], p[b + 2], p[c + 2]),
        (line) => {
          if (!element) {
            const corners = [corner(i), corner(i + 1), corner(i + 2)]
            element = {
              from: 'mesh',
              normal: [normals[i], normals[i + 1], normals[i + 2]],
              corners,
              centre: corners[0],
              reach: Math.max(size(minus(corners[1], corners[0])), size(minus(corners[2], corners[0]))),
              label: mesh.categories[i / 3],
              count: routeLimits.readings,
              thin: false,
              loose: false,
            }
          }
          if (size(element.normal)) use(line, element)
        },
      )
    }
  }
  for (const e of cells) {
    const [x, y, z] = e.centre
    const r = e.reach
    find(x - r, y - r, z - r, x + r, y + r, z + r, (line) => use(line, e))
  }
}

function closestOn(e: Element, p: XYZ): XYZ {
  if (e.corners) return onTriangle(e.corners, e.normal, p)
  const flat = along(p, e.normal, -dot(minus(p, e.centre), e.normal))
  const off = minus(flat, e.centre)
  return along(e.centre, off, Math.min(1, e.reach / (size(off) || 1)))
}

function crossed(e: Element, a: XYZ, b: XYZ) {
  const ha = dot(minus(a, e.centre), e.normal),
    hb = dot(minus(b, e.centre), e.normal)
  if (ha >= 0 === hb >= 0) return null
  const share = ha / (ha - hb)
  const point = along(a, minus(b, a), share)
  return e.corners && within(e.corners, point) ? { point, share, inward: ha >= 0 } : null
}

function approach(e: Element, a: XYZ, b: XYZ) {
  const hit = crossed(e, a, b)
  if (hit) return { gap: 0, point: hit.point }
  let best = { gap: Infinity, point: a }
  for (const t of [0, 0.5, 1]) {
    const from = along(a, minus(b, a), t)
    const point = closestOn(e, from)
    const gap = size(minus(from, point))
    if (gap < best.gap) best = { gap, point }
  }
  return best
}

function apart(e: Element, a: XYZ, b: XYZ, limit: number) {
  const from = minus(a, e.centre),
    to = minus(b, e.centre)
  if (!e.corners) {
    const reach = limit + e.reach + size(minus(b, a))
    return dot(from, from) > reach * reach
  }
  const ha = dot(from, e.normal),
    hb = dot(to, e.normal)
  return ha > 0 === hb > 0 && Math.min(Math.abs(ha), Math.abs(hb)) >= limit
}

type Depths = { width: number; height: number; depth: Float32Array; confidence: Uint8Array }

async function depthsOf(scan: Scan, f: Frame): Promise<Depths> {
  const pixels = f.width * f.height
  const data = await scan.source.bytes(f.offset, 5 * pixels)
  return {
    width: f.width,
    height: f.height,
    depth: new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + 4 * pixels) as ArrayBuffer),
    confidence: data.subarray(4 * pixels, 5 * pixels),
  }
}

const sigma = (d: number, level: number) =>
  (sizeLimits.depthSigmaMetres + sizeLimits.depthSigmaPerMetre * d) * sizeLimits.confidenceFactor[level]

function trusted({ depth, confidence }: Depths, at: number) {
  const level = confidence[at]
  const d = depth[at]
  return level > 0 && level <= 2 && d > 0 && d < Infinity ? d : 0
}

function beyond(data: Depths, d: number, at: number) {
  let least = Infinity
  for (let row = -data.width; row <= data.width; row += data.width)
    for (let j = at + row - 1; j <= at + row + 1; j++) {
      const seen = trusted(data, j)
      if (!seen) return -Infinity
      least = Math.min(least, (seen - d) / sigma(d, data.confidence[j]))
    }
  return least
}

function facing(data: Depths, f: Frame, x: number, y: number, d: number) {
  const { width: w, height: h, depth } = data
  const at = y * w + x
  const flat = Math.max(0.03, 5 * sigma(d, 2))
  const across = f.imageWidth / w / f.intrinsics[0],
    down = f.imageHeight / h / f.intrinsics[1]
  const u = (x * f.imageWidth) / w / f.intrinsics[0] - f.intrinsics[2] / f.intrinsics[0],
    v = f.intrinsics[3] / f.intrinsics[1] - (y * f.imageHeight) / h / f.intrinsics[1]
  let local: XYZ = [-u, -v, 1]
  let loose = true
  for (const k of [3, 2]) {
    if (x < k || y < k || x >= w - k || y >= h - k) continue
    const [l, r, t, b] = [depth[at - k], depth[at + k], depth[at - k * w], depth[at + k * w]]
    if (!(l > 0 && r > 0 && t > 0 && b > 0)) continue
    if (Math.abs(l + r - 2 * d) > flat || Math.abs(t + b - 2 * d) > flat) continue
    const a: XYZ = [(u + k * across) * r - (u - k * across) * l, v * (r - l), l - r]
    const c: XYZ = [u * (t - b), (v + k * down) * t - (v - k * down) * b, b - t]
    const n: XYZ = [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]]
    if (n[2] - n[0] * u - n[1] * v > 0) {
      local = n
      loose = false
      break
    }
  }
  const [x0, y0, z0] = unit(local)
  const m = f.pose
  const normal: XYZ = [
    m[0] * x0 + m[4] * y0 + m[8] * z0,
    m[1] * x0 + m[5] * y0 + m[9] * z0,
    m[2] * x0 + m[6] * y0 + m[10] * z0,
  ]
  return { normal, loose }
}

function windowOf(f: Frame, places: XYZ[], reach: number) {
  const { width: w, height: h, pose: m } = f
  const [fx, fy, cx, cy] = f.intrinsics
  const [sx, sy] = [w / f.imageWidth, h / f.imageHeight]
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity
  for (const p of places) {
    const dx = p[0] - m[12],
      dy = p[1] - m[13],
      dz = p[2] - m[14]
    const d = -(m[8] * dx + m[9] * dy + m[10] * dz)
    if (d < depthReach.near - reach || d > depthReach.far + reach) continue
    if (d < 1.5 * reach) return { x0: 0, y0: 0, x1: w - 1, y1: h - 1 }
    const u = (m[0] * dx + m[1] * dy + m[2] * dz) / d,
      v = (m[4] * dx + m[5] * dy + m[6] * dz) / d
    const wide = (reach * (1 + Math.abs(u))) / (d - reach),
      high = (reach * (1 + Math.abs(v))) / (d - reach)
    x0 = Math.min(x0, (cx + fx * (u - wide)) * sx)
    x1 = Math.max(x1, (cx + fx * (u + wide)) * sx)
    y0 = Math.min(y0, (cy - fy * (v + high)) * sy)
    y1 = Math.max(y1, (cy - fy * (v - high)) * sy)
  }
  const box = {
    x0: Math.max(0, Math.floor(x0)),
    y0: Math.max(0, Math.floor(y0)),
    x1: Math.min(w - 1, Math.ceil(x1)),
    y1: Math.min(h - 1, Math.ceil(y1)),
  }
  return box.x0 <= box.x1 && box.y0 <= box.y1 ? box : null
}

async function readingsNear(scan: Scan, nodes: XYZ[], reach: number, cell: number, spent: Spent) {
  const low = [0, 1, 2].map((k) => nodes.reduce((n, p) => Math.min(n, p[k]), Infinity) - reach - cell),
    high = [0, 1, 2].map((k) => nodes.reduce((n, p) => Math.max(n, p[k]), -Infinity) + reach + cell)
  let block = 0.05
  const blocks = () => low.map((v, k) => Math.ceil((high[k] - v) / block))
  while (blocks().reduce((n, v) => n * v, 1) > 2e7) block *= 1.25
  const [bx, by, bz] = blocks()
  const wanted = new Uint8Array(bx * by * bz)
  const places: XYZ[] = []
  for (const [i, p] of nodes.entries()) {
    const last = places.at(-1)
    if (last && i < nodes.length - 1 && size(minus(p, last)) < 0.04) continue
    places.push(p)
    const [i0, j0, k0, i1, j1, k1] = [-1, 1].flatMap((side) =>
      p.map((v, k) => Math.floor((v + side * (reach + 0.04) - low[k]) / block)),
    )
    for (let x = Math.max(0, i0); x <= Math.min(bx - 1, i1); x++)
      for (let y = Math.max(0, j0); y <= Math.min(by - 1, j1); y++)
        for (let z = Math.max(0, k0); z <= Math.min(bz - 1, k1); z++) wanted[(x * by + y) * bz + z] = 1
  }
  const [, cy, cz] = low.map((v, k) => Math.ceil((high[k] - v) / cell) + 1)
  const [perBlock, perCell] = [1 / block, 1 / cell]
  const index = new Map<number, number>()
  const crowds = new Uint32Array(1 << 22)
  type Cell = {
    sum: XYZ
    normal: XYZ
    count: number
    frames: number
    last: number
    level: number
    loose: boolean
    key: number
  }
  const cells: Cell[] = []
  let usable = false
  const windows = scan.frames.map((f) => {
    const window = windowOf(f, places, reach + 0.04 + 2 * block)
    if (window) spent.readings += (window.x1 - window.x0 + 1) * (window.y1 - window.y0 + 1)
    return window
  })
  if (spent.readings > work.readings)
    throw tooMuch(`This path has more depth readings around it than Kumo checks at once. ${reduce}`)
  for (const [n, f] of scan.frames.entries()) {
    const window = windows[n]
    if (!window) continue
    const data = await depthsOf(scan, f)
    const { width: w, height: h } = f
    const [fx, fy, ox, oy] = f.intrinsics
    const m = f.pose
    for (let y = window.y0; y <= window.y1; y++) {
      const v = (oy - (y * f.imageHeight) / h) / fy
      const [ax, ay, az] = [m[4] * v - m[8], m[5] * v - m[9], m[6] * v - m[10]]
      for (let x = window.x0; x <= window.x1; x++) {
        const at = y * w + x
        const d = trusted(data, at)
        if (!d) continue
        usable = true
        if (d < depthReach.near || d > depthReach.far) continue
        const u = ((x * f.imageWidth) / w - ox) / fx
        const px = m[12] + d * (m[0] * u + ax) - low[0],
          py = m[13] + d * (m[1] * u + ay) - low[1],
          pz = m[14] + d * (m[2] * u + az) - low[2]
        if (!(px > 0 && py > 0 && pz > 0)) continue
        const i = (px * perBlock) | 0,
          j = (py * perBlock) | 0,
          k = (pz * perBlock) | 0
        if (i >= bx || j >= by || k >= bz || !wanted[(i * by + j) * bz + k]) continue
        const a = (px * perCell) | 0,
          b = (py * perCell) | 0,
          e = (pz * perCell) | 0
        const crowd =
          (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(e, 83492791)) & (crowds.length - 1)
        const crowded = crowds[crowd] >= work.crowded
        if (crowded && (3 * x + 5 * y + n) % work.thinning) continue
        const weight = crowded ? work.thinning : 1
        crowds[crowd]++
        const { normal, loose } = facing(data, f, x, y, d)
        const size = normal.map(Math.abs)
        const axis = size[0] > size[1] && size[0] > size[2] ? 0 : size[1] > size[2] ? 1 : 2
        const side = 2 * axis + (normal[axis] > 0 ? 1 : 0) + (loose ? 6 : 0)
        const key = ((a * cy + b) * cz + e) * sides + side
        let slot = index.get(key)
        if (slot === undefined) {
          slot = cells.length
          if (slot >= work.cells)
            throw tooMuch(`This path runs past more scanned surface than Kumo checks at once. ${reduce}`)
          index.set(key, slot)
          cells.push({
            sum: [0, 0, 0],
            normal: [0, 0, 0],
            count: 0,
            frames: 0,
            last: -1,
            level: 0,
            loose,
            key,
          })
        }
        const c = cells[slot]
        c.sum[0] += weight * px
        c.sum[1] += weight * py
        c.sum[2] += weight * pz
        for (let q = 0; q < 3; q++) c.normal[q] += weight * normal[q]
        c.count += weight
        c.level = Math.max(c.level, data.confidence[at])
        if (c.last !== n) c.frames += weight
        c.last = n
      }
    }
  }
  for (const f of scan.frames) {
    if (usable) break
    const data = await depthsOf(scan, f)
    usable = data.depth.some((_, at) => trusted(data, at) > 0)
  }
  const counts = Float64Array.from(cells, (c) => c.count).sort()
  const dense = counts[Math.floor(0.99 * counts.length)] ?? 0
  const outweighed = (c: Cell) => {
    const least = routeLimits.outweighed * c.count
    if (least > dense) return false
    const normal = unit(c.normal)
    const place = Math.floor(c.key / sides)
    for (const [axis, stride] of [cy * cz, cz, 1].entries())
      for (const step of [-3, -2, -1, 1, 2, 3])
        for (const side of [2 * axis, 2 * axis + 1]) {
          const other = index.get((place + step * stride) * sides + side)
          if (other === undefined || cells[other].count < least) continue
          if (dot(unit(cells[other].normal), normal) > 0) return true
        }
    return false
  }
  const elements = cells
    .filter((c) => !outweighed(c))
    .map((c): Element & { frames: number } => {
      let count = c.count
      if (count < routeLimits.readings) {
        const place = Math.floor(c.key / sides)
        for (const dx of [-1, 0, 1])
          for (const dy of [-1, 0, 1])
            for (const dz of [-1, 0, 1])
              for (let side = 0; side < sides; side++) {
                const other = index.get((place + (dx * cy + dy) * cz + dz) * sides + side)
                if (other !== undefined && cells[other] !== c) count += cells[other].count
              }
      }
      return {
        from: 'depth',
        normal: unit(c.normal),
        corners: null,
        centre: c.sum.map((v, k) => v / c.count + low[k]) as XYZ,
        reach: 0.75 * cell,
        label: c.level,
        count: c.count,
        thin: count < routeLimits.readings,
        loose: c.loose,
        frames: Math.min(c.frames, scan.frames.length),
      }
    })
  return { usable, cells: elements, facing: windows.flatMap((w, i) => (w ? [i] : [])) }
}

function projector(f: Frame) {
  const [fx, fy, cx, cy] = f.intrinsics
  const m = f.pose
  const { width: w, height: h } = f
  const seen = { d: 0, x: 0, y: 0, at: 0 }
  return (p: XYZ) => {
    const dx = p[0] - m[12],
      dy = p[1] - m[13],
      dz = p[2] - m[14]
    const d = -(m[8] * dx + m[9] * dy + m[10] * dz)
    if (d < 0.05) return null
    seen.d = d
    seen.x = cx + (fx * (m[0] * dx + m[1] * dy + m[2] * dz)) / d
    seen.y = cy - (fy * (m[4] * dx + m[5] * dy + m[6] * dz)) / d
    const gx = Math.round((seen.x * w) / f.imageWidth),
      gy = Math.round((seen.y * h) / f.imageHeight)
    if (gx < 1 || gy < 1 || gx > w - 2 || gy > h - 2) return null
    seen.at = gy * w + gx
    return seen
  }
}

const fromMiddle = (f: Frame, x: number, y: number) =>
  Math.hypot(x / f.imageWidth - 0.5, y / f.imageHeight - 0.5)

function viewsOf(scan: Scan, spans: Span[]) {
  return scan.frames.flatMap((f, index) => {
    const project = projector(f)
    let any = false
    for (const s of spans) if (project(s.points[0])) any = s.image = true
    return any ? [index] : []
  })
}

async function look(
  scan: Scan,
  spans: Span[],
  cells: (Element & { frames: number })[],
  facing: number[],
  viewing: number[],
) {
  const through = new Uint16Array(cells.length)
  const doubtful = [...cells.keys()].filter((i) => cells[i].frames < shares.real * facing.length)
  const looks = Math.min(
    work.carvingFrames[1],
    Math.max(work.carvingFrames[0], work.carving / Math.max(1, doubtful.length)),
  )
  const every = Math.max(1, facing.length / looks)
  const carvers = new Set(facing.filter((_, i) => Math.floor(i / every) !== Math.floor((i - 1) / every)))
  const points = spans.reduce((n, s) => n + s.points.length, 0)
  const watch = Math.max(1, (viewing.length * points) / work.samples)
  const watched = new Set(viewing.filter((_, i) => Math.floor(i / watch) !== Math.floor((i - 1) / watch)))
  for (const [index, f] of scan.frames.entries()) {
    const [carve, sample] = [carvers.has(index), watched.has(index)]
    if (!carve && !sample) continue
    const data = await depthsOf(scan, f)
    const project = projector(f)
    if (carve) {
      for (const i of doubtful) {
        const seen = project(cells[i].centre)
        if (seen && beyond(data, seen.d, seen.at) >= 3) through[i]++
      }
    }
    if (!sample) continue
    for (const s of spans)
      for (let k = 0; k < s.points.length; k++) {
        if (k && s.open[k] === 2) continue
        const seen = project(s.points[k])
        if (!seen) {
          if (!k) break
          continue
        }
        const past = beyond(data, seen.d, seen.at)
        if (past >= 3) {
          s.open[k] = 2
          if (!k) s.passed++
        } else if (past >= -2) s.open[k] = Math.max(1, s.open[k])
        if (k) continue
        const d = trusted(data, seen.at)
        if (!d) continue
        s.depth = true
        if (seen.d - d <= 2 * sigma(seen.d, data.confidence[seen.at])) s.shown = true
        else {
          const off = fromMiddle(f, seen.x, seen.y)
          if (!s.hidden || off < s.hidden.off)
            s.hidden = {
              frame: index,
              x: seen.x,
              y: seen.y,
              off,
              world: unproject(f, seen.at % f.width, Math.floor(seen.at / f.width), d),
            }
        }
      }
  }
  if (watched.size < viewing.length) for (const s of spans) s.skipped = true
  return cells.flatMap((cell, i) => {
    const share = (cell.frames * carvers.size) / Math.max(1, through[i] * facing.length)
    if (share < shares.stray && through[i] >= routeLimits.readings) return []
    return share < shares.real ? [{ ...cell, thin: true }] : [cell]
  })
}

export async function surroundings(
  scan: Scan,
  { ready, damaged }: RouteGeometry,
  points: XYZ[],
  reachMetres: number,
  spent: Spent = { pairs: 0, readings: 0 },
) {
  const spans = points.map(
    (point, a): Span => ({
      a,
      b: a + 1,
      points: [point],
      open: new Uint8Array(1),
      passed: 0,
      shown: false,
      image: false,
      depth: false,
      skipped: false,
      hidden: null,
    }),
  )
  const viewing = viewsOf(scan, spans)
  const read = await readingsNear(scan, points, reachMetres, 0.02, spent)
  if (!ready && !read.usable) throw nothingScanned(damaged)
  const cells = await look(scan, spans, read.cells, read.facing, viewing)
  return { cells, spans }
}

function facesAt(node: XYZ, lists: (Element[] | undefined)[], range: number, sided: boolean) {
  const { surfaceMetres, readings, errorMetres } = routeLimits
  type Part = { e: Element; normal: XYZ }
  const groups: { from: Element['from']; loose: boolean; sum: XYZ; parts: Part[] }[] = []
  const seen = new Set<Element>()
  for (const list of lists)
    for (const e of list ?? []) {
      if (e.thin || seen.has(e)) continue
      seen.add(e)
      const mesh = e.from === 'mesh'
      const signed = dot(minus(node, e.centre), e.normal)
      if (Math.abs(signed) > range) continue
      const gap = size(minus(node, closestOn(e, node)))
      if (gap * gap - signed * signed > (mesh ? stepMetres : surfaceMetres) ** 2) continue
      const normal = mesh && !sided && signed < 0 ? (e.normal.map((v) => -v) as XYZ) : e.normal
      const group = groups.find(
        (g) => g.from === e.from && g.loose === e.loose && dot(unit(g.sum), normal) > matching,
      )
      if (group) {
        group.sum = along(group.sum, normal, mesh ? 1e-3 : e.count)
        group.parts.push({ e, normal })
      } else
        groups.push({
          from: e.from,
          loose: e.loose,
          sum: along([0, 0, 0], normal, mesh ? 1 : e.count),
          parts: [{ e, normal }],
        })
    }
  const weights = groups.map(({ parts }) => parts.reduce((n, { e }) => n + e.count, 0))
  const minor = groups.map((g, i) =>
    groups.some(
      (o, k) =>
        o.from === 'depth' &&
        g.from === 'depth' &&
        o.loose === g.loose &&
        weights[k] > 3 * weights[i] &&
        dot(unit(o.sum), unit(g.sum)) > 0.2,
    ),
  )
  const faces = groups.flatMap(({ from, loose, sum, parts }, i): Face[] => {
    if (minor[i]) return []
    if (from === 'mesh') {
      let best: { part: Part; at: XYZ; gap: number } | null = null
      for (const part of parts) {
        const at = closestOn(part.e, node)
        const gap = size(minus(node, at))
        if (!best || gap < best.gap) best = { part, at, gap }
      }
      if (!best) return []
      const { part, at } = best
      const height = dot(minus(node, part.e.centre), part.normal)
      return [
        {
          from,
          normal: part.normal,
          on: along(node, part.normal, -height),
          middle: at,
          height,
          count: readings,
          covered: true,
          loose,
          element: part.e,
        },
      ]
    }
    const normal = unit(sum)
    let weight = 0,
      height = 0,
      count = 0,
      covered = false,
      nearest = Infinity,
      element = parts[0].e
    let middle: XYZ = [0, 0, 0]
    for (const { e } of parts) {
      const off = minus(node, e.centre)
      const up = dot(off, normal)
      const aside = Math.sqrt(Math.max(0, dot(off, off) - up * up))
      if (aside > surfaceMetres + e.reach) continue
      const w = e.count * Math.exp(-((aside / 0.012) ** 2))
      weight += w
      height += w * up
      middle = along(middle, e.centre, e.count)
      count += e.count
      if (aside <= 2 * e.reach) covered = true
      if (aside < nearest) {
        nearest = aside
        element = e
      }
    }
    if (count < readings || !weight) return []
    height /= weight
    return [
      {
        from,
        normal,
        on: along(node, normal, -height),
        middle: along([0, 0, 0], middle, 1 / count),
        height,
        count,
        covered,
        loose,
        element,
      },
    ]
  })
  const partOf = (f: Face, g: Face) =>
    f !== g &&
    !g.loose &&
    g.covered &&
    (f.loose || (f.from === 'depth' && g.from === 'depth' && g.count > f.count)) &&
    dot(f.normal, g.normal) > 0.2 &&
    Math.abs(dot(minus(f.middle, g.on), g.normal)) <= errorMetres
  return faces.filter((f) => !faces.some((g) => partOf(f, g)))
}

const alike = (a: XYZ, b: XYZ) => dot(a, b) > matching
const infront = (f: Face) => f.height >= -contactMetres

function supportsOf(faces: Face[][], directions: XYZ[], arc: Float64Array, radius: number) {
  const { runMetres, surfaceMetres, errorMetres } = routeLimits
  const last = faces.length - 1
  const flat = faces.map((list, i) =>
    list.filter(
      (f) =>
        f.covered &&
        !f.loose &&
        f.height >= -errorMetres &&
        f.height <= radius + surfaceMetres &&
        radius - f.height <= surfaceMetres &&
        [directions[i - 1], directions[i]].some((u) => u && Math.abs(dot(u, f.normal)) <= shallow),
    ),
  )
  const least = 0.8 * Math.min(runMetres, arc[last])
  return flat.map((list, from) =>
    list.filter(({ normal }) => {
      let total = 0
      for (const way of [-1, 1]) {
        let misses = 0
        for (let i = from + way; i >= 0 && i <= last && misses < 3 && total < least; i += way) {
          misses = flat[i].some((f) => alike(f.normal, normal)) ? 0 : misses + 1
          if (!misses) total += Math.abs(arc[i] - arc[i - way])
        }
      }
      return total >= least
    }),
  )
}

type Crossing = { at: number; piece: number; point: XYZ; inward: boolean; element: Element; normal: XYZ }

function meshCrossings(nodes: XYZ[], arc: Float64Array, near: Element[][]) {
  const found: Crossing[] = []
  for (const [i, list] of near.entries())
    for (const e of list) {
      if (e.from !== 'mesh') continue
      const hit = crossed(e, nodes[i], nodes[i + 1])
      if (!hit) continue
      const at = arc[i] + hit.share * (arc[i + 1] - arc[i])
      found.push({ at, piece: i, point: hit.point, inward: hit.inward, element: e, normal: e.normal })
    }
  return found
}

function depthCrossings(nodes: XYZ[], arc: Float64Array, faces: Face[][]) {
  const found: Crossing[] = []
  for (let i = 0; i + 1 < nodes.length; i++)
    for (const f of faces[i]) {
      if (f.from !== 'depth' || f.loose) continue
      const after = faces[i + 1].find((g) => g.from === 'depth' && !g.loose && alike(g.normal, f.normal))
      if (!after || f.height >= 0 === after.height >= 0 || !(f.covered || after.covered)) continue
      const beside = faces[i].some(
        (g) =>
          !alike(g.normal, f.normal) &&
          g.covered &&
          infront(g) &&
          faces[i + 1].some((o) => o.covered && infront(o) && alike(o.normal, g.normal)) &&
          dot(minus(f.middle, g.on), g.normal) < 2 * contactMetres,
      )
      if (beside) continue
      const share = f.height / (f.height - after.height)
      found.push({
        at: arc[i] + share * (arc[i + 1] - arc[i]),
        piece: i,
        point: along(nodes[i], minus(nodes[i + 1], nodes[i]), share),
        inward: f.height >= 0,
        element: f.element,
        normal: f.normal,
      })
    }
  return found
}

function settle(
  crossings: Crossing[],
  pieces: Piece[],
  depthAt: (node: number, normal: XYZ) => number,
  sided: boolean,
) {
  const block = ({ piece, element, point }: Crossing) => {
    pieces[piece].collision ??= { kind: 'passes_through', element, point, gap: 0 }
  }
  const doubt = (from: number, to: number) => {
    for (let i = Math.max(0, from); i <= to; i++) pieces[i].reason ??= 'too_close'
  }
  const deepest = (from: number, to: number, normal: XYZ) => {
    let most = 0
    for (let node = from; node <= to; node++) most = Math.max(most, depthAt(node, normal))
    return most
  }
  const shallowBetween = (from: number, to: number, normal: XYZ) => {
    const deep = deepest(from + 1, to, normal)
    if (deep > routeLimits.errorMetres) return false
    if (deep > contactMetres) doubt(from, to)
    return true
  }
  let open: Crossing | null = null,
    since = -1,
    before: Crossing | null = null
  for (const c of crossings.sort((a, b) => a.at - b.at || Number(b.inward) - Number(a.inward))) {
    if (!sided) {
      block(c)
      continue
    }
    const repeat: boolean =
      !!before && c.at - before.at < 1e-6 && c.inward === before.inward && alike(c.normal, before.normal)
    before = c
    if (repeat) continue
    if (c.inward) {
      open ??= c
      continue
    }
    if (!open) {
      if (!shallowBetween(since, c.piece, c.normal)) block(c)
    } else if (!alike(open.normal, c.normal) || !shallowBetween(open.piece, c.piece, open.normal)) {
      block(open)
      block(c)
    }
    open = null
    since = c.piece
  }
  if (open && !shallowBetween(open.piece, pieces.length - 1, open.normal)) block(open)
}

function behindFaces(pieces: Piece[], arc: Float64Array, faces: Face[][]) {
  const { errorMetres, solidMetres } = routeLimits
  const last = faces.length - 1
  const inner = faces.map((list) => {
    const hidden = list.filter(
      (f) =>
        f.covered &&
        !infront(f) &&
        !list.some(
          (g) => g.covered && infront(g) && dot(minus(f.middle, g.on), g.normal) < 2 * contactMetres,
        ),
    )
    return hidden.sort((a, b) => b.height - a.height)[0] ?? null
  })
  const extent = (from: number, f: Face) => {
    const ends = [from, from]
    for (const [k, way] of [-1, 1].entries())
      while (
        ends[k] + way >= 0 &&
        ends[k] + way <= last &&
        arc[ends[1]] - arc[ends[0]] <= solidMetres &&
        faces[ends[k] + way].some((g) => g.covered && g.from === f.from && alike(g.normal, f.normal))
      )
        ends[k] += way
    return { small: arc[ends[1]] - arc[ends[0]] <= solidMetres && ends[0] > 0 && ends[1] < last }
  }
  for (const [node, f] of inner.entries()) {
    const around = [pieces[node - 1], pieces[node]].filter((p) => p)
    if (f) {
      const small =
        f.height > -routeLimits.surfaceMetres &&
        (f.height <= -doubtMetres ||
          !(f.loose || faces[node].some((g) => g.from === 'mesh' && g.covered && infront(g)))) &&
        extent(node, f).small
      for (const piece of around) {
        if (small)
          piece.collision ??= {
            kind: 'passes_through',
            element: f.element,
            point: tidy(f.on),
            gap: Math.max(0, -f.height),
          }
        else piece.reason ??= -f.height <= errorMetres ? 'too_close' : 'uncertain'
      }
      continue
    }
    const mesh = faces[node].some((g) => g.from === 'mesh')
    const close = faces[node].some(
      (g) =>
        g.from === 'depth' &&
        g.covered &&
        (g.loose
          ? Math.abs(g.height) < doubtMetres
          : infront(g) && g.height < doubtMetres && !mesh && extent(node, g).small),
    )
    if (close) for (const piece of around) piece.reason ??= 'too_close'
  }
}

function around(u: XYZ, radius: number) {
  if (radius <= 0.01) return [[0, 0, 0] as XYZ]
  const side = unit(Math.abs(u[1]) < 0.9 ? [u[2], 0, -u[0]] : [0, u[2], -u[1]])
  const other: XYZ = [
    u[1] * side[2] - u[2] * side[1],
    u[2] * side[0] - u[0] * side[2],
    u[0] * side[1] - u[1] * side[0],
  ]
  const { sampleMetres } = routeLimits
  const rings = Math.ceil(radius / sampleMetres)
  return [
    [0, 0, 0] as XYZ,
    ...Array.from({ length: rings }, (_, i) => (radius * (i + 1)) / rings).flatMap((r) => {
      const count = Math.max(8, Math.ceil((2 * Math.PI * r) / sampleMetres))
      return Array.from({ length: count }, (_, k) => {
        const turn = (2 * Math.PI * k) / count
        return along(along([0, 0, 0], side, r * Math.cos(turn)), other, r * Math.sin(turn))
      })
    }),
  ]
}

type Ground = Face & { rough: number; usual: number }
type Lie = { standing: Ground[]; left: Ground[] }

const footOn = (f: Plane, p: XYZ) => along(p, f.normal, -dot(minus(p, f.on), f.normal))

function belongs(f: Face, e: Element, p: XYZ, sided: boolean) {
  const { normal: n, on } = f
  const turn = dot(e.normal, n)
  if ((sided || e.from === 'depth' ? turn : Math.abs(turn)) <= matching) return false
  const [low, high] = [-routeLimits.surfaceMetres, routeLimits.bumpMetres]
  const base = dot(on, n)
  if (e.corners) {
    let above = 0,
      under = 0
    for (const q of e.corners) {
      const height = dot(q, n) - base
      if (height > high) above++
      else if (height < low) under++
    }
    if (!above && !under) return true
    if (above === 3 || under === 3) return false
  } else if (Math.abs(dot(e.centre, n) - base) > 2 * e.reach + routeLimits.surfaceMetres) return false
  const height = dot(closestOn(e, p), n) - base
  return height >= low && height <= high
}

function reaches(own: Element[], f: Face, p: XYZ, within: number) {
  const foot = footOn(f, p)
  return own.some((e) => {
    const far = minus(e.centre, foot)
    const limit = within + e.reach + routeLimits.surfaceMetres
    if (dot(far, far) > limit * limit) return false
    const off = minus(closestOn(e, foot), foot)
    const height = dot(off, f.normal)
    return dot(off, off) - height * height <= within * within
  })
}

function levelled(f: Face, own: Element[], p: XYZ): Ground {
  const parts = own.filter((e) => e.from === f.from)
  const meshed = own.filter((e) => e.from === 'mesh')
  const guide = meshed.length ? meshed : parts
  const facing = (e: Element, normal: XYZ) => Math.abs(dot(e.normal, normal))
  let normal = f.normal,
    most = 0
  const every = Math.max(1, Math.floor(guide.length / 12))
  const voters = guide.filter((_, i) => i % Math.ceil(guide.length / 240) === 0)
  for (let i = 0; i < guide.length; i += every) {
    const shared = voters.reduce((n, e) => (facing(e, guide[i].normal) > 0.97 ? n + e.count : n), 0)
    if (shared <= most) continue
    most = shared
    normal = guide[i].normal
  }
  if (dot(normal, f.normal) < 0) normal = along([0, 0, 0], normal, -1)
  for (const least of [0.97, 0.99]) {
    const sum = guide.reduce(
      (n, e) =>
        facing(e, normal) > least ? along(n, e.normal, e.count * Math.sign(dot(e.normal, normal))) : n,
      [0, 0, 0] as XYZ,
    )
    if (size(sum)) normal = unit(sum)
  }
  let height = 0,
    weight = 0,
    square = 0
  const flat = parts.filter((e) => facing(e, normal) > 0.9)
  for (const e of flat) {
    const off = minus(p, closestOn(e, p))
    const up = dot(off, normal)
    const share = e.count * Math.exp((up * up - dot(off, off)) / routeLimits.runMetres ** 2)
    height += share * up
    weight += share
  }
  height = weight < routeLimits.readings ? f.height : height / weight
  const plane = { ...f, normal, height, on: along(p, normal, -height) }
  const readings = own.filter((e) => e.from === 'depth' && facing(e, normal) > 0.9)
  const usual = readings.reduce((n, e) => n + e.count, 0) / Math.max(1, readings.length)
  for (const e of readings) square += dot(minus(e.centre, plane.on), normal) ** 2
  return { ...plane, usual, rough: Math.sqrt(square / Math.max(1, readings.length)) }
}

function standsOn(own: Element[], f: Face, p: XYZ) {
  const foot = footOn(f, p)
  if (
    reaches(
      own.filter((e) => e.from === 'mesh'),
      f,
      p,
      stepMetres / 2,
    )
  )
    return true
  const around = own.flatMap((e) => {
    if (e.from === 'mesh') return []
    const off = minus(e.centre, foot)
    const flat = along(off, f.normal, -dot(off, f.normal))
    return size(flat) <= 3.4 * e.reach ? [{ flat, count: e.count, cell: e.reach / 0.75 }] : []
  })
  if (around.length < routeLimits.readings) return false
  const inward = unit(around.reduce((sum, { flat }) => along(sum, flat, 1), [0, 0, 0] as XYZ))
  const usual = around.reduce((n, { count }) => n + count, 0) / around.length
  return around.some(({ flat, count, cell }) => {
    const back = dot(flat, inward)
    return (
      back <= -0.4 * cell && count >= shares.real * usual && size(along(flat, inward, -back)) <= 1.5 * cell
    )
  })
}

export type Spent = { pairs: number; readings: number }

export async function inspect(
  scan: Scan,
  { ready, damaged }: RouteGeometry,
  nodes: XYZ[],
  arc: Float64Array,
  pieces: Piece[],
  { radius, clearance }: { radius: number; clearance: number },
  spent: Spent,
) {
  const { surfaceMetres, bumpMetres, errorMetres, solidMetres, endMetres, endShare, sampleMetres } =
    routeLimits
  const wide = radius + clearance
  const last = pieces.length
  const total = arc[last]
  const sided = !ready || ready.winding.facing === 'kept' || ready.winding.facing === 'reversed'
  const directions = pieces.map((p) => unit(minus(nodes[p.b], nodes[p.a])))
  const spend = (n: number) => {
    spent.pairs += n
    if (spent.pairs > work.pairs)
      throw tooMuch(`This path meets too much scanned surface to check at once. ${reduce}`)
  }

  const every = wide <= 0.03 ? 1 : wide <= 0.1 ? 2 : Math.round(sampleMetres / stepMetres)
  const spans: Span[] = []
  for (const [i, piece] of pieces.entries()) {
    const before = spans.at(-1)
    if (before && pieces[before.a].segment === piece.segment && i - before.a < every) before.b = i + 1
    else
      spans.push({
        a: i,
        b: i + 1,
        points: [],
        open: new Uint8Array(),
        passed: 0,
        shown: false,
        image: false,
        depth: false,
        skipped: false,
        hidden: null,
      })
    piece.span = spans.length - 1
  }
  for (const s of spans) {
    const middle = along(nodes[s.a], minus(nodes[s.b], nodes[s.a]), 0.5)
    s.points = around(directions[s.a], wide).map((off) => along(middle, off, 1))
    s.open = new Uint8Array(s.points.length)
  }
  const viewing = viewsOf(scan, spans)
  const least = Math.min(work.sampleFrames, viewing.length)
  if (spans.reduce((n, s) => n + s.points.length, 0) * least > work.samples)
    throw tooMuch(`Checking this much space against ${viewing.length} frames would take too long. ${reduce}`)

  const fine = radius + 2 * surfaceMetres
  const read = await readingsNear(scan, nodes, Math.max(fine, wide), wide <= 0.05 ? 0.01 : 0.02, spent)
  if (!ready && !read.usable) throw nothingScanned(damaged)
  const cells = await look(scan, spans, read.cells, read.facing, viewing)

  const near: Element[][] = pieces.map(() => [])
  const lines = pieces.map((p): [XYZ, XYZ] => [nodes[p.a], nodes[p.b]])
  eachNear(ready, cells, lines, fine + stepMetres, spend, (i, e) => near[i].push(e))
  const faces = nodes.map((node, i) => facesAt(node, [near[i - 1], near[i]], fine, sided))
  const supports = supportsOf(faces, directions, arc, radius)

  const under = (from: Element['from']) => (node: number, normal: XYZ) => {
    const heights = faces[node]
      .filter((f) => f.from === from && !f.loose && alike(f.normal, normal))
      .map((f) => -f.height)
    return heights.length ? Math.min(...heights) : 0
  }
  settle(meshCrossings(nodes, arc, near), pieces, under('mesh'), sided)
  settle(depthCrossings(nodes, arc, faces), pieces, under('depth'), true)
  behindFaces(pieces, arc, faces)

  const reachEnd = Math.min(endMetres, endShare * total)
  const ends = ([0, last] as const).map((node, k) => {
    const face = faces[node]
      .filter((f) => f.covered && !f.loose && Math.abs(f.height) <= endMetres)
      .sort((a, b) => Math.abs(a.height) - Math.abs(b.height))[0]
    return {
      name: k ? ('finish' as const) : ('start' as const),
      node,
      face,
      out: directions[k ? last - 1 : 0],
      k,
    }
  })
  const toEnd = (i: number, k: number) => (k ? total - arc[i + 1] : arc[i])
  const onEndFace = (point: XYZ, e: Element) =>
    ends.find(({ face }) => {
      if (!face || Math.abs(dot(face.normal, e.normal)) <= matching) return false
      const out = dot(minus(point, face.on), face.normal)
      return out <= errorMetres && out >= -solidMetres
    })
  const pastEnd = (i: number, point: XYZ) =>
    ends.some(({ node, out, k }) => {
      const ahead = dot(minus(point, nodes[node]), out) * (k ? 1 : -1)
      return toEnd(i, k) <= radius && ahead >= -contactMetres
    })
  const middles = pieces.map((p) => along(nodes[p.a], minus(nodes[p.b], nodes[p.a]), 0.5))
  const grounds: Ground[][] = []
  const groundAt = (j: number) => {
    grounds[j] ??= supports[j].map((f) => {
      const seen = [...(near[j - 1] ?? []), ...(near[j] ?? [])].filter(
        (e) => !e.thin && belongs(f, e, nodes[j], sided),
      )
      return levelled(f, [...new Set(seen)], nodes[j])
    })
    return grounds[j]
  }
  const same = (f: Face, g: Face) =>
    f.from === g.from &&
    dot(f.normal, g.normal) > 0.97 &&
    Math.abs(dot(minus(f.on, g.on), g.normal)) <= errorMetres
  const lies = pieces.map(({ a, b }, i): Lie => {
    if (wide <= errorMetres) return { standing: [], left: [] }
    const found: Ground[] = []
    for (const way of [-1, 1]) {
      const from = way < 0 ? a : b
      const kept: Ground[] = []
      for (
        let j = from;
        j >= 0 && j <= last && Math.abs(arc[j] - arc[from]) <= 1.5 * wide + 2 * surfaceMetres;
        j += way
      )
        if (supports[j].some((f) => !kept.some((g) => g.from === f.from && alike(g.normal, f.normal))))
          for (const f of groundAt(j))
            if (!kept.some((g) => g.from === f.from && alike(g.normal, f.normal))) kept.push(f)
      for (const f of kept) if (!found.some((g) => same(f, g))) found.push(f)
    }
    const standing: Ground[] = [],
      left: Ground[] = []
    for (const f of found) {
      const height = dot(minus(middles[i], f.on), f.normal)
      const rests =
        height >= Math.max(radius - surfaceMetres, -errorMetres) && height <= radius + surfaceMetres
      const own = rests ? near[i].filter((e) => !e.thin && belongs(f, e, middles[i], sided)) : []
      if (rests && standsOn(own, f, middles[i])) standing.push(f)
      else left.push(f)
    }
    return { standing, left }
  })
  const sat = pieces.map((_, i) =>
    ends.flatMap(({ face, k }) => (face && toEnd(i, k) <= wide + surfaceMetres ? [face] : [])),
  )
  const planesOf = (i: number) => [...lies[i].standing, ...lies[i].left, ...sat[i]]
  const spanLines = spans.map((s): [XYZ, XYZ] => [nodes[s.a], nodes[s.b]])
  const ground: Element[][] = spans.map(() => [])
  if (wide > fine) {
    const planes = spans.map((s) => pieces.slice(s.a, s.b).flatMap((_, k) => planesOf(s.a + k)))
    eachNear(ready, cells, spanLines, wide + surfaceMetres, spend, (n, e) => {
      if (!e.thin && planes[n].some((f) => belongs(f, e, middles[spans[n].a], sided))) ground[n].push(e)
    })
  }
  const owned = new Map<Face, Element[]>()
  let owner = -1
  const ownOf = (i: number, f: Face) => {
    if (owner !== i) owned.clear()
    owner = i
    let own = owned.get(f)
    if (!own) {
      const all = wide > fine ? ground[pieces[i].span] : near[i]
      own = all.filter((e) => !e.thin && belongs(f, e, middles[i], sided))
      owned.set(f, own)
    }
    return own
  }
  const behind = (i: number, f: Face, point: XYZ) => {
    const from = dot(minus(middles[i], f.on), f.normal),
      to = dot(minus(point, f.on), f.normal)
    if (to >= 0) return reaches(ownOf(i, f), f, point, surfaceMetres)
    if (from <= 0) return true
    const through = along(middles[i], minus(point, middles[i]), from / (from - to))
    return reaches(ownOf(i, f), f, through, stepMetres)
  }
  const excused = (i: number, point: XYZ, e: Element): 'standing' | 'leaving' | 'unsure' | null => {
    const { standing, left } = lies[i]
    let unsure = false
    for (const f of standing) {
      const faint = e.from === 'depth' && 3 * e.count <= f.usual
      const height = dot(minus(point, f.on), f.normal)
      const aside = size(minus(footOn(f, point), footOn(f, middles[i])))
      const top = faint
        ? surfaceMetres
        : Math.min(surfaceMetres, Math.max(bumpMetres, 2.5 * f.rough) + 0.04 * aside)
      if (height > top) {
        if (faint && f.rough > errorMetres / 2 && height <= 2 * surfaceMetres) unsure = true
        continue
      }
      if (aside <= surfaceMetres || belongs(f, e, point, sided) || behind(i, f, point)) return 'standing'
    }
    for (const f of left) {
      const height = dot(minus(point, f.on), f.normal)
      if (height > surfaceMetres) continue
      if (
        belongs(f, e, point, sided) ||
        reaches(ownOf(i, f), f, point, 2.5 * stepMetres - 0.15 * Math.min(0, height))
      )
        return 'leaving'
    }
    return unsure ? 'unsure' : null
  }
  const better = (old: Collision | null, next: Collision) =>
    !old ||
    (old.kind === next.kind
      ? (next.element.from === 'mesh' && old.element.from !== 'mesh') ||
        (next.element.from === old.element.from && next.gap < old.gap)
      : next.kind === 'passes_through')
  const noise = (i: number, e: Element, limit: number) =>
    e.from === 'depth' &&
    [...faces[i], ...faces[i + 1]].some(
      (f) =>
        f.covered &&
        !f.loose &&
        f.height >= limit &&
        alike(f.normal, e.normal) &&
        Math.abs(dot(minus(e.centre, f.on), f.normal)) <=
          (3 * e.count <= f.element.count ? surfaceMetres : bumpMetres),
    )

  for (const [i, piece] of pieces.entries()) {
    piece.gap = fine
    for (const e of near[i]) {
      if (apart(e, nodes[i], nodes[i + 1], Math.max(piece.gap, radius + errorMetres))) continue
      const { gap, point } = approach(e, nodes[i], nodes[i + 1])
      if (e.thin) {
        const faced = [...faces[i], ...faces[i + 1]].some(
          (f) => f.covered && Math.abs(dot(minus(e.centre, f.on), f.normal)) <= bumpMetres,
        )
        if (gap < radius + errorMetres && !faced) piece.reason ??= 'uncertain'
        continue
      }
      if (gap < piece.gap || (gap === piece.gap && !piece.near)) {
        piece.gap = gap
        piece.near = e
      }
      if (gap >= radius) continue
      piece.contact = true
      const end = onEndFace(point, e)
      if (end && toEnd(i, end.k) < reachEnd) piece.end = true
      else if (pastEnd(i, point)) piece.end = true
      else if (radius - gap > errorMetres && !noise(i, e, radius)) {
        const known = excused(i, point, e)
        if (known === 'standing') continue
        if (known === 'unsure') {
          piece.reason ??= 'uncertain'
          continue
        }
        if (known === 'leaving' && e.from === 'depth') {
          const core = { ...e, reach: (2 * e.reach) / 3 }
          const slight = lies[i].left.some(
            (f) =>
              3 * e.count <= f.usual ||
              (dot(minus(point, f.on), f.normal) > 0 &&
                radius - size(minus(middles[i], footOn(f, point))) <= errorMetres),
          )
          if (slight || radius - approach(core, nodes[i], nodes[i + 1]).gap <= errorMetres) {
            piece.leaving = true
            continue
          }
        }
        const hit: Collision = { kind: 'passes_through', element: e, point, gap }
        if (better(piece.collision, hit)) piece.collision = hit
      }
    }
  }
  if (clearance > 0) {
    eachNear(ready, cells, spanLines, wide, spend, (n, e) => {
      const s = spans[n]
      const from = nodes[s.a],
        to = nodes[s.b]
      if (apart(e, from, to, wide + stepMetres / 4) || approach(e, from, to).gap >= wide + stepMetres / 4)
        return
      for (let i = s.a; i < s.b; i++) {
        const piece = pieces[i]
        const { gap, point } = approach(e, nodes[i], nodes[i + 1])
        if (gap >= wide + stepMetres / 4) continue
        piece.contact = true
        if (e.thin) {
          if (!excused(i, point, e)) piece.reason ??= 'uncertain'
          continue
        }
        if (gap < radius || gap >= wide || noise(i, e, wide)) continue
        const known = excused(i, point, e)
        if (known === 'leaving') piece.leaving = true
        if (known === 'unsure') piece.reason ??= 'uncertain'
        if (known) continue
        const end = onEndFace(point, e)
        if (end && toEnd(i, end.k) < reachEnd) {
          piece.end = true
          continue
        }
        const hit: Collision = {
          kind: 'within_clearance',
          element: e,
          point,
          gap,
          ...(end ? { endFace: end.name } : {}),
        }
        if (better(piece.collision, hit)) piece.collision = hit
      }
    })
  }

  for (const [i, piece] of pieces.entries()) {
    const s = spans[piece.span]
    piece.views = s.passed
    if (piece.collision) {
      piece.state = 'blocked'
      piece.reason = null
      continue
    }
    if (piece.reason) continue
    const planes = [...lies[i].standing, ...sat[i], ...(piece.leaving ? lies[i].left : [])]
    const free = s.open.every((v) => v === 2)
    const rest = s.points.every(
      (p, k) =>
        !k ||
        s.open[k] >= (planes.length ? 1 : 2) ||
        planes.some((f) => dot(minus(p, f.on), f.normal) <= surfaceMetres && behind(i, f, p)),
    )
    const fronts = [...faces[i], ...faces[i + 1]].filter((f) => f.covered && infront(f))
    const seen =
      fronts.some((f) => f.from === 'depth') ||
      near[i].some(
        (e) =>
          e.from === 'depth' &&
          !e.thin &&
          fronts.some(
            (f) =>
              Math.abs(dot(minus(e.centre, f.on), f.normal)) <= errorMetres &&
              size(minus(e.centre, f.on)) <= surfaceMetres,
          ),
      )
    const contact = piece.contact || piece.gap <= radius + surfaceMetres
    if (!contact && free) piece.state = 'clear'
    else if (rest && piece.leaving) piece.reason = 'leaving'
    else if (rest && (seen || (contact && s.passed)) && (contact || piece.near)) piece.state = 'touching'
    else if (!s.image) piece.reason = 'outside_view'
    else if (s.skipped && !s.shown) piece.reason = 'sampled'
    else piece.reason = !s.depth ? 'no_depth' : !s.shown ? 'hidden' : 'uncertain'
  }
  join(pieces, arc)
  return { spans, depth: read.usable }
}

function join(pieces: Piece[], arc: Float64Array) {
  const runs = () => {
    const list: { from: number; to: number; state: State }[] = []
    for (const [i, { state }] of pieces.entries()) {
      const last = list.at(-1)
      if (last?.state === state) last.to = i
      else list.push({ from: i, to: i, state })
    }
    return list
  }
  const long = ({ from, to }: { from: number; to: number }) => arc[to + 1] - arc[from]
  const set = ({ from, to }: { from: number; to: number }, change: Partial<Piece>) => {
    for (let i = from; i <= to; i++) Object.assign(pieces[i], change)
  }
  const blocked = runs().filter((r) => r.state === 'blocked')
  for (const [k, next] of blocked.entries()) {
    const gap = k && { from: blocked[k - 1].to + 1, to: next.from - 1 }
    if (!gap || long(gap) > routeLimits.solidMetres) continue
    if (pieces.slice(gap.from, gap.to + 1).some((p) => p.state === 'clear' || p.state === 'touching'))
      continue
    set(gap, { state: 'blocked', reason: null })
  }
  const rounds = runs()
  for (const [k, r] of rounds.entries())
    if (
      long(r) <= 2 * routeLimits.surfaceMetres &&
      pieces.slice(r.from, r.to + 1).every((p) => p.reason === 'leaving') &&
      rounds[k - 1]?.state === 'touching' &&
      rounds[k + 1]?.state === 'touching'
    )
      set(r, { state: 'touching', reason: null })
  const list = runs()
  for (const [k, r] of list.entries())
    if (
      (r.state === 'clear' || r.state === 'touching') &&
      long(r) < shortestSeenMetres &&
      list[k - 1]?.state === 'unknown' &&
      list[k + 1]?.state === 'unknown'
    )
      set(r, { state: 'unknown', reason: 'uncertain' })
}

export async function bestSight(scan: Scan, { point, element }: Collision): Promise<Sight | null> {
  const candidates = scan.frames.flatMap((f, frame) => {
    const seen = projector(f)(point)
    if (!seen) return []
    const sight = unit(minus([f.pose[12], f.pose[13], f.pose[14]], point))
    const off = fromMiddle(f, seen.x, seen.y) + 1 - Math.abs(dot(sight, element.normal))
    return [{ frame, x: seen.x, y: seen.y, at: seen.at, d: seen.d, off, world: point }]
  })
  candidates.sort((a, b) => a.off - b.off)
  for (const { at, d, ...sight } of candidates.slice(0, 60)) {
    const f = scan.frames[sight.frame]
    const [bytes, level] = await Promise.all([
      scan.source.bytes(f.offset + 4 * at, 4),
      scan.source.bytes(f.offset + 4 * f.width * f.height + at, 1),
    ])
    const read = new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0, true)
    if (!(level[0] > 0 && level[0] <= 2 && read > 0)) continue
    if (Math.abs(read - d) <= 2 * sigma(d, level[0]) + stepMetres) return sight
  }
  return null
}

export function classesAt(mesh: Surface, normals: Float32Array, points: XYZ[]) {
  const best = points.map(() => ({ gap: 0.05, label: -1 }))
  const { positions: p, indices } = mesh
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i]
    for (const [k, q] of points.entries()) {
      const height =
        normals[i] * (q[0] - p[a]) + normals[i + 1] * (q[1] - p[a + 1]) + normals[i + 2] * (q[2] - p[a + 2])
      if (Math.abs(height) >= best[k].gap) continue
      const corners = [0, 1, 2].map((n): XYZ => {
        const c = 3 * indices[i + n]
        return [p[c], p[c + 1], p[c + 2]]
      })
      const gap = size(minus(q, onTriangle(corners, [normals[i], normals[i + 1], normals[i + 2]], q)))
      if (gap < best[k].gap) best[k] = { gap, label: mesh.categories[i / 3] }
    }
  }
  return best.map(({ label }) => (label < 0 ? null : (classes[label] ?? 'unknown')))
}

export const named = (e: Element) =>
  e.from === 'mesh'
    ? { from: 'mesh', class: classes[e.label] ?? 'unknown' }
    : { from: 'depth', confidence: e.label }
