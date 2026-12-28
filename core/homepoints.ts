import type { Frame, Scan } from './capture.ts'
import { type Turn, uprightTurn } from './upright.ts'
import { type ColourFrame, cameraPose, type DepthFrame, depthFrame, walkSelection } from './walkframes.ts'

export type PointFrame = Pick<ColourFrame, 'index' | 'lens' | 'pose'> &
  Pick<Frame, 'width' | 'height' | 'imageWidth' | 'imageHeight'> & {
    turn: Turn
    time: number
    step: number
    count: number
  }

const previewTile = 256
const previewAcross = 8
export const previewSize = previewTile * previewAcross

export function previewLocation(
  source: number,
  number: number,
  frame: Pick<PointFrame, 'width' | 'height' | 'step'>,
) {
  const sheetSize = previewAcross * previewAcross
  return {
    id: `frames-${source}-${Math.floor(number / sheetSize)}`,
    x: (number % previewAcross) * previewTile,
    y: Math.floor((number % sheetSize) / previewAcross) * previewTile,
    width: Math.floor(frame.width / frame.step),
    height: Math.floor(frame.height / frame.step),
  }
}

export const pointBytes = 10
export const depthUnits = 10000
const lanes = 4

function hash(x: number, y: number, z: number) {
  const a = Math.imul(Math.imul(x, 73856093) + y, 19349663) + Math.imul(z, 83492791)
  const b = Math.imul(a ^ (a >>> 16), 0x7feb352d)
  const c = Math.imul(b ^ (b >>> 15), 0x846ca68b)
  return (c ^ (c >>> 16)) >>> 0
}

class Samples {
  private keys: Uint32Array
  private scores: Float32Array
  private owner: Uint16Array
  private data: Uint8Array
  private bins: number
  constructor(
    capacity: number,
    readonly spacing: number,
  ) {
    this.bins = Math.floor(capacity / lanes)
    const size = this.bins * lanes
    this.keys = new Uint32Array(size)
    this.scores = new Float32Array(size)
    this.owner = new Uint16Array(size)
    this.data = new Uint8Array(size * pointBytes)
  }

  private slot(x: number, y: number, z: number, score: number) {
    const key = hash(Math.floor(x / this.spacing), Math.floor(y / this.spacing), Math.floor(z / this.spacing))
    const start = (key % this.bins) * lanes
    let at = start
    for (let i = start; i < start + lanes; i++) {
      if (this.keys[i] === key || !this.scores[i]) {
        if (score <= this.scores[i]) return -1
        at = i
        break
      }
      if (this.keys[i] > this.keys[at]) at = i
      if (i === start + lanes - 1 && this.keys[at] < key) return -1
    }
    this.scores[at] = score
    this.keys[at] = key
    return at
  }

  add(frame: ColourFrame, number: number, stride: number) {
    const { lens, depth: d, width: w, height: h, rgba } = frame
    const [fx, fy, cx, cy] = lens
    const m = cameraPose(frame.pose)
    const bytes = this.data
    for (let y = 1 + ((number >> 1) % stride); y < h - 1; y += stride) {
      const Y = (cy - y) / fy
      for (let x = 1 + (number % stride); x < w - 1; x += stride) {
        const j = y * w + x
        const z = d[j]
        if (!z) continue
        const a = d[j - 1],
          b = d[j + 1],
          c = d[j - w],
          e = d[j + w]
        if (!a || !b || !c || !e) continue
        const X = (x - cx) / fx
        const nx = (b - a) * fx * 0.5
        const ny = (c - e) * fy * 0.5
        const nz = z + nx * X + ny * Y
        const size = Math.sqrt(nx * nx + ny * ny + nz * nz)
        const facing = z / (size * Math.sqrt(1 + X * X + Y * Y))
        if (!(facing >= 0.2)) continue
        const at = this.slot(
          (m[0] * X + m[4] * Y - m[8]) * z + m[12],
          (m[1] * X + m[5] * Y - m[9]) * z + m[13],
          (m[2] * X + m[6] * Y - m[10]) * z + m[14],
          facing / z,
        )
        if (at < 0) continue
        this.owner[at] = number
        const i = at * pointBytes
        const depth = Math.round(z * depthUnits)
        bytes[i] = x
        bytes[i + 1] = y
        bytes[i + 2] = depth
        bytes[i + 3] = depth >>> 8
        bytes[i + 4] = rgba[j * 4]
        bytes[i + 5] = rgba[j * 4 + 1]
        bytes[i + 6] = rgba[j * 4 + 2]
        bytes[i + 7] = 127 + Math.round((127 * nx) / size)
        bytes[i + 8] = 127 + Math.round((127 * ny) / size)
        bytes[i + 9] = 127 + Math.round((127 * nz) / size)
      }
    }
  }

  pack(frames: PointFrame[]) {
    for (let i = 0; i < this.scores.length; i++) if (this.scores[i]) frames[this.owner[i]].count++
    let count = 0
    const next = frames.map((f) => {
      const first = count
      count += f.count
      return first
    })
    const slots = new Uint32Array(count)
    for (let i = 0; i < this.scores.length; i++)
      if (this.scores[i]) slots[next[this.owner[i]]++] = i * pointBytes
    const bytes = new Uint8Array(count * pointBytes)
    const byPixel = new Uint32Array(256 * 256)
    const previous = new Uint8Array(pointBytes)
    let start = 0
    for (const end of next) {
      for (let j = start; j < end; j++) {
        const at = slots[j]
        byPixel[this.data[at] + 256 * this.data[at + 1]] = at + 1
      }
      for (let pixel = 0; pixel < byPixel.length && start < end; pixel++) {
        const at = byPixel[pixel] - 1
        if (at < 0) continue
        byPixel[pixel] = 0
        for (let k = 0; k < pointBytes; k++) {
          const value = this.data[at + k]
          bytes[start + k * count] = value - previous[k]
          previous[k] = value
        }
        start++
      }
      if (start !== end) throw new Error('Could not pack the selected depth samples.')
    }
    return { bytes, count, frames: frames.filter((f) => f.count), spacing: this.spacing }
  }
}

export function unpackHomeSamples(packed: Uint8Array, count: number) {
  if (packed.length !== count * pointBytes)
    throw new Error('Incomplete point data. Export the home page again.')
  const bytes = new Uint8Array(packed.length)
  for (let k = 0; k < pointBytes; k++) {
    let value = 0
    for (let i = 0; i < count; i++) {
      value += packed[i + count * k]
      bytes[i * pointBytes + k] = value
    }
  }
  return bytes
}

export async function sampleHome(
  scan: Scan,
  recordings: number,
  previews = false,
  collect?: (frame: DepthFrame) => void,
) {
  const images = new Map<number, Uint8Array>()
  const { indices, extra } = walkSelection(scan)
  const selected = [...indices, ...extra].sort((a, b) => a - b)
  const frames: PointFrame[] = []
  const capacity = Math.min(600000, Math.floor(1800000 / recordings))
  const samples = new Samples(
    capacity,
    Math.max(0.01, Math.min(0.04, 0.024 * Math.sqrt((selected.length / 240) * (450000 / capacity)))),
  )
  for (const index of selected) {
    const f = scan.frames[index]
    const step = Math.ceil(Math.max(f.width, f.height) / previewTile)
    const frame = await depthFrame(scan, index, { held: false, step })
    collect?.(frame)
    samples.add(frame, frames.length, selected.length > 100 && frame.width * frame.height > 24000 ? 2 : 1)
    const { width, height, imageWidth, imageHeight } = f
    if (previews) images.set(index, frame.rgba)
    frames.push({
      index,
      time: f.time,
      step,
      pose: cameraPose(f.pose),
      lens: frame.lens,
      count: 0,
      width,
      height,
      imageWidth,
      imageHeight,
      turn: uprightTurn(scan, index),
    })
  }
  return { ...samples.pack(frames), images }
}
