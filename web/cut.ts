import { bounds, type Box, type Surface, type Cloud } from '../core/geometry.ts'
import type { XYZ } from '../core/capture.ts'

export function pointSelection(
  cloud: { positions: Float32Array; bounds: Box; count: number },
  limit: number,
  height: number,
) {
  if (height >= cloud.bounds[4] && limit === cloud.count) return { count: limit, bounds: cloud.bounds }
  const p = cloud.positions
  const box: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  let count = 0
  for (let i = 0; i < limit * 3; i += 3) {
    if (p[i + 1] > height) continue
    count++
    for (let j = 0; j < 3; j++) {
      const v = p[i + j]
      box[j] = Math.min(box[j], v)
      box[j + 3] = Math.max(box[j + 3], v)
    }
  }
  if (!count) box.fill(0)
  return { count, bounds: box }
}

export function cutCloud(cloud: Cloud, limit: number, height: number): Cloud {
  if (height >= cloud.bounds[4] && limit === cloud.hits.length) return cloud
  const positions = new Float32Array(limit * 3),
    colors = new Uint8Array(limit * 3),
    confidence = new Uint8Array(limit),
    hits = new Uint32Array(limit)
  let n = 0
  for (let i = 0; i < limit; i++) {
    if (cloud.positions[3 * i + 1] > height) continue
    for (let j = 0; j < 3; j++) {
      positions[n * 3 + j] = cloud.positions[i * 3 + j]
      colors[n * 3 + j] = cloud.colors[i * 3 + j]
    }
    confidence[n] = cloud.confidence[i]
    hits[n] = cloud.hits[i]
    n++
  }
  return {
    ...cloud,
    bounds: bounds(positions, n * 3),
    positions: positions.subarray(0, n * 3),
    colors: colors.subarray(0, n * 3),
    confidence: confidence.subarray(0, n),
    hits: hits.subarray(0, n),
  }
}

export function cutMesh(mesh: Surface, height: number): Surface {
  if (height >= mesh.bounds[4]) return mesh
  const vertices: number[] = [],
    faces: number[] = [],
    labels: number[] = []
  const idx = new Map<number | string, number>()
  const p = mesh.positions
  function vertex(id: number | string, pos: XYZ) {
    let i = idx.get(id)
    if (i === undefined) {
      i = vertices.length / 3
      vertices.push(...pos)
      idx.set(id, i)
    }
    return i
  }
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ring: number[] = []
    for (let k = 0; k < 3; k++) {
      const a = 3 * mesh.indices[i + k],
        b = 3 * mesh.indices[i + ((k + 1) % 3)]
      const ya = p[a + 1],
        yb = p[b + 1]
      if (ya <= height) ring.push(vertex(a, [p[a], ya, p[a + 2]]))
      if ((ya < height && yb > height) || (ya > height && yb < height)) {
        const f = (height - ya) / (yb - ya)
        ring.push(
          vertex(`${Math.min(a, b)}/${Math.max(a, b)}`, [
            p[a] + (p[b] - p[a]) * f,
            height,
            p[a + 2] + (p[b + 2] - p[a + 2]) * f,
          ]),
        )
      }
    }
    for (let j = 2; j < ring.length; j++) {
      faces.push(ring[0], ring[j - 1], ring[j])
      labels.push(mesh.categories[i / 3])
    }
  }
  return {
    positions: Float32Array.from(vertices),
    indices: Uint32Array.from(faces),
    categories: Uint8Array.from(labels),
    bounds: bounds(vertices),
  }
}
