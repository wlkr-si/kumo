import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openRecording } from '../core/recording.ts'
import { Refusal, selectTime } from '../core/select.ts'
import { decodeFrame } from './decode.ts'
import { drawMarks } from './draw.ts'
import { fileSource } from './files.ts'
import { withTemporaryDirectory } from './temporary.ts'

const longest = 1200

export async function renderMoment(path: string, time: number) {
  const file = await open(path, 'r')
  try {
    const opened = await openRecording(fileSource(file, (await file.stat()).size), { video: true })
    if (!('video' in opened)) throw new Refusal('unsupported_format', 'This is not a video.', 'unsupported')
    const codec = opened.issues.find((issue) => issue.code === 'unsupported_codec')
    if (codec) throw new Refusal(codec.code, codec.message, 'unsupported')
    const { ticks, actual, sampleId, gap } = selectTime(opened.timeline, time)
    return await withTemporaryDirectory('kumo-moment-', async (folder) => {
      const png = join(folder, 'frame.png')
      const target = ticks && { value: ticks.actual, scale: ticks.scale }
      const image = await decodeFrame(path, png, target, opened.format === 'MOV' ? 'mov' : 'mp4')
      const [w, h] = [image.width as number, image.height as number]
      const scale = Math.min(1, longest / Math.max(w, h))
      const { width, height, jpeg } = await drawMarks({
        width: Math.round(w * scale),
        height: Math.round(h * scale),
        background: '#ffffff',
        backdrop: { data: await readFile(png), type: 'image/png', turn: 0 },
        marks: [],
      })
      return {
        jpeg,
        result: {
          recordingId: opened.recordingId,
          sampleId,
          time: actual,
          gap,
          width,
          height,
          scale: 'unknown',
        },
      }
    })
  } finally {
    await file.close()
  }
}
