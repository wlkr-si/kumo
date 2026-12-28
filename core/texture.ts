import { faceNormals } from './geometry.ts'
import type { detailSurface } from './detail.ts'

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
  frame: Model['frames'][number],
  priority: number,
  scratch: { agreement: Float32Array; ids: Uint32Array; weights: Uint8Array },
) {
  const { indices: t } = surface
  const m = frame.pose
  const set = surface.photoScores.get(frame.index)
  if (!set) throw new Error(`Missing photo scores for frame ${frame.index}`)
  const { agreement, ids, weights } = scratch
  agreement.fill(0)
  for (let i = 0; i < set.indices.length; i++) agreement[set.indices[i]] = set.values[i]
  let total = 0,
    used = 0
  for (let j = 0; j < t.length; j += 3) {
    const first = agreement[t[j]]
    if (!first) continue
    const low = Math.min(first, agreement[t[j + 1]], agreement[t[j + 2]])
    if (!low) continue
    const dx = m[12] - centres[j],
      dy = m[13] - centres[j + 1],
      dz = m[14] - centres[j + 2]
    const r2 = dx * dx + dy * dy + dz * dz
    const cosine = (dx * normals[j] + dy * normals[j + 1] + dz * normals[j + 2]) / Math.sqrt(r2)
    if (cosine < 0.08) continue
    const value = Math.min(255, Math.round((priority * low * Math.sqrt(cosine) * 165) / Math.sqrt(0.6 + r2)))
    if (!value) continue
    ids[used] = j / 3
    weights[used++] = value
    total += value
  }
  return { faces: ids.slice(0, used), values: weights.slice(0, used), total }
}

function choose(all: ReturnType<typeof scores>[], limit: number, coverage: number, size: number) {
  const best = new Uint8Array(size)
  const chosen: number[] = []
  const candidates = all.map(({ values, faces, total }, index) => ({
    values,
    faces,
    index,
    bound: total + values.length * coverage,
  }))
  for (let n = 0; n < limit; n++) {
    let winner = -1,
      gain = 0
    candidates.sort((a, b) => b.bound - a.bound || a.index - b.index)
    for (const candidate of candidates) {
      const { values, index, bound, faces } = candidate
      if (bound < gain || (bound === gain && index > winner)) break
      let total = n ? 0 : bound
      if (n)
        for (let k = 0; k < faces.length; k++) {
          const before = best[faces[k]]
          if (values[k] > before) total += values[k] - before + (before ? 0 : coverage)
        }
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
    const { values, faces } = all[winner]
    for (let i = 0; i < faces.length; i++) best[faces[i]] = Math.max(best[faces[i]], values[i])
  }
  return chosen
}

function assign(surface: Surface, selected: ReturnType<typeof scores>[]) {
  const { indices, positions } = surface
  const label = new Uint8Array(indices.length / 3)
  const score = new Uint8Array(label.length)
  const count = selected.length + 1
  const options = new Uint8Array(label.length * count)
  const strengths = new Uint8Array(options.length)
  for (let i = 0; i < selected.length; i++) {
    const { values, faces } = selected[i]
    for (let k = 0; k < faces.length; k++) {
      const j = faces[k]
      const start = j * count
      options[start]++
      const at = start + options[start]
      options[at] = i + 1
      strengths[at] = values[k]
      if (values[k] > score[j]) {
        label[j] = i + 1
        score[j] = values[k]
      }
    }
  }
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
      const start = j * count
      for (let n = 1; n <= options[start]; n++) {
        const i = options[start + n]
        const value = strengths[start + n]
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

export function paint({ frames, geometry, anchor, scope, companion }: Model, limit: number) {
  const faces = triangles(geometry)
  const size = geometry.indices.length / 3
  const scratch = {
    agreement: new Float32Array(geometry.positions.length / 3),
    ids: new Uint32Array(size),
    weights: new Uint8Array(size),
  }
  const all = frames.map((f) => scores(geometry, faces, f, f.index === anchor.frame ? 1.25 : 1, scratch))
  if (companion) {
    for (const f of companion.frames) all.push(scores(geometry, faces, f, 0.6, scratch))
    frames = frames.concat(companion.frames)
  }
  const chosen = choose(all, limit, scope === 'room' && all.length > limit ? 65 : 0, size)
  const labels = assign(
    geometry,
    chosen.map((i) => all[i]),
  )
  return { labels, images: chosen.map((i) => frames[i]) }
}
