export function cells(capacity: number) {
  const mask = 2 ** Math.ceil(Math.log2(capacity * 2)) - 1
  const slots = new Int32Array(mask + 1).fill(-1)
  const keys = new Int32Array(capacity * 3)
  const seek = (x: number, y: number, z: number) => {
    let at = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
    for (;;) {
      const s = slots[at]
      if (s < 0 || (keys[3 * s] === x && keys[3 * s + 1] === y && keys[3 * s + 2] === z)) return at
      at = (at + 1) & mask
    }
  }
  return {
    find: (x: number, y: number, z: number) => slots[seek(x, y, z)],
    add: (x: number, y: number, z: number, index: number) => {
      slots[seek(x, y, z)] = index
      keys[3 * index] = x
      keys[3 * index + 1] = y
      keys[3 * index + 2] = z
    },
  }
}

const neighbours = Array.from({ length: 27 }, (_, i) => [
  Math.floor(i / 9) - 1,
  (Math.floor(i / 3) % 3) - 1,
  (i % 3) - 1,
])
const faces = neighbours.reduce(
  (mask, [x, y, z], i) => (Math.abs(x) + Math.abs(y) + Math.abs(z) <= 1 ? mask | (1 << i) : mask),
  0,
)
const cube = (1 << 27) - 1

function sparse(at: Float32Array, size: number) {
  const table = cells(Math.max(1, at.length / 3))
  for (let i = 0; i < at.length; i += 3)
    table.add(Math.floor(at[i] / size), Math.floor(at[i + 1] / size), Math.floor(at[i + 2] / size), i / 3)
  const near = (x: number, y: number, z: number, into: Int32Array, axial = false) => {
    let n = 0
    for (let bits = axial ? faces : cube; bits; bits &= bits - 1) {
      const d = neighbours[31 - Math.clz32(bits & -bits)]
      const j = table.find(x + d[0], y + d[1], z + d[2])
      if (j >= 0) into[n++] = j
    }
    return n
  }
  return { find: table.find, near }
}

const pageBits = 4
const pageSize = 1 << pageBits
const maxPages = 600_000
const maxCells = 1_500_000

export function surfaceGrid(at: Float32Array, size: number, frequent: boolean) {
  if (!frequent || !at.length) return sparse(at, size)
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < at.length; i++) {
    low[i % 3] = Math.min(low[i % 3], at[i])
    high[i % 3] = Math.max(high[i % 3], at[i])
  }
  const origin = low.map((n) => Math.floor(n / size) - 1)
  const [x0, y0, z0] = origin
  const [wide, tall, deep] = high.map((n, i) => Math.floor(n / size) - origin[i] + 2)
  const pages = Math.ceil((wide * tall * deep) / pageSize)
  if (!(pages > 0 && pages <= maxPages) || origin.some((v) => Math.abs(v) > 2 ** 30)) return sparse(at, size)
  const starts = new Int32Array(pages)
  const offsets = Int32Array.from(neighbours, ([x, y, z]) => (x * deep + z) * tall + y)
  const cell = (x: number, y: number, z: number) => ((x - x0) * deep + (z - z0)) * tall + (y - y0)
  const point = (i: number) =>
    cell(Math.floor(at[i] / size), Math.floor(at[i + 1] / size), Math.floor(at[i + 2] / size))
  let used = pageSize
  for (let i = 0; i < at.length; i += 3) {
    const p = point(i)
    for (let q = 0; q < offsets.length; q++) {
      const page = (p - offsets[q]) >>> pageBits
      if (starts[page]) continue
      starts[page] = used
      used += pageSize
      if (used > maxCells) return sparse(at, size)
    }
  }
  const address = (p: number) => starts[p >>> pageBits] + (p & (pageSize - 1))
  const ids = new Int32Array(used).fill(-1)
  const occupied = new Uint32Array(used)
  for (let i = 0; i < at.length; i += 3) {
    const p = point(i)
    ids[address(p)] = i / 3
    for (let q = 0; q < offsets.length; q++) occupied[address(p - offsets[q])] |= 1 << q
  }
  const inside = (x: number, y: number, z: number) =>
    x >= x0 && x < x0 + wide && y >= y0 && y < y0 + tall && z >= z0 && z < z0 + deep
  const find = (x: number, y: number, z: number) => (inside(x, y, z) ? ids[address(cell(x, y, z))] : -1)
  const near = (x: number, y: number, z: number, into: Int32Array, axial = false) => {
    if (!inside(x, y, z)) return 0
    const p = cell(x, y, z)
    let n = 0
    for (let bits = occupied[address(p)] & (axial ? faces : cube); bits; bits &= bits - 1) {
      const offset = offsets[31 - Math.clz32(bits & -bits)]
      into[n++] = ids[address(p + offset)]
    }
    return n
  }
  return { find, near }
}
