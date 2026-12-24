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
}
export type Shell = { floor: number | null; ceiling: number | null; walls: Wall[] }

const cell = 0.1
const flush = 0.06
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

export function findShell(s: Patches): Shell {
  const floor = level(s, 1)
  const above = level(s, -1)
  const ceiling = above !== null && (floor === null || above > floor + 1.9) ? above : null
  const upright = Int32Array.from({ length: s.count }, (_, i) => i).filter(
    (i) => Math.abs(s.normal[3 * i + 1]) < 0.3,
  )
  const left = new Uint8Array(s.count).fill(1)
  const found: Wall[] = []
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
  return { floor, ceiling, walls: found.filter((w) => !found.some((o) => hides(w, o))) }
}

function hides(front: Wall, wall: Wall) {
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
export type Verdict = { matched: number; sides: number; spread: number; against: Against[] }

const farApart = 0.4
const ghost = 0.13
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
    const open: Vec[] = []
    const scraps: { p: Vec; metres: number }[] = []
    for (const p of spots) {
      let least = farApart
      for (const other of facing) {
        const metres = p[0] * other.out[0] + p[2] * other.out[1] - other.offset
        if (Math.abs(metres) >= Math.abs(least)) continue
        const key = cellOf(other.out, ...p)
        let near = false
        for (let a = -1; a <= 1 && !near; a++)
          for (let b = -1; b <= 1 && !near; b++) near = other.cells.has(key + a * 2 * base + b)
        if (near) least = metres
      }
      if (least < farApart) met.push({ p, metres: least })
      else {
        const metres = beside(p, out)
        if (metres !== null) scraps.push({ p, metres })
      }
      if (Math.abs(least) > limit && through(p) < 0) open.push(p)
    }
    const shared = met.length * cell * cell
    const metres = met.map((m) => m.metres).sort((p, q) => p - q)[met.length >> 1] ?? 0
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
  const sides = shifts
    .filter((s) => Math.abs(s.metres) <= limit)
    .reduce((list: [number, number][], { out }) => {
      if (list.every((o) => o[0] * out[0] + o[1] * out[1] < 0.7)) list.push(out)
      return list
    }, []).length
  return { matched, sides, spread, against }
}
