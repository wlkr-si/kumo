import type { detailSurface } from './detail.ts'
import { faceNormals } from './geometry.ts'

type Model = Awaited<ReturnType<typeof detailSurface>>
type Surface = Pick<Model['geometry'], 'positions' | 'indices'>
export type Visible = { indices: Uint32Array; values: Float32Array }
export type Choice = { faces: Uint32Array; values: Uint8Array; total: number }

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
  frame: { pose: number[] },
  set: Visible,
  priority: number,
  scratch: {
    agreement: Float32Array
    ids: Uint32Array
    weights: Uint8Array
    incident: ReturnType<typeof adjacency>
  },
) {
  const { indices: t } = surface
  const m = frame.pose
  const { agreement, ids, weights } = scratch
  const { first: cursor, faces: incident } = scratch.incident
  for (let i = 0; i < set.indices.length; i++) agreement[set.indices[i]] = set.values[i]
  let total = 0,
    used = 0
  for (let s = 0; s < set.indices.length; s++) {
    const vertex = set.indices[s]
    const first = agreement[vertex]
    for (let at = cursor[vertex]; at < cursor[vertex + 1]; at++) {
      const j = incident[at] * 3
      const low = Math.min(first, agreement[t[j + 1]], agreement[t[j + 2]])
      if (!low) continue
      const dx = m[12] - centres[j],
        dy = m[13] - centres[j + 1],
        dz = m[14] - centres[j + 2]
      const r2 = dx * dx + dy * dy + dz * dz
      const cosine = (dx * normals[j] + dy * normals[j + 1] + dz * normals[j + 2]) / Math.sqrt(r2)
      if (cosine < 0.08) continue
      const value = Math.min(
        255,
        Math.round((priority * low * Math.sqrt(cosine) * 165) / Math.sqrt(0.6 + r2)),
      )
      if (!value) continue
      ids[used] = j / 3
      weights[used++] = value
      total += value
    }
  }
  for (let i = 0; i < set.indices.length; i++) agreement[set.indices[i]] = 0
  return { faces: ids.slice(0, used), values: weights.slice(0, used), total }
}

export function choose(all: Choice[], limit: number, coverage: number, size: number, minimum = 0.12) {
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
    if (winner < 0 || gain < best.length * minimum) break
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

function adjacency(n: number, vertices: Uint32Array, stride = 1) {
  const first = new Uint32Array(n + 1)
  for (let k = 0; k < vertices.length; k += stride) first[vertices[k]]++
  for (let i = 1; i < first.length; i++) first[i] += first[i - 1]
  const faces = new Uint32Array(vertices.length / stride)
  for (let k = 0; k < vertices.length; k += stride) faces[--first[vertices[k]]] = Math.floor(k / 3)
  return { first, faces }
}

function assign({ indices, positions }: Surface, selected: Choice[]) {
  const label = new Uint16Array(indices.length / 3)
  const score = new Uint8Array(label.length)
  const start = new Uint32Array(label.length + 1)
  for (const { faces } of selected) for (const j of faces) start[j]++
  for (let i = 1; i < start.length; i++) start[i] += start[i - 1]
  const options = new Uint16Array(start[label.length])
  const strengths = new Uint8Array(options.length)
  for (let i = 0; i < selected.length; i++) {
    const { values, faces } = selected[i]
    for (let k = 0; k < faces.length; k++) {
      const j = faces[k]
      const at = --start[j]
      options[at] = i + 1
      strengths[at] = values[k]
      if (values[k] > score[j]) {
        label[j] = i + 1
        score[j] = values[k]
      }
    }
  }
  const { first, faces } = adjacency(positions.length / 3, indices)
  const votes = new Uint8Array(selected.length + 1)
  const pending = new Uint8Array(label.length).fill(1)
  for (let pass = 0; pass < 6; pass++) {
    let changes = 0
    for (let j = 0; j < label.length; j++) {
      if (!pending[j]) continue
      pending[j] = 0
      const old = label[j]
      if (!old || start[j + 1] - start[j] < 2) continue
      for (let a = start[j]; a < start[j + 1]; a++) votes[options[a]] = 0
      for (let i = 3 * j; i < 3 * j + 3; i++) {
        const v = indices[i]
        for (let k = first[v]; k < first[v + 1]; k++) votes[label[faces[k]]]++
      }
      let high = 0,
        choice = old
      for (let n = start[j + 1] - 1; n >= start[j]; n--) {
        const i = options[n]
        const cost = strengths[n] + (votes[i] - (i === old ? 3 : 0)) * 9
        if (cost > high) {
          choice = i
          high = cost
        }
      }
      if (choice !== old) {
        label[j] = choice
        changes++
        for (let i = 3 * j; i < 3 * j + 3; i++) {
          const v = indices[i]
          for (let k = first[v]; k < first[v + 1]; k++) pending[faces[k]] = 1
        }
      }
    }
    if (!changes) break
  }
  return label
}

export function painter(geometry: Surface) {
  const faces = triangles(geometry)
  const size = geometry.indices.length / 3
  const scratch = {
    agreement: new Float32Array(geometry.positions.length / 3),
    incident: adjacency(geometry.positions.length / 3, geometry.indices, 3),
    ids: new Uint32Array(size),
    weights: new Uint8Array(size),
  }
  return {
    rate: (frame: { pose: number[] }, set: Visible, priority: number) =>
      scores(geometry, faces, frame, set, priority, scratch),
    label: (selected: Choice[]) => assign(geometry, selected),
    size,
  }
}

export function paint({ frames, geometry, anchor, scope, companion }: Model, limit: number) {
  const { rate, label, size } = painter(geometry)
  const rateFrame = (f: Model['frames'][number], priority: number) => {
    const set = geometry.photoScores.get(f.index)
    if (!set) throw new Error(`Missing photo scores for frame ${f.index}`)
    return rate(f, set, priority)
  }
  const all = frames.map((f) => rateFrame(f, f.index === anchor.frame ? 1.25 : 1))
  if (companion) {
    for (const f of companion.frames) all.push(rateFrame(f, 0.6))
    frames = frames.concat(companion.frames)
  }
  const chosen = choose(all, limit, scope === 'room' && all.length > limit ? 65 : 0, size)
  const labels = label(chosen.map((i) => all[i]))
  return { labels, images: chosen.map((i) => frames[i]) }
}
