import { observations, type Scan } from './capture.ts'
import { type Patch, photoScan, type TextureSource } from './detailmap.ts'
import { Refusal } from './recording.ts'
import type { OtherWalk } from './roompair.ts'
import type { RGB } from './strand.ts'

export type PhotoRows = { width: number; height: number; stride: number; rgba: Uint8Array }

type Join = { x: number; y: number; rgb: RGB; vertex: number }
type Balance = { cols: number; rows: number; rgb: Float32Array }

function sample(rgba: Uint8Array, w: number, h: number, x: number, y: number, contrast: number) {
  if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return
  const avg: RGB = [0, 0, 0]
  for (let k = 0; k < 3; k++) {
    let lo = 255,
      hi = 0,
      sum = 0
    for (let v = y - 1; v <= y + 1; v++)
      for (let u = x - 1; u <= x + 1; u++) {
        const c = rgba[4 * (u + w * v) + k]
        lo = Math.min(lo, c)
        hi = Math.max(hi, c)
        sum += c
      }
    if (hi - lo >= contrast) return
    avg[k] = sum / 9
  }
  return avg
}

const single = { contrast: 24, limit: 39, spread: 5.12, outlier: 65, prior: 0.25 }
const paired = { contrast: 60, limit: 70, spread: 3.5, outlier: 104, prior: 0.12 }

function atJoint(rgba: Uint8Array, w: number, h: number, x: number, y: number) {
  if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return
  const a = Math.floor(x),
    b = Math.floor(y),
    u = x - a,
    v = y - b
  const i = 4 * (a + b * w),
    j = i + 4 * w
  const rgb: RGB = [0, 0, 0]
  for (let k = 0; k < 3; k++) {
    const p = rgba[i + k],
      q = rgba[i + 4 + k],
      r = rgba[j + k],
      s = rgba[j + 4 + k]
    if (Math.max(p, q, r, s) - Math.min(p, q, r, s) > 120) return
    rgb[k] = (p * (1 - u) + q * u) * (1 - v) + (r * (1 - u) + s * u) * v
  }
  return rgb
}

function offset({ cols, rows, rgb }: Balance, s: TextureSource, x: number, y: number, k: number) {
  const u = Math.max(0, ((x + 0.5) * cols) / s.imageWidth - 0.5)
  const v = Math.max(0, ((y + 0.5) * rows) / s.imageHeight - 0.5)
  const a = Math.floor(u),
    b = Math.floor(v),
    r = Math.min(cols - 1, a + 1),
    d = Math.min(rows - 1, b + 1),
    f = u - a,
    g = v - b
  return (
    (1 - g) * ((1 - f) * rgb[3 * (a + b * cols) + k] + f * rgb[3 * (r + b * cols) + k]) +
    g * ((1 - f) * rgb[3 * (a + d * cols) + k] + f * rgb[3 * (r + d * cols) + k])
  )
}

function localBalance(coarse: Balance, s: TextureSource, joins: Join[], sums: Float32Array) {
  const fine = field(s, joins, sums, { limit: 48, spread: 1.5, outlier: 75, prior: 0.23 }, 14, 1.15)
  const { rows, cols, rgb } = fine
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++)
      for (let k = 0; k < 3; k++) {
        const i = 3 * (x + cols * y) + k
        const base = offset(
          coarse,
          s,
          ((x + 0.5) * s.imageWidth) / cols - 0.5,
          ((y + 0.5) * s.imageHeight) / rows - 0.5,
          k,
        )
        rgb[i] = Math.max(-76, Math.min(76, rgb[i] + base))
      }
  return fine
}

function field(
  { imageWidth: w, imageHeight: h }: TextureSource,
  joins: Join[],
  sums: Float32Array,
  { limit, spread, outlier, prior }: Omit<typeof single, 'contrast'>,
  cell = 64,
  gain = 1,
): Balance {
  const cols = Math.ceil(w / cell),
    rows = Math.ceil(h / cell)
  const bins = new Float32Array(cols * rows * 4)
  for (const { x, y, rgb, vertex } of joins) {
    const j = vertex * 4,
      count = sums[j + 3]
    if (count < 2) continue
    const a = sums[j] / count - rgb[0],
      b = sums[j + 1] / count - rgb[1],
      c = sums[j + 2] / count - rgb[2]
    if (Math.max(Math.abs(a), Math.abs(b), Math.abs(c)) >= outlier) continue
    const i = 4 * (Math.floor((x * cols) / w) + cols * Math.floor((y * rows) / h))
    bins[i] += a
    bins[i + 1] += b
    bins[i + 2] += c
    bins[i + 3]++
  }
  const rgb = new Float32Array(cols * rows * 3)
  const weights = new Float64Array(cols * rows).fill(prior)
  const falloff = Float64Array.from({ length: 51 }, (_, i) => Math.exp(-i / spread))
  for (let v = 0; v < rows; v++)
    for (let u = 0; u < cols; u++) {
      const j = 4 * (u + cols * v)
      if (!bins[j + 3]) continue
      for (let y = Math.max(0, v - 5); y <= Math.min(rows - 1, v + 5); y++)
        for (let x = Math.max(0, u - 5); x <= Math.min(cols - 1, u + 5); x++) {
          const i = x + cols * y
          const f = falloff[(u - x) ** 2 + (v - y) ** 2]
          weights[i] += f * bins[j + 3]
          for (let k = 0; k < 3; k++) rgb[3 * i + k] += f * bins[j + k]
        }
    }
  for (let i = 0; i < weights.length; i++)
    for (let j = 3 * i; j < 3 * i + 3; j++)
      rgb[j] = Math.min(limit, Math.max(-limit, (gain * rgb[j]) / weights[i]))
  return { rows, cols, rgb }
}

export async function exposure(scan: Scan, groups: Patch[], vertices: number, other?: OtherWalk) {
  return balancePhotos(groups, vertices, (source) => photoScan(scan, source, other), !!other)
}

export async function balancePhotos(
  groups: Patch[],
  vertices: number,
  recordingFor: (source: TextureSource) => Scan,
  multiple: boolean,
  model?: ReadonlyMap<TextureSource, Uint8Array>,
) {
  const profile = multiple ? paired : single
  const count = new Uint16Array(vertices)
  const sums = new Float32Array(4 * vertices)
  const common = new Map<TextureSource, Join[]>()
  const local = new Map<TextureSource, Join[]>()
  for (const group of groups) if (group.texture) for (const v of group.vertices) count[v]++
  for (const { vertices: ids, texture } of groups) {
    if (!texture) continue
    const { source, xy } = texture
    const recording = recordingFor(source)
    const f = recording.frames[source.frame]
    const rgba = model?.get(source) ?? (await observations(recording, f)).rgba
    const joints: Join[] = [],
      nearby: Join[] = []
    if (model) local.set(source, nearby)
    for (let i = 0; i < ids.length; i++) {
      const v = ids[i]
      if (count[v] < 2) continue
      const x = xy[2 * i],
        y = xy[2 * i + 1]
      if (model) {
        const rgb = atJoint(
          rgba,
          f.width,
          f.height,
          ((x + 0.5) * f.width) / f.imageWidth - 0.5,
          ((y + 0.5) * f.height) / f.imageHeight - 0.5,
        )
        if (rgb) nearby.push({ x, y, rgb, vertex: v })
      }
      const rgb = sample(
        rgba,
        f.width,
        f.height,
        Math.round((x * f.width) / f.imageWidth),
        Math.round((y * f.height) / f.imageHeight),
        profile.contrast,
      )
      if (!rgb) continue
      joints.push({ x, y, rgb, vertex: v })
      for (let k = 0; k < 3; k++) sums[4 * v + k] += rgb[k]
      sums[4 * v + 3]++
    }
    common.set(source, joints)
  }
  const result = new Map<TextureSource, Balance>()
  for (const [source, joins] of common)
    result.set(
      source,
      model ? field(source, joins, sums, profile, 96, 1.12) : field(source, joins, sums, profile),
    )
  if (!model) return result
  sums.fill(0)
  for (const [source, joins] of local) {
    const balance = result.get(source) as Balance
    for (const { x, y, rgb, vertex } of joins) {
      for (let k = 0; k < 3; k++) {
        rgb[k] += offset(balance, source, x, y, k)
        sums[4 * vertex + k] += rgb[k]
      }
      sums[4 * vertex + 3]++
    }
  }
  for (const [source, joins] of local)
    result.set(source, localBalance(result.get(source) as Balance, source, joins, sums))
  return result
}

const padding = 24
const opaqueBlack = new Uint32Array(Uint8Array.of(0, 0, 0, 255).buffer)[0]

function visible({ left, top, width: w, height: h }: TextureSource, xy: Float32Array, indices: Uint32Array) {
  const mask = new Uint8Array(w * h)
  const first = new Int32Array(h).fill(w)
  const last = new Int32Array(h).fill(-1)
  for (let j = 0; j < indices.length; j += 3) {
    const a = 2 * indices[j],
      b = 2 * indices[j + 1],
      c = 2 * indices[j + 2]
    const x = xy[a] - left,
      y = xy[a + 1] - top
    const bx = xy[b] - left,
      by = xy[b + 1] - top,
      cx = xy[c] - left,
      cy = xy[c + 1] - top
    const area = (bx - x) * (cy - y) - (by - y) * (cx - x)
    if (!area) continue
    const low = Math.max(0, Math.ceil(Math.min(x, bx, cx))),
      high = Math.min(w - 1, Math.floor(Math.max(x, bx, cx)))
    const bottom = Math.min(h - 1, Math.floor(Math.max(y, by, cy)))
    for (let v = Math.max(0, Math.ceil(Math.min(y, by, cy))); v <= bottom; v++) {
      first[v] = Math.min(first[v], low)
      last[v] = Math.max(last[v], high)
      for (let u = low; u <= high; u++) {
        const s = ((u - x) * (cy - y) - (v - y) * (cx - x)) / area
        const t = ((v - y) * (bx - x) - (u - x) * (by - y)) / area
        if (s >= 0 && t >= 0 && s + t <= 1) mask[v * w + u] = 1
      }
    }
  }
  return { mask, first, last }
}

function extend(rgba: Uint8Array, spans: ReturnType<typeof visible>, w: number, h: number) {
  const { mask, first, last } = spans
  const colour = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h)
  const leftEdge = new Int32Array(h)
  const rightEdge = new Int32Array(h)
  for (let y = 0; y < h; y++) {
    let low = w,
      high = -1
    for (let v = Math.max(0, y - padding); v <= Math.min(h - 1, y + padding); v++) {
      low = Math.min(low, first[v])
      high = Math.max(high, last[v])
    }
    leftEdge[y] = Math.max(0, low - padding)
    rightEdge[y] = Math.min(w - 1, high + padding)
  }
  const grow = (dir: number) => {
    for (let row = 0; row < h; row++) {
      const y = dir > 0 ? row : h - 1 - row
      const length = rightEdge[y] - leftEdge[y] + 1
      let i = y * w + (dir > 0 ? leftEdge[y] : rightEdge[y])
      for (let col = 0; col < length; col++, i += dir) {
        if (mask[i] === 1) continue
        const left = col ? mask[i - dir] : 0
        const above = row ? mask[i - w * dir] : 0
        const horizontal = !above || (!!left && left <= above)
        const distance = horizontal ? left : above
        if (!distance || distance > padding || (mask[i] && mask[i] <= distance + 1)) continue
        mask[i] = distance + 1
        colour[i] = colour[i - dir * (horizontal ? 1 : w)]
      }
    }
  }
  grow(1)
  grow(-1)
}

export function texels(
  picture: PhotoRows,
  texture: NonNullable<Patch['texture']>,
  indices: Uint32Array,
  balance: Balance,
) {
  const { xy, source } = texture
  const { imageWidth, imageHeight, width, height, left, top } = source
  if (picture.width !== imageWidth || picture.height !== imageHeight)
    throw new Refusal(
      'image_size_mismatch',
      'A photo has a different size from its calibration. Choose a different recording.',
      'invalid',
    )
  const spans = visible(source, xy, indices)
  const { mask, first, last } = spans
  const rgba = new Uint8Array(width * height * 4)
  new Uint32Array(rgba.buffer).fill(opaqueBlack)
  const { cols, rows, rgb } = balance
  const strip = new Float64Array(3 * width * rows)
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < width; x++) {
      const u = Math.max(0, ((x + left + 0.5) * cols) / imageWidth - 0.5)
      const l = Math.floor(u),
        r = Math.min(cols - 1, l + 1),
        t = u - l
      const at = 3 * (y * width + x)
      for (let k = 0; k < 3; k++)
        strip[at + k] = rgb[3 * (y * cols + l) + k] * (1 - t) + rgb[3 * (y * cols + r) + k] * t
    }
  for (let y = 0; y < height; y++) {
    const v = Math.max(0, ((y + top + 0.5) * rows) / imageHeight - 0.5)
    const a = Math.floor(v),
      b = Math.min(rows - 1, a + 1),
      s = v - a
    for (let x = first[y]; x <= last[y]; x++) {
      const i = y * width + x
      if (!mask[i]) continue
      const lo = 3 * (a * width + x),
        hi = 3 * (b * width + x)
      const j = (y + top) * picture.stride + (x + left) * 4
      for (let k = 0; k < 3; k++) {
        const value = picture.rgba[j + k] + strip[lo + k] * (1 - s) + strip[hi + k] * s
        rgba[4 * i + k] = Math.max(0, Math.min(255, Math.round(value)))
      }
    }
  }
  extend(rgba, spans, width, height)
  if (source.reduced) {
    const { width: w, height: h, step } = source.reduced
    const out = new Uint8Array(w * h * 4)
    if (step !== 2) {
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const x0 = x * step,
            y0 = y * step
          const x1 = Math.min(width, x0 + step),
            y1 = Math.min(height, y0 + step)
          let red = 0,
            green = 0,
            blue = 0
          for (let v = y0; v < y1; v++)
            for (let j = 4 * (v * width + x0), end = 4 * (v * width + x1); j < end; j += 4) {
              red += rgba[j]
              green += rgba[j + 1]
              blue += rgba[j + 2]
            }
          const n = (x1 - x0) * (y1 - y0),
            i = 4 * (y * w + x)
          out[i] = Math.round(red / n)
          out[i + 1] = Math.round(green / n)
          out[i + 2] = Math.round(blue / n)
          out[i + 3] = 255
        }
      return { width: w, height: h, rgba: out }
    }
    for (let y = 0; y < h; y++) {
      const down = 2 * y + 1 < height ? 4 * width : 0
      for (let x = 0; x < w; x++) {
        const i = 4 * (y * w + x)
        const a = 8 * (y * width + x)
        const b = 2 * x + 1 < width ? a + 4 : a
        for (let k = 0; k < 3; k++)
          out[i + k] = (rgba[a + k] + rgba[b + k] + rgba[a + down + k] + rgba[b + down + k] + 2) >> 2
        out[i + 3] = 255
      }
    }
    return { width: w, height: h, rgba: out }
  }
  return { width, height, rgba }
}
