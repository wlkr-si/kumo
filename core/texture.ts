import { faceNormals } from './geometry.ts'
import type { detailSurface } from './detail.ts'
import type { ColourFrame } from './walkframes.ts'

type Model = Awaited<ReturnType<typeof detailSurface>>
type Surface = Model['geometry']

function triangles(surface: Surface) {
  const { positions: p, indices: t } = surface
  const normals = faceNormals(surface)
  const centres = new Float32Array(t.length)
  for (let i = 0; i < t.length; i += 3)
    for (let k = 0; k < 3; k++)
      centres[i + k] = (p[3 * t[i] + k] + p[3 * t[i + 1] + k] + p[3 * t[i + 2] + k]) / 3
  return { centres, normals }
}

function scores(
  surface: Surface,
  { centres, normals }: ReturnType<typeof triangles>,
  frame: ColourFrame,
  priority: number,
) {
  const { positions: p, indices: t, step } = surface
  const {
    pose: m,
    lens: [fx, fy, cx, cy],
    width: w,
    height: h,
    depth: d,
  } = frame
  const agreement = new Float32Array(p.length / 3)
  for (let i = 0; i < p.length; i += 3) {
    const a = p[i] - m[12],
      b = p[i + 1] - m[13],
      c = p[i + 2] - m[14]
    const z = -(m[8] * a + m[9] * b + m[10] * c)
    if (z < 0.14) continue
    const x = cx + (fx * (m[0] * a + m[1] * b + m[2] * c)) / z
    const y = cy - (fy * (m[4] * a + m[5] * b + m[6] * c)) / z
    if (x < 1 || x > w - 2 || y < 1 || y > h - 2) continue
    const cell = Math.round(y) * w + Math.round(x)
    const sample = d[cell] || frame.weak?.[cell]
    if (!sample) continue
    const delta = Math.abs(sample - z) / (0.012 + step + 0.014 * z)
    if (delta > 1.6) continue
    const edge = Math.min(x / w, y / h, 1 - x / w, 1 - y / h)
    agreement[i / 3] = ((d[cell] ? 1 : 0.53) * Math.min(1, 0.5 + 4 * edge)) / (1 + delta * delta)
  }
  const values = new Uint8Array(t.length / 3)
  for (let j = 0; j < t.length; j += 3) {
    const low = Math.min(agreement[t[j]], agreement[t[j + 1]], agreement[t[j + 2]])
    if (!low) continue
    const dx = m[12] - centres[j],
      dy = m[13] - centres[j + 1],
      dz = m[14] - centres[j + 2]
    const r2 = dx * dx + dy * dy + dz * dz
    const cosine = (dx * normals[j] + dy * normals[j + 1] + dz * normals[j + 2]) / Math.sqrt(r2)
    if (cosine < 0.08) continue
    values[j / 3] = Math.min(
      255,
      Math.round((priority * low * Math.sqrt(cosine) * 165) / Math.sqrt(0.6 + r2)),
    )
  }
  return values
}

function choose(all: Uint8Array[], limit: number, coverage: number) {
  const best = new Uint8Array(all[0].length)
  const chosen: number[] = []
  const candidates = all.map((values, index) => {
    const spans: number[] = []
    let bound = 0,
      first = -1,
      last = -1
    for (let j = 0; j < values.length; j++) {
      if (!values[j]) continue
      bound += values[j] + coverage
      if (first < 0) first = j
      else if (j - last > 8) {
        spans.push(first, last + 1)
        first = j
      }
      last = j
    }
    if (first >= 0) spans.push(first, last + 1)
    return { values, index, bound, spans }
  })
  for (let n = 0; n < limit; n++) {
    let winner = -1,
      gain = 0
    candidates.sort((a, b) => b.bound - a.bound || a.index - b.index)
    for (const candidate of candidates) {
      const { values, index, bound, spans } = candidate
      if (bound < gain || (bound === gain && index > winner)) break
      let total = n ? 0 : bound
      if (n)
        for (let k = 0; k < spans.length; k += 2)
          for (let j = spans[k]; j < spans[k + 1]; j++)
            if (values[j] > best[j]) total += values[j] - best[j] + (best[j] ? 0 : coverage)
      candidate.bound = total
      if (total > gain || (total === gain && index < winner)) {
        winner = index
        gain = total
      }
    }
    if (winner < 0 || gain < best.length * 0.12) break
    chosen.push(winner)
    candidates.splice(
      candidates.findIndex((c) => c.index === winner),
      1,
    )
    for (let j = 0; j < best.length; j++) best[j] = Math.max(best[j], all[winner][j])
  }
  return chosen
}

function assign(surface: Surface, selected: Uint8Array[]) {
  const { indices, positions } = surface
  const label = new Uint8Array(indices.length / 3)
  const score = new Uint8Array(label.length)
  for (let i = 0; i < selected.length; i++) {
    const values = selected[i]
    for (let j = 0; j < label.length; j++)
      if (values[j] > score[j]) {
        label[j] = i + 1
        score[j] = values[j]
      }
  }
  const count = selected.length + 1
  const votes = new Uint8Array(count * (positions.length / 3))
  for (let k = 0; k < indices.length; k++) votes[count * indices[k] + label[Math.floor(k / 3)]]++
  for (let pass = 0; pass < 6; pass++) {
    for (let j = 0; j < label.length; j++) {
      const old = label[j]
      if (!old) continue
      const a = indices[j * 3] * count,
        b = indices[j * 3 + 1] * count,
        c = indices[j * 3 + 2] * count
      let high = 0,
        choice = old
      for (let i = 1; i < count; i++) {
        const value = selected[i - 1][j]
        if (!value) continue
        const support = votes[a + i] + votes[b + i] + votes[c + i] - (i === old ? 3 : 0)
        const cost = value + support * 9
        if (cost > high) {
          choice = i
          high = cost
        }
      }
      if (choice !== old) {
        label[j] = choice
        votes[a + old]--
        votes[b + old]--
        votes[c + old]--
        votes[a + choice]++
        votes[b + choice]++
        votes[c + choice]++
      }
    }
  }
  return label
}

export function paint({ frames, geometry, anchor, scope }: Model, limit: number) {
  const faces = triangles(geometry)
  const all = frames.map((f) => scores(geometry, faces, f, f.index === anchor.frame ? 1.25 : 1))
  const chosen = choose(all, limit, scope === 'room' && all.length > limit ? 65 : 0)
  const labels = assign(
    geometry,
    chosen.map((i) => all[i]),
  )
  return { labels, images: chosen.map((i) => frames[i].index) }
}
