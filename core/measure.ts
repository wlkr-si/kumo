import { observations, RecordingError, type Scan, unproject } from './capture.ts'

export async function pickPoint(scan: Scan, [id, x, y]: number[]) {
  const f = scan.frames[id]
  if (!(f && [id, x, y].every(Number.isInteger) && x >= 0 && y >= 0 && x < f.width && y < f.height))
    throw new RecordingError('outside_depth_grid', 'Outside depth grid.', 'request')
  const { depth, confidence } = await observations(scan, f)
  const k = x + y * f.width,
    d = depth.getFloat32(4 * k, true)
  if (!(d > 0 && Number.isFinite(d) && confidence[k] <= 2))
    throw new RecordingError('missing_depth', 'No depth at this pixel.', 'unavailable')
  return { frame: id, x, y, confidence: confidence[k], world: unproject(f, x, y, d) }
}

export type Picked = Awaited<ReturnType<typeof pickPoint>>

export function lengthReport(source: string, a: Picked, b: Picked, known?: number) {
  const distance = Math.hypot(...a.world.map((x, i) => x - b.world[i]))
  return {
    source,
    a,
    b,
    metres: distance,
    inches: distance / 0.0254,
    ...(known
      ? {
          referenceMetres: known,
          errorMillimetres: 1000 * (distance - known),
          errorPercent: 100 * (distance / known - 1),
        }
      : {}),
  }
}
