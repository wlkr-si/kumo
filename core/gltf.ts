import { view } from './capture.ts'
import { bounds, grouped, type Surface } from './geometry.ts'

export function glb(mesh: Surface) {
  const chunks: Uint8Array[] = []
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number; target: number }[] = []
  const accessors: Record<string, unknown>[] = []
  const nodes: { name: string; mesh: number }[] = []
  const meshes: Record<string, unknown>[] = []
  let length = 0
  function add(array: Float32Array | Uint32Array) {
    const positions = array instanceof Float32Array
    chunks.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength))
    bufferViews.push({
      buffer: 0,
      byteOffset: length,
      byteLength: array.byteLength,
      target: positions ? 34962 : 34963,
    })
    length += array.byteLength
    const box = positions ? bounds(array) : null
    return (
      accessors.push({
        bufferView: bufferViews.length - 1,
        componentType: positions ? 5126 : 5125,
        type: positions ? 'VEC3' : 'SCALAR',
        count: positions ? array.length / 3 : array.length,
        ...(box ? { min: box.slice(0, 3), max: box.slice(3) } : {}),
      }) - 1
    )
  }
  for (const [name, group] of grouped(mesh)) {
    const local: number[] = [],
      mapping = new Map<number, number>()
    const index = Uint32Array.from(group, (id) => {
      let i = mapping.get(id)
      if (i === undefined) {
        i = local.length / 3
        local.push(mesh.positions[id * 3], mesh.positions[id * 3 + 1], mesh.positions[id * 3 + 2])
        mapping.set(id, i)
      }
      return i
    })
    const POSITION = add(Float32Array.from(local))
    nodes.push({ name, mesh: meshes.length })
    meshes.push({ name, primitives: [{ attributes: { POSITION }, indices: add(index), material: 0 }] })
  }
  const json = {
    asset: { version: '2.0', generator: 'kumo' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials: [{ doubleSided: true, pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.85 } }],
    buffers: [{ byteLength: length }],
    bufferViews,
    accessors,
  }
  return binaryScene(json, chunks, length)
}

export function binaryScene(json: object, chunks: Uint8Array[], length: number) {
  const text = new TextEncoder().encode(JSON.stringify(json))
  const padded = Math.ceil(text.length / 4) * 4
  const output = new Uint8Array(28 + padded + length)
  const header = view(output)
  for (const [i, x] of [0x46546c67, 2, output.length, padded, 0x4e4f534a].entries())
    header.setUint32(i * 4, x, true)
  output.fill(32, 20, 20 + padded)
  output.set(text, 20)
  header.setUint32(20 + padded, length, true)
  header.setUint32(24 + padded, 0x004e4942, true)
  let offset = 28 + padded
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.length
  }
  return output
}
