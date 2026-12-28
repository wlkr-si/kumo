import { view } from './capture.ts'
import type { TextureSource } from './detailmap.ts'
import type { ModelInfo } from './modelasset.ts'
import { validateStops } from './modelstops.ts'
import { Refusal } from './select.ts'
import { extraPhotos, primaryPhotos } from './witness.ts'

type Primitive = {
  attributes: Record<string, number>
  indices: number
  material: number
  extras?: { foregroundTriangles: number }
}
type File = {
  asset: { version: string; generator: string }
  scenes: { nodes: number[] }[]
  scene: number
  nodes: { mesh: number; extras: { floor: number; overhead: boolean } }[]
  meshes: { primitives: Primitive[] }[]
  accessors: { bufferView: number; count: number; type: string; componentType: number; byteOffset?: number }[]
  buffers: { byteLength: number }[]
  bufferViews: { buffer: number; byteOffset: number; byteLength: number; byteStride?: number }[]
  materials: { extras?: TextureSource; pbrMetallicRoughness: { baseColorTexture?: { index: number } } }[]
  textures: { source: number }[]
  images: { mimeType: string; bufferView: number }[]
  extras: { kumo: ModelInfo }
}

export type ModelPatch = {
  positions: Float32Array
  views: Uint16Array
  sample: Uint16Array
  through: Uint16Array
  sections: { floor: number; overhead: boolean; indices: Uint32Array; foregroundTriangles: number }[]
  texture: { source: TextureSource; uv: Float32Array; jpeg: Uint8Array } | null
}
export type Model = { info: ModelInfo; patches: ModelPatch[] }
export const modelByteLimit = 384 * 1024 * 1024

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid model')
}

function unpack(data: Uint8Array): Model {
  check(data.length <= modelByteLimit)
  const header = view(data)
  const at = (i: number) => header.getUint32(i, true)
  check(at(0) === 0x46546c67 && at(4) === 2 && at(8) === data.length && at(16) === 0x4e4f534a)
  const end = 20 + at(12)
  check(
    end <= 32 * 1024 * 1024 &&
      end % 4 === 0 &&
      at(end + 4) === 0x004e4942 &&
      at(end) === data.length - end - 8,
  )
  const doc = JSON.parse(new TextDecoder().decode(data.subarray(20, end))) as File
  const info = doc.extras.kumo
  check(
    doc.asset.version === '2.0' &&
      doc.asset.generator === 'kumo' &&
      info.kind === 'kumo-model' &&
      info.version === 1,
  )
  check(/^model-[0-9a-f]{24}$/.test(info.id) && info.units === 'metres' && info.up === 'Y')
  check(doc.buffers.length === 1 && doc.buffers[0].byteLength === at(end))
  check(
    info.floors.length > 0 &&
      info.floors.length <= 64 &&
      info.floors.every((f, i) => f.floor === i + 1 && Number.isFinite(f.y)),
  )
  const sources = new Set(info.sources.map((s) => s.recordingId))
  check(info.cameras.length >= 2 && info.cameras.length <= 4096 && sources.size > 0 && sources.size <= 12)
  const numbers = (a: number[], count: number) =>
    Array.isArray(a) && a.length === count && a.every(Number.isFinite)
  check(numbers(info.box, 6))
  for (const c of info.cameras) {
    check(
      sources.has(c.recordingId) && Number.isSafeInteger(c.frame) && c.frame >= 0 && Number.isFinite(c.time),
    )
    check(
      numbers(c.pose, 16) &&
        numbers(c.recordedPose, 16) &&
        numbers(c.lens, 4) &&
        c.lens[0] > 0 &&
        c.lens[1] > 0,
    )
    check(
      [c.width, c.height, c.depthWidth, c.depthHeight, c.stride, c.imageWidth, c.imageHeight].every(
        (v) => Number.isSafeInteger(v) && v > 0 && v <= 16384,
      ),
    )
  }
  info.stops ??= []
  validateStops(info.stops, info.cameras)
  function bytes(id: number) {
    const b = doc.bufferViews[id]
    check(
      b.buffer === 0 &&
        !b.byteStride &&
        Number.isSafeInteger(b.byteOffset) &&
        b.byteOffset >= 0 &&
        b.byteOffset % 4 === 0,
    )
    check(Number.isSafeInteger(b.byteLength) && b.byteLength > 0 && b.byteOffset + b.byteLength <= at(end))
    const start = end + 8 + b.byteOffset
    return data.subarray(start, start + b.byteLength)
  }
  function access<T extends Float32Array | Uint32Array | Uint16Array>(
    key: number,
    lanes: number,
    ctor: { new (b: ArrayBufferLike, offset: number, length: number): T; BYTES_PER_ELEMENT: number },
  ): T {
    const a = doc.accessors[key],
      b = bytes(a.bufferView)
    check(
      a.type === (lanes === 1 ? 'SCALAR' : `VEC${lanes}`) && !a.byteOffset && Number.isSafeInteger(a.count),
    )
    check(a.componentType === (ctor.BYTES_PER_ELEMENT === 2 ? 5123 : lanes === 1 ? 5125 : 5126))
    check(b.length === a.count * lanes * ctor.BYTES_PER_ELEMENT)
    return new ctor(b.buffer, b.byteOffset, a.count * lanes)
  }
  const patches: ModelPatch[] = []
  const byMaterial = new Map<number, { patch: ModelPatch; attributes: Record<string, number> }>()
  const viewsConsidered = info.surface.foregroundViews ?? 0
  check(
    Number.isSafeInteger(viewsConsidered) && viewsConsidered >= 0 && viewsConsidered <= info.cameras.length,
  )
  let foreground = 0,
    triangles = 0,
    vertices = 0,
    photos = 0,
    supplemental = 0,
    recovered = 0
  function patchFor(g: Primitive): ModelPatch {
    const a = g.attributes
    const found = byMaterial.get(g.material)
    if (found) {
      check(Object.keys(found.attributes).every((k) => found.attributes[k] === a[k]))
      return found.patch
    }
    const positions = access(a.POSITION, 3, Float32Array)
    const views = access(a._KUMO_VIEWS, 2, Uint16Array)
    const sample = access(a._KUMO_SAMPLE, 4, Uint16Array)
    const through = access(a._KUMO_THROUGH, 4, Uint16Array)
    const n = positions.length / 3
    vertices += n
    check(
      vertices <= 8_000_000 && views.length === n * 2 && sample.length === n * 4 && through.length === n * 4,
    )
    for (let i = 0; i < positions.length; i++) {
      const axis = i % 3
      check(positions[i] >= info.box[axis] && positions[i] <= info.box[axis + 3])
    }
    for (const arr of [sample, through]) {
      const lane = Number(arr === through)
      for (let j = 0; j < n; j++) {
        const i = 4 * j,
          id = arr[i],
          count = views[2 * j + lane]
        if (!id) {
          check(lane && count === 0)
          continue
        }
        const c = info.cameras[id - 1]
        check(
          count > 0 &&
            count <= info.cameras.length &&
            arr[i + 1] < c.width &&
            arr[i + 2] < c.height &&
            arr[i + 3] >= 1500 &&
            arr[i + 3] <= 50000,
        )
      }
    }
    const patch: ModelPatch = { positions, views, sample, through, texture: null, sections: [] }
    const m = doc.materials[g.material]
    if (m.extras) {
      photos++
      const source = m.extras
      check(source.supplemental === undefined || source.supplemental === true)
      if (source.supplemental) supplemental++
      const c = info.cameras.find((f) => f.recordingId === source.recordingId && f.frame === source.frame)
      check(c && c.time === source.time && numbers(source.pose, 16) && numbers(source.intrinsics, 4))
      check(c.pose.every((v, i) => source.pose[i] === v))
      const map = m.pbrMetallicRoughness.baseColorTexture
      check(
        map &&
          source.width > 0 &&
          source.height > 0 &&
          source.imageWidth === c.imageWidth &&
          source.imageHeight === c.imageHeight,
      )
      const image = doc.images[doc.textures[map.index].source],
        jpeg = bytes(image.bufferView)
      const uv = access(a.TEXCOORD_0, 2, Float32Array)
      for (let i = 0; i < uv.length; i++) check(uv[i] >= 0 && uv[i] <= 1)
      check(uv.length === 2 * n && image.mimeType === 'image/jpeg' && jpeg[0] === 255 && jpeg[1] === 216)
      patch.texture = { source, jpeg, uv }
    } else check(a.TEXCOORD_0 === undefined)
    patches.push(patch)
    byMaterial.set(g.material, { patch, attributes: a })
    return patch
  }
  check(doc.materials.length <= primaryPhotos + extraPhotos + 1 && doc.nodes.length <= 2 * info.floors.length)
  for (const id of doc.scenes[doc.scene].nodes) {
    const {
      mesh,
      extras: { floor, overhead },
    } = doc.nodes[id]
    check(info.floors[floor - 1]?.floor === floor && typeof overhead === 'boolean')
    for (const g of doc.meshes[mesh].primitives) {
      const part = patchFor(g)
      const indices = access(g.indices, 1, Uint32Array)
      triangles += indices.length / 3
      if (part.texture?.source.supplemental) recovered += indices.length / 3
      check(triangles <= 5_600_000 && indices.length % 3 === 0)
      const limit = part.positions.length / 3
      for (let i = 0; i < indices.length; i++) check(indices[i] < limit)
      const foregroundTriangles = g.extras?.foregroundTriangles ?? 0
      check(
        Number.isSafeInteger(foregroundTriangles) &&
          foregroundTriangles >= 0 &&
          foregroundTriangles * 3 <= indices.length,
      )
      for (let j = indices.length - 3 * foregroundTriangles; j < indices.length; j += 3) {
        const id = part.sample[indices[j] * 4]
        for (let k = j; k < j + 3; k++) {
          const v = indices[k]
          check(part.views[v * 2] >= 2 && part.sample[4 * v] === id)
        }
      }
      foreground += foregroundTriangles
      part.sections.push({ floor, overhead, indices, foregroundTriangles })
    }
  }
  check(foreground === (info.surface.foregroundTriangles ?? 0) && (!foreground || viewsConsidered > 0))
  check(triangles > 0 && triangles === info.surface.triangles && photos > 0 && photos === info.surface.photos)
  check(
    photos - supplemental <= primaryPhotos &&
      supplemental <= extraPhotos &&
      supplemental === (info.surface.supplementalPhotos ?? 0) &&
      recovered === (info.surface.recoveredTriangles ?? 0),
  )
  return { info, patches }
}

export function readModel(data: Uint8Array): Model {
  try {
    return unpack(data)
  } catch {
    throw new Refusal(
      'invalid_model',
      'Open the original GLB from kumo model. A room detail, edited GLB or incomplete file cannot supply home evidence.',
      'invalid',
    )
  }
}
