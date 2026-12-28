import type { fuse } from './fusion.ts'
import { Refusal } from './recording.ts'

const tooLarge = () =>
  new Refusal('complex_surface', 'Too many surface edges. Name fewer connected recordings.', 'unavailable')

export function trim({ positions: p, indices: faces }: ReturnType<typeof fuse>, margin: Float32Array) {
  const n = margin.length
  const edges = new Map<number, number>()
  const extra: number[] = []
  const t = new Uint32Array(Math.min(2 * faces.length, 3 * 5600000))
  let end = 0,
    removed = 0,
    clipped = 0
  function cut(a: number, b: number) {
    const key = Math.min(a, b) * n + Math.max(a, b)
    const known = edges.get(key)
    if (known !== undefined) return known
    const u = margin[a] / (margin[a] - margin[b])
    if (u <= 0.001) return a
    if (u >= 0.999) return b
    const id = n + edges.size
    if (edges.size >= 1200000) throw tooLarge()
    edges.set(key, id)
    for (let k = 0; k < 3; k++) extra.push(p[3 * a + k] + u * (p[3 * b + k] - p[3 * a + k]))
    return id
  }
  function add(a: number, b: number, c: number) {
    if (end + 3 > t.length) throw tooLarge()
    t[end++] = a
    t[end++] = b
    t[end++] = c
  }
  for (let j = 0; j < faces.length; j += 3) {
    const x = faces[j],
      y = faces[j + 1],
      z = faces[j + 2]
    const i = margin[x] > 0,
      k = margin[y] > 0,
      l = margin[z] > 0
    if (i === k && i === l) {
      if (i) add(x, y, z)
      else removed++
      continue
    }
    clipped++
    const first = k === l ? 0 : i === l ? 1 : 2
    const a = faces[j + first],
      b = faces[j + ((first + 1) % 3)],
      c = faces[j + ((first + 2) % 3)]
    const ab = cut(a, b),
      ac = cut(a, c)
    if (margin[a] > 0) add(a, ab, ac)
    else {
      add(ab, b, c)
      add(ab, c, ac)
    }
  }
  const positions = new Float32Array(p.length + extra.length)
  positions.set(p)
  positions.set(extra, p.length)
  return { positions, indices: t.subarray(0, end), removed, clipped }
}
