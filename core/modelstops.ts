import { Refusal } from './recording.ts'

export type ModelFrame = { recordingId: string; frame: number }
export type ModelStop = ModelFrame & { label: string }

export function recordingCamera<T extends ModelFrame>(cameras: T[], at: ModelFrame) {
  const source = cameras.filter((f) => f.recordingId === at?.recordingId)
  const camera = source.find((f) => f.frame === at.frame)
  if (!camera)
    throw new Refusal(
      'unknown_camera',
      'Choose an exact frame used in the model. Check nearby frames or choose one of the listed viewpoints.',
      'request',
      {
        nearby: source
          .map(({ recordingId, frame }) => ({ recordingId, frame }))
          .sort((a, b) => Math.abs(a.frame - at.frame) - Math.abs(b.frame - at.frame))
          .slice(0, 4),
      },
    )
  return camera
}

export function resolveFrame(stops: ModelStop[], at: ModelFrame | string): ModelFrame {
  if (typeof at !== 'string') return at
  const stop = stops.find((s) => s.label.toLowerCase() === at.trim().toLowerCase())
  if (!stop)
    throw new Refusal('unknown_camera', 'Choose a named viewpoint or a recording and frame.', 'request', {
      labels: stops.map((s) => s.label),
    })
  return { recordingId: stop.recordingId, frame: stop.frame }
}

export function validateStops(stops: ModelStop[], cameras?: ModelFrame[]) {
  if (!Array.isArray(stops) || stops.length > 48)
    throw new Refusal('invalid_argument', 'Choose up to 48 named viewpoints.', 'request')
  const labels = new Set<string>()
  const used = new Set<string>()
  for (const s of stops) {
    const name = typeof s?.label === 'string' ? s.label.trim() : ''
    const key = `${s?.recordingId}/${s?.frame}`
    if (
      !name ||
      name !== s.label ||
      name.length > 64 ||
      /[\p{Cc},]/u.test(name) ||
      labels.has(name.toLowerCase()) ||
      used.has(key) ||
      !s.recordingId ||
      !Number.isSafeInteger(s.frame) ||
      s.frame < 0
    )
      throw new Refusal(
        'invalid_argument',
        'Give each viewpoint its own recording and frame and a unique label of up to 64 characters without commas.',
        'request',
      )
    labels.add(name.toLowerCase())
    used.add(key)
    if (cameras) recordingCamera(cameras, s)
  }
  return used
}
