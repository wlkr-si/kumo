import type { Patch, TextureSource } from './detailmap.ts'
import type { Box } from './geometry.ts'
import { floorIndex } from './homeview.ts'
import type { ModelSurface } from './model.ts'
import { photoAsset } from './photoasset.ts'
import { sha256 } from './recording.ts'

export const modelPhotoKey = ({ recordingId, frame }: TextureSource) => `${recordingId}-${frame}`

export function sections(floors: { y: number }[], p: Float32Array, { indices: t, vertices: v }: Patch) {
  const count = floors.length * 2
  const labels = new Uint8Array(t.length / 3)
  const sizes = new Uint32Array(count)
  for (let j = 0; j < t.length; j += 3) {
    const y = (p[3 * v[t[j]] + 1] + p[3 * v[t[j + 1]] + 1] + p[3 * v[t[j + 2]] + 1]) / 3
    const i = floorIndex(floors, y)
    const k = 2 * i + Number(y > floors[i].y + 2.1)
    labels[j / 3] = k
    sizes[k] += 3
  }
  const result = Array.from(sizes, (n) => new Uint32Array(n))
  sizes.fill(0)
  for (let i = 0; i < t.length; i += 3) {
    const k = labels[i / 3],
      group = result[k],
      j = sizes[k]
    group[j] = t[i]
    group[j + 1] = t[i + 1]
    group[j + 2] = t[i + 2]
    sizes[k] += 3
  }
  return result
}

export type ModelInfo = Awaited<ReturnType<typeof modelInfo>>

export async function modelInfo(model: ModelSurface, hashes: Map<string, string>) {
  const { recordings, floors, geometry, groups, cameras, refinement, texels, stops } = model
  const { positions, support, conflicts } = geometry
  const sources = recordings.map((r) => ({ ...r, sha256: hashes.get(r.recordingId) }))
  const key = { kind: 'kumo-model' as const, version: 1 as const, sources, floors, stops }
  const visited = new Uint8Array(support.length)
  let vertices = 0,
    repeated = 0,
    disputed = 0,
    unpainted = 0,
    photos = 0,
    supplementalPhotos = 0,
    recoveredTriangles = 0
  const box: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (const { vertices: vs, indices, texture } of groups) {
    if (texture) {
      photos++
      if (texture.source.supplemental) {
        supplementalPhotos++
        recoveredTriangles += indices.length / 3
      }
    } else unpainted += indices.length / 3
    for (const v of vs) {
      if (visited[v]) continue
      visited[v] = 1
      vertices++
      if (support[v] >= 2) repeated++
      if (conflicts[v]) disputed++
      for (let k = 0; k < 3; k++) {
        const x = positions[3 * v + k]
        box[k] = Math.min(box[k], x)
        box[k + 3] = Math.max(box[k + 3], x)
      }
    }
  }
  const notes = [
    'This is a reconstruction in metres, Y up. Grid spacing alone does not establish accuracy. Measure on the original recordings.',
    'Grey surfaces lack a matching photo. Gaps mean unknown. Colour can show details the depth camera never resolved.',
    'Edges are cut back where repeated depth loses support. New vertices are checked against the original depth frames.',
    'Support counts depth samples near each vertex. A conflict means the camera saw farther through it. Movement and tracking errors can cause conflicts.',
    'Only colour can use weaker depth or a depth match within 1.5 pixels. Neither adds depth evidence.',
    'Photos are cropped and reduced according to detail. Colour is balanced across photos, then adjusted locally along joins. Pixel references point to the originals.',
    'Supplemental photos cover triangles that had no initial colour match. They add no depth evidence.',
    'Floor and overhead layers meet 2.1 m above each floor. This cut is for looking inside.',
  ]
  if (!geometry.foregroundViews)
    notes.push('Foreground repair exceeded the surface budget. Only the fused surface is included.')
  if (geometry.foregroundTriangles)
    notes.push(
      'Foreground patches join nearby depth readings from one camera. Each corner also has support in another frame. The triangle between them is reconstructed.',
    )
  if (sources.some((s) => s.partial))
    notes.push('One or more recordings ended early. Only complete frames were used.')
  if (model.shapeFit.movedVertices)
    notes.push(
      'Repeated depth measurements adjust surface corners before the support check. The movement limit in shapeFit is not an accuracy estimate.',
    )
  if (refinement.applied)
    notes.push(
      'Camera corrections apply only to this reconstruction. Each depth example keeps its original recording position.',
    )
  if (refinement.surface?.applied)
    notes.push(
      'Nearby depth views refine each camera within a continuous part of the walk. The surface comparison checks placement on other views. Use model-check for the exported triangles.',
    )
  if (stops.length)
    notes.push(
      'Named cameras get preference for colour. Check each viewpoint’s photoTriangles for its contribution. Labels come from the caller. They do not identify objects.',
    )
  const record = {
    ...key,
    units: 'metres' as const,
    up: 'Y' as const,
    use: 'inspection-only' as const,
    box,
    surface: {
      vertices,
      triangles: geometry.indices.length / 3,
      cellMetres: geometry.step,
      photos,
      texels,
      unpainted,
      supplementalPhotos,
      recoveredTriangles,
      repeatedVertices: repeated,
      verticesWithConflict: disputed,
      discardedTriangles: geometry.removed,
      clippedTriangles: geometry.clipped,
      shapeFit: model.shapeFit,
      foregroundViews: geometry.foregroundViews,
      foregroundTriangles: geometry.foregroundTriangles,
    },
    refinement,
    cameras,
    notes,
  }
  const id = `model-${(await sha256(JSON.stringify([record, geometry.images]))).slice(0, 24)}`
  return { ...record, id }
}

export function modelGLB(
  info: ModelInfo,
  { geometry, groups }: ModelSurface,
  photos: Map<string, Uint8Array>,
) {
  const layers = info.floors.flatMap(({ floor }) => [
    { name: `Floor ${floor}`, extras: { floor, overhead: false } },
    { name: `Floor ${floor} overhead`, extras: { floor, overhead: true } },
  ])
  return photoAsset(
    info,
    geometry,
    groups,
    layers,
    (p) => sections(info.floors, geometry.positions, p),
    [
      { name: '_KUMO_SAMPLE', data: geometry.sample, lanes: 4 },
      { name: '_KUMO_THROUGH', data: geometry.through, lanes: 4 },
    ],
    modelPhotoKey,
    photos,
    true,
  )
}
