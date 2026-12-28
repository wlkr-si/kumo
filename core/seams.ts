import type { Choice } from './texture.ts'
import type { ColourFrame } from './walkframes.ts'
import type { witness } from './witness.ts'

type Surface = Pick<ReturnType<typeof witness>, 'positions' | 'indices' | 'step'>

function oppositeEdges({ indices, positions }: Surface) {
  const next = new Uint32Array(indices.length)
  const first = new Uint32Array(positions.length / 3)
  const opposite = new Int32Array(indices.length).fill(-1)
  for (let i = 0; i < indices.length; i++) {
    const a = indices[i],
      b = indices[i % 3 === 2 ? i - 2 : i + 1]
    for (let j = first[b] - 1; j >= 0; j = next[j] - 1) {
      if (opposite[j] === -1 && indices[j % 3 === 2 ? j - 2 : j + 1] === a) {
        opposite[i] = j
        opposite[j] = i
        break
      }
    }
    next[i] = first[a]
    first[a] = i + 1
  }
  return opposite
}

function boundary(labels: Uint16Array, opposite: Int32Array) {
  const distance = new Uint8Array(labels.length)
  const queue = new Uint32Array(labels.length)
  let count = 0
  for (let k = 0; k < opposite.length; k++) {
    if (opposite[k] < 0) continue
    const a = Math.floor(k / 3),
      b = Math.floor(opposite[k] / 3)
    if (!distance[a] && labels[a] && labels[b] && labels[a] !== labels[b]) {
      queue[count++] = a
      distance[a] = 1
    }
  }
  for (let i = 0; i < count; i++) {
    const j = queue[i]
    if (distance[j] >= 4) break
    for (let k = 3 * j; k < 3 * j + 3; k++) {
      if (opposite[k] < 0) continue
      const face = Math.floor(opposite[k] / 3)
      if (!distance[face] && labels[face]) {
        distance[face] = distance[j] + 1
        queue[count++] = face
      }
    }
  }
  return distance
}

function light(
  { pose: m, lens: [fx, fy, cx, cy], rgba: p, width: w, height: h }: ColourFrame,
  x: number,
  y: number,
  z: number,
) {
  x -= m[12]
  y -= m[13]
  z -= m[14]
  const r = -(x * m[8] + y * m[9] + z * m[10])
  const u = Math.max(0, Math.min(w - 1.001, cx + (fx * (x * m[0] + y * m[1] + z * m[2])) / r))
  const v = Math.max(0, Math.min(h - 1.001, cy - (fy * (x * m[4] + y * m[5] + z * m[6])) / r))
  const i = Math.floor(u),
    j = Math.floor(v),
    a = u - i,
    b = v - j,
    k = 4 * (i + j * w),
    l = k + w * 4
  return (p[k + 1] * (1 - a) + p[k + 5] * a) * (1 - b) + (p[l + 1] * (1 - a) + p[l + 5] * a) * b
}

function cut(size: number) {
  const gain = new Int32Array(size),
    to = new Int32Array(3 * size),
    capacity = new Int32Array(3 * size)
  const queue = new Uint32Array(size),
    level = new Int32Array(size)
  const current = new Uint8Array(size),
    path = new Uint32Array(size)

  function push(source: number) {
    let i = source,
      depth = 0
    while (gain[source] > 0) {
      if (gain[i] < 0) {
        let flow = Math.min(gain[source], -gain[i])
        for (let j = 0; j < depth; j++) flow = Math.min(flow, capacity[path[j]])
        for (let j = 0; j < depth; j++) {
          const k = path[j]
          capacity[k] -= flow
          capacity[to[k]] += flow
        }
        gain[source] -= flow
        gain[i] += flow
        i = source
        depth = 0
        continue
      }
      while (current[i] < 3) {
        const k = 3 * i + current[i]
        if (capacity[k] && level[Math.floor(to[k] / 3)] === level[i] + 1) break
        current[i]++
      }
      if (current[i] === 3) {
        if (!depth) return
        i = Math.floor(path[--depth] / 3)
        current[i]++
      } else {
        const k = 3 * i + current[i]
        path[depth++] = k
        i = Math.floor(to[k] / 3)
      }
    }
  }

  function solve(n: number) {
    for (;;) {
      level.fill(-1, 0, n)
      let count = 0
      for (let i = 0; i < n; i++)
        if (gain[i] > 0) {
          level[i] = 0
          queue[count++] = i
        }
      const sources = count
      let depth = Infinity
      for (let a = 0; a < count; a++) {
        const i = queue[a]
        if (level[i] >= depth) break
        for (let k = 3 * i; k < 3 * i + 3; k++) {
          if (!capacity[k]) continue
          const j = Math.floor(to[k] / 3)
          if (level[j] >= 0) continue
          level[j] = level[i] + 1
          if (gain[j] < 0) depth = level[j]
          queue[count++] = j
        }
      }
      if (depth === Infinity) return queue.subarray(0, count)
      current.fill(0, 0, n)
      for (let j = 0; j < sources; j++) push(queue[j])
    }
  }
  return { gain, to, capacity, solve }
}

export function joinColours(mesh: Surface, labels: Uint16Array, choices: Choice[], cameras: ColourFrame[]) {
  if (choices.length < 2) return
  const { indices, positions: p, step } = mesh
  const opposite = oppositeEdges(mesh)
  const merit = new Uint8Array(labels.length)
  const best = new Uint8Array(labels.length)
  const local = new Int32Array(labels.length).fill(-1)
  let size = 0
  for (const [i, { faces, values }] of choices.entries()) {
    size = Math.max(size, faces.length)
    for (let k = 0; k < faces.length; k++) {
      const j = faces[k]
      if (labels[j] === i + 1) merit[j] = values[k]
      if (values[k] > best[j]) best[j] = values[k]
    }
  }
  const { gain, to, capacity, solve } = cut(size)
  const picked = new Uint32Array(size)
  for (let pass = 0; pass < 2; pass++) {
    const band = boundary(labels, opposite)
    let changes = 0
    for (let m = 0; m < choices.length; m++) {
      const photo = pass ? choices.length - m : m + 1
      const { faces, values } = choices[photo - 1]
      let used = 0
      for (let i = 0; i < faces.length; i++) {
        const j = faces[i]
        if (!band[j] || labels[j] === photo || values[i] < Math.min(merit[j], 0.45 * best[j])) continue
        gain[used] = 2 * (values[i] - merit[j])
        local[j] = used
        picked[used++] = i
      }
      if (!used) continue
      capacity.fill(0, 0, 3 * used)
      for (let i = 0; i < used; i++) {
        const j = faces[picked[i]]
        for (let k = 3 * j; k < 3 * j + 3; k++) {
          const r = opposite[k]
          if (r < 0) continue
          const f = Math.floor(r / 3),
            other = local[f]
          const a = labels[j],
            b = labels[f]
          if (!b || (other >= 0 && other < i)) continue
          const q = 3 * indices[k],
            u = 3 * indices[r]
          const x = (p[q] + p[u]) * 0.5,
            y = (p[q + 1] + p[u + 1]) * 0.5,
            z = (p[q + 2] + p[u + 2]) * 0.5
          const length = Math.sqrt(
            (p[q] - p[u]) ** 2 + (p[q + 1] - p[u + 1]) ** 2 + (p[q + 2] - p[u + 2]) ** 2,
          )
          const scale = Math.max(0.08, Math.min(2, length / step))
          const left = light(cameras[a - 1], x, y, z)
          const right = b === a ? left : light(cameras[b - 1], x, y, z)
          const next = b === photo ? right : light(cameras[photo - 1], x, y, z)
          const before = a === b ? 0 : penalty(left, right, scale)
          const changeLeft = photo === b ? 0 : penalty(next, right, scale)
          if (other < 0) {
            gain[i] += 2 * (before - changeLeft)
            continue
          }
          const changeRight = penalty(left, next, scale)
          gain[i] += before + changeRight - changeLeft
          gain[other] += before + changeLeft - changeRight
          const here = 3 * i + (k % 3),
            there = 3 * other + (r % 3)
          to[here] = there
          to[there] = here
          capacity[here] = capacity[there] = Math.max(0, changeRight + changeLeft - before)
        }
      }
      const moves = solve(used)
      changes += moves.length
      for (const i of moves) {
        const at = picked[i],
          j = faces[at]
        labels[j] = photo
        merit[j] = values[at]
      }
      for (let i = 0; i < used; i++) local[faces[picked[i]]] = -1
    }
    if (!changes) break
  }
}

function penalty(a: number, b: number, scale: number) {
  return Math.round(scale * (6 + 1.4 * Math.abs(a - b)))
}
