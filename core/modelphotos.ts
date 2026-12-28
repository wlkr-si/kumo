import type { Patch, TextureSource } from './detailmap.ts'
import { Refusal } from './recording.ts'
import { joinColours } from './seams.ts'
import { type Choice, choose } from './texture.ts'
import type { ColourFrame } from './walkframes.ts'
import { extraPhotos, photoRater, type witness } from './witness.ts'

type Mesh = ReturnType<typeof witness>
export type PhotoFrame = ColourFrame & { priority: number; named?: boolean }

function gaps(mesh: Mesh, choices: Choice[]) {
  const count = mesh.indices.length / 3
  const painted = new Uint8Array(count)
  for (const { faces } of choices) for (const j of faces) painted[j] = 1
  const missing = new Uint32Array(count)
  let n = 0
  for (let j = 0; j < count; j++) if (!painted[j]) missing[n++] = j
  return missing.subarray(0, n)
}

function subset(mesh: Mesh, missing: Uint32Array, stride: number) {
  const n = Math.floor(missing.length / stride)
  const positions = new Float32Array(Math.min(mesh.positions.length, n * 9))
  const indices = new Uint32Array(3 * n)
  const local = new Uint32Array(mesh.positions.length / 3)
  let count = 0
  for (let i = 0; i < n; i++) {
    const face = missing[Math.floor((i + 0.5) * stride)]
    for (let k = 0; k < 3; k++) {
      const old = mesh.indices[3 * face + k]
      if (!local[old]) {
        for (let c = 0; c < 3; c++) positions[3 * count + c] = mesh.positions[3 * old + c]
        local[old] = ++count
      }
      indices[3 * i + k] = local[old] - 1
    }
  }
  return photoRater({ positions: positions.subarray(0, 3 * count), indices, step: mesh.step })
}

function shortlist(mesh: Mesh, missing: Uint32Array, frames: PhotoFrame[]) {
  const used = new Set(mesh.images)
  const others = frames.map((_, i) => i).filter((i) => !used.has(i))
  if (!others.length || !missing.length) return []
  const stride = Math.max(1, Math.min(16, Math.floor(missing.length / 256)))
  const n = Math.floor(missing.length / stride)
  const { candidate } = subset(mesh, missing, stride)
  const scores = others.map((id) => candidate(frames[id]))
  return choose(scores, extraPhotos, 225, n, 1 / n).map((k) => others[k])
}

export async function labelPhotos(mesh: Mesh, frames: PhotoFrame[], load: (i: number) => Promise<void>) {
  const { candidate, label } = photoRater(mesh)
  const choices: Choice[] = []
  for (const i of mesh.images) {
    await load(i)
    choices.push(candidate(frames[i]))
  }
  const primary = mesh.images.length
  const missing = gaps(mesh, choices)
  const more = shortlist(mesh, missing, frames)
  if (more.length) {
    const fill = subset(mesh, missing, 1)
    for (const i of more) {
      await load(i)
      const scores = fill.candidate(frames[i])
      if (!scores.faces.length) continue
      for (let k = 0; k < scores.faces.length; k++) scores.faces[k] = missing[scores.faces[k]]
      mesh.images.push(i)
      choices.push(scores)
    }
  }
  const labels = label(choices)
  joinColours(
    mesh,
    labels,
    choices,
    mesh.images.map((id) => frames[id]),
  )
  return { labels, primary }
}

function detail({ texture, indices }: Patch, frame: ColourFrame) {
  if (!texture || frame.width < 3 || frame.height < 3) return indices.length
  const { xy, source } = texture
  const { width, height, rgba } = frame
  const sx = width / source.imageWidth,
    sy = height / source.imageHeight
  const luma = (i: number) => rgba[i] * 0.3 + rgba[i + 1] * 0.6 + rgba[i + 2] * 0.1
  let weight = 0
  for (let j = 0; j < indices.length; j += 3) {
    const a = 2 * indices[j],
      b = 2 * indices[j + 1],
      c = 2 * indices[j + 2]
    const x = Math.max(1, Math.min(width - 2, Math.round(((xy[a] + xy[b] + xy[c]) * sx) / 3)))
    const y = Math.max(1, Math.min(height - 2, Math.round(((xy[a + 1] + xy[b + 1] + xy[c + 1]) * sy) / 3)))
    const i = (y * width + x) * 4,
      centre = luma(i)
    const contrast =
      (Math.abs(centre - luma(i - 4)) +
        Math.abs(centre - luma(i + 4)) +
        Math.abs(centre - luma(i - 4 * width)) +
        Math.abs(centre - luma(i + 4 * width))) *
      0.25
    const area =
      Math.abs((xy[b] - xy[a]) * (xy[c + 1] - xy[a + 1]) - (xy[c] - xy[a]) * (xy[b + 1] - xy[a + 1])) * 0.5
    weight += (16 + Math.min(contrast, 80)) * Math.sqrt(Math.sqrt(area))
  }
  return weight
}

export function budgetTextures(groups: Patch[], pixels: number, photos: Map<TextureSource, PhotoFrame>) {
  const budget = 96_000_000
  if (pixels <= budget) return pixels
  const costs = groups.flatMap((g) => {
    if (!g.texture) return []
    const source = g.texture.source
    const frame = photos.get(source)
    if (!frame) throw new Error('Missing texture frame')
    return [{ source, weight: detail(g, frame) * (frame.named ? 2 : 1) }]
  })
  while (pixels > budget) {
    let cost = Infinity
    let lower: (() => void) | undefined
    for (const { source: s, weight } of costs) {
      const before = s.reduced ?? s
      const step = (s.reduced?.step ?? 1) + 1
      const width = Math.ceil(s.width / step),
        height = Math.ceil(s.height / step)
      const saved = before.width * before.height - width * height
      if (!saved) continue
      const penalty = (weight * Math.log(step / (step - 1))) / saved
      if (penalty < cost) {
        cost = penalty
        lower = () => {
          s.reduced = { width, height, step }
          pixels -= saved
        }
      }
    }
    if (!lower)
      throw new Refusal(
        'large_textures',
        'The pictures are too large. Choose fewer recordings.',
        'unavailable',
      )
    lower()
  }
  return pixels
}
