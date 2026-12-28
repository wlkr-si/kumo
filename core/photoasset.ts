import type { Patch, TextureSource } from './detailmap.ts'
import { bounds } from './geometry.ts'
import { binaryScene } from './gltf.ts'

type Layer = { name: string; extras?: object }
type Geometry = {
  positions: Float32Array
  support: ArrayLike<number>
  conflicts: ArrayLike<number>
  foregroundVertex?: number
}
type Attribute = { name: string; data: Uint8Array | Uint16Array | null; lanes: 2 | 4 }
export function photoAsset(
  info: object,
  { positions, support, conflicts, foregroundVertex }: Geometry,
  groups: Patch[],
  layers: Layer[],
  divide: (patch: Patch) => Uint32Array[],
  attributesOf: Attribute[],
  key: (source: TextureSource) => string,
  photos: Map<string, Uint8Array>,
  compact = false,
) {
  const parts = layers.map(() => [] as object[])
  const chunks: Uint8Array[] = [],
    bufferViews: object[] = [],
    accessors: object[] = [],
    materials: object[] = []
  const textures: object[] = [],
    images: object[] = []
  let length = 0
  function data(array: Float32Array | Uint32Array | Uint16Array | Uint8Array, target?: number) {
    const id = bufferViews.push({ buffer: 0, byteOffset: length, byteLength: array.byteLength, target }) - 1
    chunks.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength))
    length += array.byteLength
    const pad = (4 - (length % 4)) % 4
    if (pad) {
      chunks.push(new Uint8Array(pad))
      length += pad
    }
    return id
  }
  function add(array: Float32Array | Uint32Array | Uint16Array, lanes: 1 | 2 | 3 | 4) {
    const box = lanes === 3 ? bounds(array) : null
    return (
      accessors.push({
        bufferView: data(array, lanes === 1 ? 34963 : 34962),
        componentType: lanes === 1 ? 5125 : array instanceof Uint16Array ? 5123 : 5126,
        count: array.length / lanes,
        type: lanes === 1 ? 'SCALAR' : `VEC${lanes}`,
        ...(box ? { min: box.slice(0, 3), max: box.slice(3) } : {}),
      }) - 1
    )
  }

  for (const patch of groups) {
    const { vertices, texture } = patch
    const p = new Float32Array(vertices.length * 3),
      counts = compact ? new Uint16Array(vertices.length * 2) : new Float32Array(vertices.length * 2)
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i]
      for (let k = 0; k < 3; k++) p[3 * i + k] = positions[3 * v + k]
      counts[2 * i] = support[v]
      counts[2 * i + 1] = conflicts[v]
    }
    const attributes: Record<string, number> = { POSITION: add(p, 3), _KUMO_VIEWS: add(counts, 2) }
    function evidence(data: Uint8Array | Uint16Array, lanes: 2 | 4) {
      const part = new Uint16Array(vertices.length * lanes)
      for (let i = 0; i < vertices.length; i++) {
        const j = vertices[i] * lanes
        for (let k = 0; k < lanes; k++) part[i * lanes + k] = data[j + k]
      }
      return add(part, lanes)
    }

    for (const { name, data, lanes } of attributesOf) if (data) attributes[name] = evidence(data, lanes)
    const pbr: Record<string, unknown> = { metallicFactor: 0, roughnessFactor: 1 }
    const name = texture ? `frame-${key(texture.source)}` : 'unpainted'
    if (texture) {
      const { xy, source } = texture
      const uv = new Float32Array(xy.length)
      const { width, height } = source.reduced ?? source
      const step = source.reduced?.step ?? 1
      for (let i = 0; i < xy.length; i += 2) {
        uv[i] = (xy[i] - source.left + 0.5) / (width * step)
        uv[i + 1] = (xy[i + 1] - source.top + 0.5) / (height * step)
      }
      attributes.TEXCOORD_0 = add(uv, 2)
      const jpeg = photos.get(key(source))
      if (!jpeg) throw new Error(`Missing photo for ${name}`)
      const image = images.push({ name, bufferView: data(jpeg), mimeType: 'image/jpeg' }) - 1
      pbr.baseColorTexture = { index: textures.push({ source: image, sampler: 0 }) - 1 }
    } else pbr.baseColorFactor = [0.21, 0.23, 0.23, 1]
    const material =
      materials.push({
        name,
        pbrMetallicRoughness: pbr,
        extensions: { KHR_materials_unlit: {} },
        extras: texture?.source,
      }) - 1

    const sections = divide(patch)
    for (let i = 0; i < sections.length; i++) {
      const indices = sections[i]
      if (!indices.length) continue
      let start = indices.length
      if (foregroundVertex !== undefined)
        while (start && vertices[indices[start - 3]] >= foregroundVertex) start -= 3
      const extras =
        start < indices.length ? { foregroundTriangles: (indices.length - start) / 3 } : undefined
      parts[i].push({ attributes, indices: add(indices, 1), material, extras })
    }
  }
  const meshes: { primitives: object[] }[] = []
  const nodes = layers.flatMap((layer, i) =>
    parts[i].length ? [{ ...layer, mesh: meshes.push({ primitives: parts[i] }) - 1 }] : [],
  )
  return binaryScene(
    {
      asset: { version: '2.0', generator: 'kumo' },
      extensionsUsed: ['KHR_materials_unlit'],
      scene: 0,
      scenes: [{ nodes: nodes.map((node) => node.mesh) }],
      nodes,
      meshes,
      materials,
      textures,
      images,
      samplers: [{ wrapS: 33071, wrapT: 33071 }],
      buffers: [{ byteLength: length }],
      bufferViews,
      accessors,
      extras: { kumo: info },
    },
    chunks,
    length,
  )
}
