import { transform, type XYZ } from './capture.ts'
import { type LandmarkFit, repeatedDetail, type Walk, type WalkFrame, worldPoint } from './walkframes.ts'

type Feature = { frame: number; point: XYZ; vector: Float32Array; keys: number[] }
export type Match = LandmarkFit['matches'][number]
type Index = { features: Feature[]; starts: Uint32Array; members: Uint32Array }
const cache = new WeakMap<WalkFrame[], Index>()
const checks = new WeakMap<WalkFrame[], Index>()
export const landmarkRadius = 0.12
const minimumSimilarity = 0.9
const maxVisits = 2_000_000
const maxPairs = 65_536
const tables = 8
const bits = 14
const taps = new Uint8Array(tables * bits * 8)
for (let i = 0, seed = 1; i < taps.length; i++) {
  seed = (Math.imul(seed, 1664525) + 1013904223) | 0
  taps[i] = seed >>> 25
}

function hashKeys(v: Float32Array) {
  const keys: number[] = []
  for (let table = 0; table < tables; table++) {
    let key = table
    for (let i = table * bits * 8; i < (table + 1) * bits * 8; i += 8) {
      const a = v[taps[i]] + v[taps[i + 1]] + v[taps[i + 2]] + v[taps[i + 3]]
      const b = v[taps[i + 4]] + v[taps[i + 5]] + v[taps[i + 6]] + v[taps[i + 7]]
      key = 2 * key + Number(a > b)
    }
    keys.push(key)
  }
  return keys
}

function gradientHistogram(patch: Float32Array) {
  const vector = new Float32Array(128)
  let total = 0
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const p = (y + 1) * 18 + x + 1
      const dx = patch[p + 1] - patch[p - 1],
        dy = patch[p + 18] - patch[p - 18]
      const a = Math.abs(dx),
        b = Math.abs(dy)
      const main = Math.abs(a - b),
        side = Math.SQRT2 * Math.min(a, b)
      const k = 8 * ((y >> 2) * 4 + (x >> 2))
      vector[k + (a > b ? (dx < 0 ? 4 : 0) : dy < 0 ? 6 : 2)] += main
      vector[k + (dx < 0 ? (dy < 0 ? 5 : 3) : dy < 0 ? 7 : 1)] += side
      total += main + side
    }
  if (!total) return null
  for (let j = 0; j < vector.length; j++) vector[j] = Math.sqrt(vector[j] / total)
  return vector
}

function features(frame: WalkFrame) {
  const { grey, depth, width: w, height: h, pose, lens } = frame
  if (Math.hypot(pose[1], pose[5]) < 0.2) return []
  const score = new Float32Array(w * h)
  for (let y = 4; y < h - 4; y++) {
    const start = y * w + 3
    let leftXX = 0,
      leftXY = 0,
      leftYY = 0,
      midXX = 0,
      midXY = 0,
      midYY = 0
    for (let i = start; i < (y + 1) * w - 3; i++) {
      let rightXX = 0,
        rightXY = 0,
        rightYY = 0
      for (let p = i - w; p <= i + w; p += w) {
        const dx = grey[p + 1] - grey[p - 1],
          dy = grey[p + w] - grey[p - w]
        rightXX += dx * dx
        rightXY += dx * dy
        rightYY += dy * dy
      }
      if (i >= start + 2 && depth[i - 1]) {
        const xx = leftXX + midXX + rightXX,
          xy = leftXY + midXY + rightXY,
          yy = leftYY + midYY + rightYY
        score[i - 1] = (xx * yy - xy * xy) / (xx + yy + 1)
      }
      leftXX = midXX
      leftXY = midXY
      leftYY = midYY
      midXX = rightXX
      midXY = rightXY
      midYY = rightYY
    }
  }
  const peaks: number[] = []
  for (let i = w + 1; i < grey.length - w - 1; i++) {
    const s = score[i]
    if (s > 500 && s > score[i - 1] && s >= score[i + 1] && s > score[i - w] && s >= score[i + w])
      peaks.push(i)
  }
  const patch = new Float32Array(18 * 18)
  const out: Feature[] = []
  const roll = Math.atan2(pose[1], pose[5])
  const c = Math.cos(roll),
    s = Math.sin(roll)
  for (const i of peaks.sort((a, b) => score[b] - score[a])) {
    if (!score[i]) continue
    const x = i % w,
      y = (i - x) / w
    const step = Math.min(2, Math.max(1, (lens[0] * 0.25) / (16 * depth[i])))
    const r = Math.ceil(8.5 * step * (Math.abs(c) + Math.abs(s))) + 1
    if (x < r || y < r || x + r >= w || y + r >= h) continue
    for (let j = i - 6 * w; j <= i + 6 * w; j += w) score.fill(0, j - 6, j + 7)
    for (let row = 0; row < 18; row++)
      for (let col = 0; col < 18; col++) {
        const u = x + step * ((col - 8.5) * c - (row - 8.5) * s)
        const v = y + step * ((row - 8.5) * c + (col - 8.5) * s)
        const p = Math.floor(v) * w + Math.floor(u)
        const a = u - Math.floor(u),
          b = v - Math.floor(v)
        patch[row * 18 + col] =
          (1 - b) * ((1 - a) * grey[p] + a * grey[p + 1]) + b * ((1 - a) * grey[p + w] + a * grey[p + w + 1])
      }
    const vector = gradientHistogram(patch)
    if (vector)
      out.push({ frame: frame.index, point: worldPoint(frame, x, y), vector, keys: hashKeys(vector) })
    if (out.length === 96) break
  }
  return out
}

function extract(frames: WalkFrame[], held = false) {
  const kept = held ? checks : cache
  let found = kept.get(frames)
  if (!found) {
    const points = frames.filter((f) => f.held === held && f.grey.length).flatMap(features)
    const starts = new Uint32Array((tables << bits) + 1)
    const members = new Uint32Array(points.length * tables)
    for (const point of points) for (const key of point.keys) starts[key]++
    for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1]
    for (let i = points.length - 1; i >= 0; i--) for (const key of points[i].keys) members[--starts[key]] = i
    found = { features: points, starts, members }
    kept.set(frames, found)
  }
  return found
}

function similarity(a: Feature, b: Feature) {
  const left = a.vector,
    right = b.vector
  let score = 0
  for (let k = 0; k < 128; k++) score += left[k] * right[k]
  return score
}

export function nearbyDetails(a: WalkFrame, b: WalkFrame) {
  const left = features(a),
    right = features(b)
  const best = (points: Feature[]) => points.map(() => ({ id: -1, score: minimumSimilarity }))
  const first = best(left),
    last = best(right)
  for (let i = 0; i < left.length; i++)
    for (let j = 0; j < right.length; j++) {
      const score = similarity(left[i], right[j])
      if (score > first[i].score) first[i] = { score, id: j }
      else if (score === first[i].score) first[i].id = -1
      if (score > last[j].score) last[j] = { score, id: i }
      else if (score === last[j].score) last[j].id = -1
    }
  const result: { a: XYZ; b: XYZ; change: XYZ }[] = []
  for (let i = 0; i < left.length; i++) {
    const j = first[i].id
    if (j < 0 || last[j].id !== i) continue
    const a = left[i].point,
      b = right[j].point
    const change: XYZ = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    if (Math.hypot(...change) < 0.5) result.push({ a, b, change })
  }
  return result
}

function correspondences(from: Index, to: Index) {
  const seen = new Int32Array(to.features.length).fill(-1)
  const pairs: { a: Feature; b: Feature; score: number }[] = []
  let visits = 0
  for (let i = 0; i < from.features.length; i++) {
    const a = from.features[i]
    for (const key of a.keys) {
      const start = to.starts[key],
        end = to.starts[key + 1]
      visits += end - start
      if (visits > maxVisits) repeatedDetail()
      const common = end - start > 64 || from.starts[key + 1] - from.starts[key] > 64
      for (let n = start; n < end; n++) {
        const j = to.members[n]
        if (seen[j] === i) continue
        seen[j] = i
        const b = to.features[j]
        if (common && !a.keys.some((k, t) => k !== key && b.keys[t] === k)) continue
        const score = similarity(a, b)
        if (score < minimumSimilarity) continue
        if (pairs.length >= maxPairs) repeatedDetail()
        pairs.push({ a, b, score })
      }
    }
  }
  const groups = new Map<string, Match[]>()
  const all: Match[] = []
  for (const { a, b } of pairs.sort((p, q) => q.score - p.score)) {
    const id = `${a.frame}:${b.frame}`
    const group = groups.get(id) ?? []
    if (group.some((p) => p.a === a.point || p.b === b.point)) continue
    const match = { a: a.point, b: b.point, from: a.frame, to: b.frame }
    group.push(match)
    groups.set(id, group)
    all.push(match)
  }
  return { all, groups: [...groups.values()] }
}

export function gravityFit(matches: Match[]) {
  let x = 0,
    y = 0,
    z = 0,
    u = 0,
    w = 0
  for (const { a, b } of matches) {
    x += a[0]
    y += b[1] - a[1]
    z += a[2]
    u += b[0]
    w += b[2]
  }
  const n = matches.length
  x /= n
  y /= n
  z /= n
  u /= n
  w /= n
  let dot = 0,
    cross = 0
  for (const { a, b } of matches) {
    dot += (a[0] - x) * (b[0] - u) + (a[2] - z) * (b[2] - w)
    cross += (a[2] - z) * (b[0] - u) - (a[0] - x) * (b[2] - w)
  }
  const angle = Math.atan2(cross, dot)
  const c = Math.cos(angle),
    s = Math.sin(angle)
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, u - c * x - s * z, y, w + s * x - c * z, 1]
}

function squaredError(m: number[], { a, b }: Match) {
  const x = m[0] * a[0] + m[8] * a[2] + m[12] - b[0],
    y = a[1] + m[13] - b[1],
    z = m[0] * a[2] - m[8] * a[0] + m[14] - b[2]
  return x * x + y * y + z * z
}

function consensus(group: Match[]) {
  let best: Match[] = []
  for (let i = 1; i < Math.min(16, group.length); i++)
    for (let j = 0; j < i; j++) {
      const p = group[i],
        q = group[j]
      if (Math.hypot(p.a[0] - q.a[0], p.a[2] - q.a[2]) < 0.4) continue
      if (Math.hypot(p.b[0] - q.b[0], p.b[2] - q.b[2]) < 0.4) continue
      const m = gravityFit([p, q])
      if (squaredError(m, p) > 0.08 ** 2) continue
      const hits = group.filter((p) => squaredError(m, p) < landmarkRadius ** 2)
      if (hits.length > best.length) best = hits
    }
  return best
}

function extend(fit: LandmarkFit, source: Feature[], target: Feature[]): LandmarkFit | null {
  const cell = (x: number, z: number) =>
    Math.floor(x / landmarkRadius) * 65536 + Math.floor(z / landmarkRadius)
  const bins = new Map<number, Feature[]>()
  const used = new Set(fit.matches.flatMap(({ a, b }) => [a, b]))
  for (const p of target) {
    if (used.has(p.point)) continue
    const k = cell(p.point[0], p.point[2])
    const bin = bins.get(k)
    if (bin) bin.push(p)
    else bins.set(k, [p])
  }
  const extras: { a: Feature; b: Feature; score: number; error: number }[] = []
  let visits = 0
  for (const a of source) {
    if (used.has(a.point)) continue
    const [x, y, z] = transform(fit.transform, ...a.point)
    const k = cell(x, z)
    for (const dx of [-65536, 0, 65536])
      for (let dz = -1; dz <= 1; dz++) {
        const bin = bins.get(k + dx + dz)
        if (!bin) continue
        visits += bin.length
        if (visits > maxVisits) repeatedDetail()
        for (const b of bin) {
          const error = (x - b.point[0]) ** 2 + (y - b.point[1]) ** 2 + (z - b.point[2]) ** 2
          if (error >= landmarkRadius ** 2) continue
          const score = similarity(a, b)
          if (score < minimumSimilarity) continue
          if (extras.length >= maxPairs) repeatedDetail()
          extras.push({ a, b, score, error })
        }
      }
  }
  const matches = fit.matches.slice()
  for (const { a, b } of extras.sort((p, q) => q.score - p.score || p.error - q.error)) {
    if (used.has(a.point) || used.has(b.point)) continue
    used.add(a.point)
    used.add(b.point)
    matches.push({ a: a.point, b: b.point, from: a.frame, to: b.frame })
  }
  if (matches.length === fit.matches.length) return null
  const pose = gravityFit(matches)
  const kept = matches.filter((p) => squaredError(pose, p) < landmarkRadius ** 2)
  if (kept.length <= fit.matches.length) return null
  const original = new Set(fit.matches)
  return { matches: kept, transform: pose, guided: kept.filter((p) => !original.has(p)).length }
}

function passEvidence(all: Match[], transform: number[]) {
  const used = new Set<XYZ>()
  const distinct: Match[] = []
  const cameras = new Map<string, { passFrame: number; walkFrame: number; landmarks: number }>()
  for (const p of all) {
    if (used.has(p.a) || used.has(p.b) || squaredError(transform, p) > 0.08 ** 2) continue
    used.add(p.a)
    used.add(p.b)
    if (distinct.every((q) => between(p.a, q.a) >= 0.4 && between(p.b, q.b) >= 0.4)) distinct.push(p)
    const key = `${p.from}/${p.to}`
    const pair = cameras.get(key) ?? { passFrame: p.from, walkFrame: p.to, landmarks: 0 }
    pair.landmarks++
    cameras.set(key, pair)
  }
  const pairs = [...cameras.values()].sort((a, b) => b.landmarks - a.landmarks)
  return {
    landmarks: used.size / 2,
    places: distinct.length,
    passFrames: new Set(pairs.map((p) => p.passFrame)).size,
    walkFrames: new Set(pairs.map((p) => p.walkFrame)).size,
    pairs: pairs.slice(0, 3),
  }
}

export function checkPassDetails(pass: WalkFrame[], walk: WalkFrame[], transform: number[]) {
  return passEvidence(correspondences(extract(pass, true), extract(walk, true)).all, transform)
}

export function rivalPass(pass: Walk, walk: Walk, accepted: number[]) {
  const elsewhere = (p: Match) => between(transform(accepted, ...p.a), p.b) > 0.6
  const groups: Match[][] = []
  const indexes = (w: Walk) => [extract(w.fit), extract(w.held, true)]
  const source = indexes(pass),
    target = indexes(walk)
  for (const left of source)
    for (const right of target)
      for (const group of correspondences(left, right).groups) {
        const distant = group.filter(elsewhere)
        if (distant.length) groups.push(distant)
      }
  const { fits, seeds } = proposals(groups.flat(), groups, 1)
  const competing = (fit: LandmarkFit) => {
    const evidence = passEvidence(fit.matches.filter(elsewhere), fit.transform)
    const { landmarks, places, passFrames, walkFrames } = evidence
    if (places < 4 || passFrames < 3) return null
    return (landmarks >= 10 && walkFrames >= 2) || (landmarks >= 16 && places >= 6) ? evidence : null
  }
  for (const fit of fits) {
    const rival = competing(fit)
    if (rival) return rival
  }
  if (!seeds.length) return null
  const a = source.flatMap((s) => s.features),
    b = target.flatMap((s) => s.features)
  for (const matches of seeds.slice(0, 3)) {
    const fit = extend({ transform: gravityFit(matches), matches }, a, b)
    const rival = fit && competing(fit)
    if (rival) return rival
  }
  return null
}

function proposals(all: Match[], groups: Match[][], frames: number) {
  const seeds = groups
    .map(consensus)
    .filter((g) => g.length >= 2)
    .sort((a, b) => b.length - a.length)
  const modes: (LandmarkFit & { score: number })[] = []
  let work = 0
  for (const group of seeds) {
    let transform = gravityFit(group)
    const sameHeading = (m: LandmarkFit) =>
      Math.hypot(m.transform[0] - transform[0], m.transform[8] - transform[8]) < 0.05
    if (modes.some((m) => sameHeading(m) && group.every((p) => squaredError(m.transform, p) < 0.05 ** 2)))
      continue
    let matches = group
    for (const radius of [0.25, 0.18, 0.14, landmarkRadius]) {
      work += all.length
      if (work > 16_000_000) repeatedDetail()
      matches = all.filter((p) => squaredError(transform, p) < radius * radius)
      if (matches.length < 8) break
      if (radius > landmarkRadius) {
        const tight = matches.filter((p) => squaredError(transform, p) < (landmarkRadius / 4) ** 2)
        if (tight.length >= 12 && tight.length * 3 >= matches.length) matches = tight
      }
      transform = gravityFit(matches)
    }
    const used = new Set<XYZ>()
    matches = matches.filter(({ a, b }) => {
      if (used.has(a) || used.has(b)) return false
      used.add(a)
      used.add(b)
      return true
    })
    if (matches.length < 8) continue
    transform = gravityFit(matches)
    matches = matches.filter((p) => squaredError(transform, p) < landmarkRadius ** 2)
    if (matches.length < 8) continue
    const a = new Set(matches.map((p) => p.from)).size
    const b = new Set(matches.map((p) => p.to)).size
    if (Math.min(a, b) < frames) continue
    const score = Math.sqrt(a * b) * matches.length
    const near = modes.find(
      (m) =>
        sameHeading(m) &&
        matches.filter((p) => squaredError(m.transform, p) < landmarkRadius ** 2).length >
          matches.length * 0.8,
    )
    if (!near) modes.push({ transform, matches, score })
    else if (near.score < score) Object.assign(near, { transform, matches, score })
    if (modes.length > 16) repeatedDetail()
  }
  const fits = modes
    .sort((a, b) => b.score - a.score)
    .map(({ transform, matches }) => ({ transform, matches }))
  return { fits, seeds }
}

export function landmarkFits(from: WalkFrame[], to: WalkFrame[]) {
  const { all, groups } = correspondences(extract(from), extract(to))
  const { fits, seeds } = proposals(all, groups, 3)
  const recover = () =>
    fits
      .map((fit) => extend(fit, extract(from).features, extract(to).features))
      .filter((f): f is LandmarkFit => !!f)
  return { fits, seeds, groups, recover, gapAt: (placement: number[]) => localGap(seeds, placement) }
}

export type LocalGap = {
  metres: number
  landmarks: number
  from: { frame: number; at: XYZ }
  to: { frame: number; at: XYZ }
}

const between = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

function localGap(groups: Match[][], m: number[]): LocalGap | null {
  const offsets = groups.slice(0, 128).flatMap((group) => {
    if (group.length < 4) return []
    const points = group.map((match) => {
      const [x, y, z] = transform(m, ...match.a)
      const [u, v, w] = match.b
      const delta: XYZ = [x - u, y - v, z - w]
      return { ...match, delta, metres: Math.hypot(...delta) }
    })
    points.sort((p, q) => p.metres - q.metres)
    const centre = points[points.length >> 1]
    if (centre.metres <= landmarkRadius || centre.metres > 0.6) return []
    const same = points.filter((p) => between(p.delta, centre.delta) <= 0.07)
    return same.length >= Math.max(3, points.length * 0.6) ? [{ centre, same }] : []
  })
  let best: LocalGap | null = null
  for (const { centre } of offsets) {
    const from = new Set<number>()
    const to = new Set<number>()
    const seen: (typeof centre)[] = []
    for (const { centre: other, same } of offsets) {
      if (between(centre.delta, other.delta) > 0.07 || between(centre.b, other.b) > 2) continue
      for (const p of same) {
        if (seen.length >= 64) break
        if (between(p.b, centre.b) > 2 || between(p.delta, centre.delta) > 0.07) continue
        if (seen.some((q) => between(p.b, q.b) < 0.15 || between(p.a, q.a) < 0.15)) continue
        seen.push(p)
        from.add(p.from)
        to.add(p.to)
      }
    }
    if (from.size < 3 || to.size < 3 || seen.length < 6 || seen.length <= (best?.landmarks ?? 0)) continue
    if (!seen.some((p) => between(p.b, seen[0].b) >= 0.8)) continue
    seen.sort((p, q) => p.metres - q.metres)
    const middle = seen[seen.length >> 1]
    if (middle.metres <= landmarkRadius) continue
    const here = (point: XYZ) => point.map((v) => Number(v.toFixed(4))) as XYZ
    best = {
      metres: Number(middle.metres.toFixed(4)),
      landmarks: seen.length,
      from: { frame: middle.from, at: here(middle.a) },
      to: { frame: middle.to, at: here(middle.b) },
    }
  }
  return best
}
