type Vec = [number, number, number]
export type Patches = {
  size: number
  count: number
  at: Float32Array
  normal: Float32Array
  trust: Float32Array
}
export type Wall = {
  out: [number, number]
  offset: number
  cells: Map<number, Vec>
  area: number
  members: Int32Array
  thick: number
  ends: End[]
}
type Bare = Omit<Wall, 'ends' | 'thick'>
export type End = { at: Vec; toward: [number, number]; kind: 'turn' | 'opening' }
export type Shell = { floor: number | null; ceiling: number | null; walls: Wall[] }

const cell = 0.1
const flush = 0.06
const ghost = 0.13
const leastArea = 0.8
const leastWidth = 1.2
const leastTop = 1.4
const leastTall = 0.9
const base = 4096

const cellOf = (out: [number, number], x: number, y: number, z: number) =>
  (Math.floor((-out[1] * x + out[0] * z) / cell) + base) * 2 * base + Math.floor(y / cell) + base
const acrossOf = (key: number) => Math.floor(key / (2 * base)) - base
const upOf = (key: number) => (key % (2 * base)) - base

function level(s: Patches, facing: 1 | -1) {
  const bin = 0.02
  const counts = new Map<number, number>()
  for (let i = 0; i < s.count; i++) {
    if (s.normal[3 * i + 1] * facing < 0.9) continue
    const key = Math.round(s.at[3 * i + 1] / bin)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const near = (key: number) => [-2, -1, 0, 1, 2].reduce((n, o) => n + (counts.get(key + o) ?? 0), 0)
  const keys = [...counts.keys()].sort((p, q) => facing * (p - q))
  const most = Math.max(0, ...keys.map(near))
  const least = Math.max(0.3 * most, 0.5 / s.size ** 2)
  const first = keys.find((key) => near(key) >= least)
  if (first === undefined) return null
  const top = [0, 1, 2, 3, 4].map((o) => first + facing * o).reduce((a, b) => (near(b) > near(a) ? b : a))
  return top * bin
}

function flattest(s: Patches, list: Int32Array, left: Uint8Array) {
  const turn = Math.PI / 60
  const bin = 0.04
  const votes = new Map<number, number>()
  let best = -1
  let most = 0
  for (const i of list) {
    if (!left[i]) continue
    const facing = Math.round(Math.atan2(s.normal[3 * i + 2], s.normal[3 * i]) / turn)
    for (let o = -2; o <= 2; o++) {
      const at = (facing + o + 240) % 120
      const away = s.at[3 * i] * Math.cos(at * turn) + s.at[3 * i + 2] * Math.sin(at * turn)
      const key = at * 65536 + Math.round(away / bin) + 32768
      const n = (votes.get(key) ?? 0) + 1
      votes.set(key, n)
      if (n > most) {
        most = n
        best = key
      }
    }
  }
  if (most * s.size ** 2 < 0.3) return null
  const at = Math.floor(best / 65536) * turn
  let out: [number, number] = [Math.cos(at), Math.sin(at)]
  let offset = ((best % 65536) - 32768) * bin
  for (const slack of [0.12, 0.08, 0.05, 0.04]) {
    let [n, mx, mz] = [0, 0, 0]
    const near = list.filter(
      (i) =>
        left[i] &&
        s.normal[3 * i] * out[0] + s.normal[3 * i + 2] * out[1] > 0.9 &&
        Math.abs(s.at[3 * i] * out[0] + s.at[3 * i + 2] * out[1] - offset) < slack,
    )
    for (const i of near) {
      n += s.trust[i]
      mx += s.trust[i] * s.at[3 * i]
      mz += s.trust[i] * s.at[3 * i + 2]
    }
    if (near.length < 20) return { out, offset, members: near }
    let [xx, xz, zz] = [0, 0, 0]
    for (const i of near) {
      const [dx, dz] = [s.at[3 * i] - mx / n, s.at[3 * i + 2] - mz / n]
      xx += s.trust[i] * dx * dx
      xz += s.trust[i] * dx * dz
      zz += s.trust[i] * dz * dz
    }
    const along = 0.5 * Math.atan2(2 * xz, xx - zz)
    let next: [number, number] = [-Math.sin(along), Math.cos(along)]
    if (next[0] * out[0] + next[1] * out[1] < 0) next = [-next[0], -next[1]]
    if (next[0] * out[0] + next[1] * out[1] < 0.95) return { out, offset, members: near }
    out = next
    offset = (mx * out[0] + mz * out[1]) / n
  }
  const members = list.filter(
    (i) =>
      left[i] &&
      s.normal[3 * i] * out[0] + s.normal[3 * i + 2] * out[1] > 0.85 &&
      Math.abs(s.at[3 * i] * out[0] + s.at[3 * i + 2] * out[1] - offset) < flush,
  )
  return { out, offset, members }
}

function endsOf(
  s: Patches,
  upright: Int32Array,
  wall: Bare,
  floor: number | null,
  look: (at: Vec) => number,
) {
  const { out, offset, cells } = wall
  const along: [number, number] = [-out[1], out[0]]
  const filled = new Map<number, number>()
  for (const key of cells.keys()) filled.set(acrossOf(key), (filled.get(acrossOf(key)) ?? 0) + 1)
  const solid = [...filled]
    .filter(([, n]) => n >= 3)
    .map(([c]) => c)
    .sort((p, q) => p - q)
  const ends: End[] = []
  const bottom = floor ?? Math.min(...[...cells.values()].map((p) => p[1]))
  const pointAt = (across: number, up: number): Vec => [
    out[0] * offset + along[0] * across,
    up,
    out[1] * offset + along[1] * across,
  ]
  for (const side of [-1, 1] as const) {
    const last = (side > 0 ? solid[solid.length - 1] + 1 : solid[0]) * cell
    const heights = new Set<number>()
    const where: number[] = []
    for (const i of upright) {
      if ((s.normal[3 * i] * along[0] + s.normal[3 * i + 2] * along[1]) * side > -0.85) continue
      const [x, z] = [s.at[3 * i], s.at[3 * i + 2]]
      const across = x * along[0] + z * along[1]
      const before = x * out[0] + z * out[1] - offset
      if (before < 0.02 || before > 0.5 || Math.abs(across - last) > 0.2) continue
      heights.add(Math.floor(s.at[3 * i + 1] / cell))
      where.push(across)
    }
    if (heights.size < 5) continue
    where.sort((p, q) => p - q)
    ends.push({
      at: pointAt(where[where.length >> 1], bottom + 1),
      toward: [along[0] * side, along[1] * side],
      kind: 'turn',
    })
  }
  const low = new Map<number, number>()
  for (const key of cells.keys())
    if (upOf(key) * cell < bottom + 1.85) low.set(acrossOf(key), (low.get(acrossOf(key)) ?? 0) + 1)
  const open = (across: number) => {
    let n = 0
    for (let up = 0.3; up < 1.9; up += cell) if (look(pointAt((across + 0.5) * cell, bottom + up)) < 0) n++
    return n >= 8
  }
  for (const c of solid)
    for (const side of [-1, 1] as const) {
      if ((low.get(c) ?? 0) < 5 || (low.get(c - side) ?? 0) < 5) continue
      if (![1, 2, 3, 4, 5].every((o) => (low.get(c + o * side) ?? 0) < 3)) continue
      if (![2, 3, 4, 5].every((o) => open(c + o * side))) continue
      ends.push({
        at: pointAt((c + 0.5 + side / 2) * cell, bottom + 1),
        toward: [along[0] * side, along[1] * side],
        kind: 'opening',
      })
    }
  return ends
}

export function findShell(s: Patches, look: (at: Vec) => number): Shell {
  const floor = level(s, 1)
  const above = level(s, -1)
  const ceiling = above !== null && (floor === null || above > floor + 1.9) ? above : null
  const upright = Int32Array.from({ length: s.count }, (_, i) => i).filter(
    (i) => Math.abs(s.normal[3 * i + 1]) < 0.3,
  )
  const left = new Uint8Array(s.count).fill(1)
  const found: Bare[] = []
  for (let round = 0; round < 40; round++) {
    const next = flattest(s, upright, left)
    if (!next?.members.length) break
    for (const i of next.members) left[i] = 0
    const { out, offset, members } = next
    const cells = new Map<number, Vec>()
    for (const i of members)
      cells.set(cellOf(out, s.at[3 * i], s.at[3 * i + 1], s.at[3 * i + 2]), [
        s.at[3 * i],
        s.at[3 * i + 1],
        s.at[3 * i + 2],
      ])
    const columns = new Map<number, number>()
    let [low, high] = [Infinity, -Infinity]
    for (const key of cells.keys()) {
      columns.set(acrossOf(key), (columns.get(acrossOf(key)) ?? 0) + 1)
      low = Math.min(low, upOf(key) * cell)
      high = Math.max(high, (upOf(key) + 1) * cell)
    }
    const width = [...columns.values()].filter((n) => n >= 3).length * cell
    const area = cells.size * cell * cell
    if (area < leastArea || width < leastWidth || high - low < leastTall) continue
    if (floor !== null && high < floor + leastTop) continue
    found.push({ out, offset, cells, area, members })
  }
  const walls = found
    .filter((w) => !found.some((o) => hides(w, o)))
    .map((w) => ({ ...w, thick: doubled(s, upright, w), ends: endsOf(s, upright, w, floor, look) }))
  return { floor, ceiling, walls }
}

function doubled(s: Patches, upright: Int32Array, { out, offset, cells }: Bare) {
  const near = new Map<number, [number, number]>()
  for (const i of upright) {
    if (s.normal[3 * i] * out[0] + s.normal[3 * i + 2] * out[1] < 0.9) continue
    const [x, y, z] = [s.at[3 * i], s.at[3 * i + 1], s.at[3 * i + 2]]
    const off = x * out[0] + z * out[1] - offset
    if (Math.abs(off) > ghost) continue
    const key = cellOf(out, x, y, z)
    if (!cells.has(key)) continue
    const own = near.get(key)
    if (!own) near.set(key, [off, off])
    else {
      own[0] = Math.min(own[0], off)
      own[1] = Math.max(own[1], off)
    }
  }
  const apart = [...near.values()]
    .map(([low, high]) => high - low)
    .filter((v) => v > 0.025)
    .sort((p, q) => p - q)
  return apart.length >= 0.25 * cells.size ? apart[apart.length >> 1] : 0
}

function hides(front: Bare, wall: Bare) {
  if (front.out[0] * wall.out[0] + front.out[1] * wall.out[1] < 0.96 || wall.area < front.area) return false
  let gap = 0
  const columns = new Set([...wall.cells.keys()].map(acrossOf))
  let beside = 0
  for (const at of front.cells.values()) {
    gap += at[0] * wall.out[0] + at[2] * wall.out[1] - wall.offset
    const across = acrossOf(cellOf(wall.out, ...at))
    if ([-8, -4, 0, 4, 8].some((o) => columns.has(across + o))) beside++
  }
  gap /= front.cells.size
  return gap > 0.12 && gap < 0.9 && beside > 0.5 * front.cells.size
}

export function fixedIn(s: Patches, { floor, ceiling, walls }: Shell) {
  const fixed = new Uint8Array(s.count)
  const wide = walls.map((w) => {
    const near = new Set<number>()
    for (const key of w.cells.keys())
      for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) near.add(key + a * 2 * base + b)
    return near
  })
  for (let i = 0; i < s.count; i++) {
    const [x, y, z] = [s.at[3 * i], s.at[3 * i + 1], s.at[3 * i + 2]]
    const up = s.normal[3 * i + 1]
    if (
      (floor !== null && up > 0.8 && Math.abs(y - floor) < flush) ||
      (ceiling !== null && up < -0.8 && Math.abs(y - ceiling) < flush)
    ) {
      fixed[i] = 1
      continue
    }
    for (let w = 0; w < walls.length; w++) {
      const { out, offset } = walls[w]
      if (Math.abs(x * out[0] + z * out[1] - offset) < flush && wide[w].has(cellOf(out, x, y, z))) {
        fixed[i] = 1
        break
      }
    }
  }
  return fixed
}

export type Against = { at: Vec; area: number; reason: 'moved_wall' | 'seen_through'; metres: number | null }
export type Gap = { metres: number; area: number; mine: number; theirs: number; spots: number }
export type Verdict = {
  gaps: Gap[]
  matched: number
  sides: number
  ends: { same: number; apart: number[]; openings: number }
  spread: number
  against: Against[]
}

const farApart = 0.4
const leastScrap = 0.25

function pieces(walls: Wall[]) {
  const groups: Wall[][] = []
  for (const wall of [...walls].sort((p, q) => q.area - p.area)) {
    const [x, , z] = middleOf(wall)
    const same = groups.find(([first]) => {
      const facing = first.out[0] * wall.out[0] + first.out[1] * wall.out[1]
      return facing > 0.97 && Math.abs(x * first.out[0] + z * first.out[1] - first.offset) < ghost
    })
    if (same) same.push(wall)
    else groups.push([wall])
  }
  return groups
}

function middleOf(wall: Wall): Vec {
  const sum: Vec = [0, 0, 0]
  for (const p of wall.cells.values()) for (let k = 0; k < 3; k++) sum[k] += p[k]
  return sum.map((v) => v / wall.cells.size) as Vec
}

const average = (points: Vec[]) =>
  [0, 1, 2].map((k) => points.reduce((sum, p) => sum + p[k], 0) / points.length) as Vec

function widest(points: Vec[], out: [number, number]) {
  const columns = new Map<number, number>()
  for (const p of points) {
    const across = acrossOf(cellOf(out, ...p))
    columns.set(across, (columns.get(across) ?? 0) + 1)
  }
  const sorted = [...columns]
    .filter(([, n]) => n >= 3)
    .map(([c]) => c)
    .sort((p, q) => p - q)
  let [run, width] = [0, 0]
  sorted.forEach((c, i) => {
    run = i && c - sorted[i - 1] <= 2 ? run + c - sorted[i - 1] : 1
    width = Math.max(width, run * cell)
  })
  return width
}

export function compareShells(
  mine: Shell,
  theirs: Shell,
  place: (x: number, y: number, z: number) => Vec,
  through: (at: Vec) => number,
  beside: (at: Vec, out: [number, number]) => number | null,
  limit: number,
): Verdict {
  const against: Against[] = []
  const gaps: Gap[] = []
  const shifts: { out: [number, number]; metres: number; at: Vec; area: number }[] = []
  let matched = 0
  const [ox, , oz] = place(0, 0, 0)
  for (const group of pieces(mine.walls)) {
    const tip = place(group[0].out[0], 0, group[0].out[1])
    const long = Math.hypot(tip[0] - ox, tip[2] - oz)
    const out: [number, number] = [(tip[0] - ox) / long, (tip[2] - oz) / long]
    const facing = theirs.walls.filter((w) => out[0] * w.out[0] + out[1] * w.out[1] > 0.97)
    const spots = group.flatMap((wall) => [...wall.cells.values()].map((p) => place(...p)))
    const met: { p: Vec; metres: number }[] = []
    const partners = new Set<Wall>()
    const open: Vec[] = []
    const scraps: { p: Vec; metres: number }[] = []
    for (const p of spots) {
      let least = farApart
      let partner: Wall | null = null
      for (const other of facing) {
        const metres = p[0] * other.out[0] + p[2] * other.out[1] - other.offset
        if (Math.abs(metres) >= Math.abs(least)) continue
        const key = cellOf(other.out, ...p)
        let near = false
        for (let a = -1; a <= 1 && !near; a++)
          for (let b = -1; b <= 1 && !near; b++) near = other.cells.has(key + a * 2 * base + b)
        if (near) {
          least = metres
          partner = other
        }
      }
      if (partner) partners.add(partner)
      if (least < farApart) met.push({ p, metres: least })
      else {
        const metres = beside(p, out)
        if (metres !== null) scraps.push({ p, metres })
      }
      if (Math.abs(least) > limit && through(p) < 0) open.push(p)
    }
    const shared = met.length * cell * cell
    const metres = met.map((m) => m.metres).sort((p, q) => p - q)[met.length >> 1] ?? 0
    const thick = (walls: Wall[]) => Math.max(0, ...walls.map((w) => w.thick))
    gaps.push({
      metres,
      area: shared,
      mine: thick(group),
      theirs: thick([...partners]),
      spots: spots.length * cell * cell,
    })
    if (shared >= leastArea) {
      const at = average(met.map((m) => m.p))
      shifts.push({ out, metres, at, area: shared })
      if (Math.abs(metres) <= limit) matched += shared
      else against.push({ at, area: shared, reason: 'moved_wall', metres })
    }
    const same = Math.abs(metres) <= limit ? shared : 0
    const loose = scraps.length * cell * cell
    const typical = scraps.map((m) => m.metres).sort((p, q) => p - q)[scraps.length >> 1] ?? 0
    if (loose >= leastScrap && same < loose && Math.abs(typical) > limit)
      against.push({
        at: average(scraps.map((m) => m.p)),
        area: loose,
        reason: 'moved_wall',
        metres: typical,
      })
    const area = open.length * cell * cell
    const width = widest(open, out)
    if (area >= 0.3 && (same < 0.5 * area || (width > 1.2 && area > 0.5 * same)))
      against.push({ at: average(open), area, reason: 'seen_through', metres: null })
  }
  let spread = 0
  for (const p of shifts)
    for (const q of shifts) {
      const facing = p.out[0] * q.out[0] + p.out[1] * q.out[1]
      if (Math.abs(facing) > 0.97)
        spread = Math.max(spread, Math.abs(p.metres - Math.sign(facing) * q.metres))
    }
  if (spread > limit && !against.some((a) => a.reason === 'moved_wall')) {
    const worst = shifts.reduce((a, b) => (Math.abs(b.metres) > Math.abs(a.metres) ? b : a))
    against.push({ at: worst.at, area: worst.area, reason: 'moved_wall', metres: spread })
  }
  const turnOf = ([x, z]: [number, number]): [number, number] => {
    const p = place(x, 0, z)
    const long = Math.hypot(p[0] - ox, p[2] - oz)
    return [(p[0] - ox) / long, (p[2] - oz) / long]
  }
  const ends = { same: 0, apart: [] as number[], openings: 0 }
  const settled = shifts.filter((s) => Math.abs(s.metres) <= limit)
  for (const wall of mine.walls) {
    const out = turnOf(wall.out)
    const partners = theirs.walls.filter((w) => {
      const spot = place(...middleOf(wall))
      return (
        out[0] * w.out[0] + out[1] * w.out[1] > 0.97 &&
        Math.abs(spot[0] * w.out[0] + spot[2] * w.out[1] - w.offset) < 0.08
      )
    })
    for (const end of wall.ends) {
      const at = place(...end.at)
      const toward = turnOf(end.toward)
      const known = settled.some(
        (o) =>
          o.out[0] * toward[0] + o.out[1] * toward[1] < -0.9 &&
          Math.abs((at[0] - o.at[0]) * o.out[0] + (at[2] - o.at[2]) * o.out[1]) < 0.15,
      )
      const gaps = partners
        .flatMap((w) => w.ends)
        .filter((e) => e.kind === end.kind && e.toward[0] * toward[0] + e.toward[1] * toward[1] > 0.97)
        .map((e) => (at[0] - e.at[0]) * toward[0] + (at[2] - e.at[2]) * toward[1])
        .sort((p, q) => Math.abs(p) - Math.abs(q))
      if (!gaps.length) continue
      if (end.kind === 'opening') ends.openings += Number(Math.abs(gaps[0]) < 0.12)
      else if (Math.abs(gaps[0]) < 0.06) ends.same += Number(!known)
      else ends.apart.push(gaps[0])
    }
  }
  const sides = shifts
    .filter((s) => Math.abs(s.metres) <= limit)
    .reduce((list: [number, number][], { out }) => {
      if (list.every((o) => o[0] * out[0] + o[1] * out[1] < 0.7)) list.push(out)
      return list
    }, []).length
  return { matched, sides, ends, spread, against, gaps }
}

export function furnitureIn(s: Patches, { walls }: Shell, fixed: Uint8Array) {
  const spans = walls.map(({ out, offset, cells }) => {
    const across = [...cells.keys()].map(acrossOf)
    return {
      out,
      offset,
      low: across.reduce((a, b) => Math.min(a, b)) * cell - 1,
      high: across.reduce((a, b) => Math.max(a, b)) * cell + 1,
    }
  })
  const loose = new Uint8Array(s.count)
  for (let i = 0; i < s.count; i++) {
    if (fixed[i]) continue
    const [x, z] = [s.at[3 * i], s.at[3 * i + 2]]
    const flat = spans.some(({ out, offset, low, high }) => {
      const across = -out[1] * x + out[0] * z
      return Math.abs(x * out[0] + z * out[1] - offset) < 0.15 && across > low && across < high
    })
    loose[i] = flat ? 0 : 1
  }
  return loose
}

export type Level = { metres: number; squareMetres: number }
type Part = Level & { surface: 'floor' | 'ceiling'; at: Vec }
export type Heights = {
  floor: Level | null
  ceiling: Level | null
  part: Part | null
  typical: number
  levels: {
    surface: 'floor' | 'ceiling'
    mine: number | null
    theirs: number | null
    atLeast: number | null
  }[]
}

const plot = 0.4
const plotLeast = 3
const mostGap = { floor: 0.42, ceiling: 0.7 }
const leastLevel = 1.5
const leastPart = { floor: 4.5, ceiling: leastLevel }
export const mostDrift = 0.08
const leastEdge = 0.04
const headroom = 1.9

type Place = (x: number, y: number, z: number) => Vec
type Room = { level: Patches; middle: Patches; shell: Shell }
const asIs: Place = (x, y, z) => [x, y, z]

function levelPlots({ level: s, shell: { floor, ceiling } }: Room, facing: 1 | -1, place: Place) {
  const [near, far] = facing > 0 ? [floor, ceiling] : [ceiling, floor]
  const most = mostGap[facing > 0 ? 'floor' : 'ceiling']
  const plots = new Map<string, Vec[]>()
  const found = new Map<string, { at: Vec; area: number }>()
  for (let i = 0; i < s.count; i++) {
    if (s.normal[3 * i + 1] * facing < 0.9) continue
    const y = s.at[3 * i + 1]
    const across = far !== null && facing * (far - y) > headroom
    if (!across && (near === null || Math.abs(y - near) > most + flush)) continue
    const p = place(s.at[3 * i], y, s.at[3 * i + 2])
    const key = [Math.floor(p[0] / plot), Math.floor(p[2] / plot)].join()
    const own = plots.get(key)
    if (own) own.push(p)
    else plots.set(key, [p])
  }
  for (const [key, own] of plots) {
    own.sort((p, q) => facing * (p[1] - q[1]))
    const first = own.findIndex(
      (p, i) => i + plotLeast <= own.length && Math.abs(own[i + plotLeast - 1][1] - p[1]) < flush,
    )
    if (first < 0) continue
    const same = own.slice(first).filter((p) => Math.abs(p[1] - own[first][1]) < 0.1)
    found.set(key, { at: same[same.length >> 1], area: same.length * s.size * s.size })
  }
  return found
}

function atShare(share: number, gaps: Level[], size = (metres: number) => metres) {
  const sorted = gaps.map((g) => ({ ...g, metres: size(g.metres) })).sort((p, q) => p.metres - q.metres)
  const enough = share * sorted.reduce((n, g) => n + g.squareMetres, 0)
  let met = 0
  for (const g of sorted) {
    met += g.squareMetres
    if (met >= enough) return g.metres
  }
  return 0
}

function wallTop({ middle: { at }, shell }: Room, place: Place) {
  const tall = shell.walls.flatMap(({ members }) =>
    [...members].map((i) => place(at[3 * i], at[3 * i + 1], at[3 * i + 2])[1]),
  )
  return tall.sort((p, q) => q - p)[plotLeast] ?? null
}

type Rise = Level & { at: Vec }

function around(key: string) {
  const [x, z] = key.split(',').map(Number)
  return [-1, 0, 1].flatMap((a) => [-1, 0, 1].map((b) => [x + a, z + b].join()))
}

function raisedPart(gaps: Map<string, Rise>, least: number) {
  const met = new Set<string>()
  let widest: Rise | null = null
  for (const [first, { metres }] of gaps) {
    if (met.has(first) || Math.abs(metres) <= mostDrift) continue
    const way = Math.sign(metres)
    const own = [first]
    const edges: number[] = []
    met.add(first)
    for (let k = 0; k < own.length; k++)
      for (const key of around(own[k])) {
        const next = gaps.get(key)
        if (!next) continue
        if (next.metres * way <= mostDrift)
          edges.push(((gaps.get(own[k]) as Rise).metres - next.metres) * way)
        else if (!met.has(key)) {
          met.add(key)
          own.push(key)
        }
      }
    const part = own.map((key) => gaps.get(key) as Rise)
    const squareMetres = part.reduce((n, g) => n + g.squareMetres, 0)
    edges.sort((p, q) => p - q)
    if (squareMetres < Math.max(least, widest?.squareMetres ?? 0)) continue
    if (!edges.length || edges[edges.length >> 2] <= leastEdge) continue
    widest = { metres: atShare(0.5, part), squareMetres, at: average(part.map((g) => g.at)) }
  }
  return widest
}

export function compareHeights(mine: Room, theirs: Room, place: Place): Heights {
  const every: Level[] = []
  const levels: Heights['levels'] = []
  const parts: Part[] = []
  const usual = (plots: ReturnType<typeof levelPlots>) =>
    plots.size ? average([...plots.values()].map((p) => p.at))[1] : null
  const [floor, ceiling] = ([1, -1] as const).map((facing) => {
    const surface = facing > 0 ? 'floor' : 'ceiling'
    const theirPlots = levelPlots(theirs, facing, asIs)
    const minePlots = levelPlots(mine, facing, place)
    const [own, other] = [usual(minePlots), usual(theirPlots)]
    const top =
      facing > 0 ? null : own === null ? wallTop(mine, place) : other === null ? wallTop(theirs, asIs) : null
    const beyond = top === null ? null : own === null ? top - (other ?? top) : own - top
    levels.push({ surface, mine: own, theirs: other, atLeast: beyond })
    const compared = new Map<string, Rise>()
    for (const [key, { at, area }] of minePlots) {
      const beside = theirPlots.get(key)
      if (!beside || Math.abs(at[1] - beside.at[1]) > mostGap[surface]) continue
      compared.set(key, { metres: at[1] - beside.at[1], squareMetres: Math.min(area, beside.area), at })
    }
    const gaps = [...compared.values()]
    const squareMetres = gaps.reduce((n, g) => n + g.squareMetres, 0)
    if (squareMetres < leastLevel) return null
    every.push(...gaps)
    const part = raisedPart(compared, leastPart[surface])
    if (part) parts.push({ surface, ...part })
    return { metres: atShare(0.5, gaps), squareMetres }
  })
  const [part = null] = parts.sort((p, q) => q.squareMetres - p.squareMetres)
  return { floor, ceiling, part, typical: atShare(0.9, every, Math.abs), levels }
}
