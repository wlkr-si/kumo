import { execFile } from 'node:child_process'
import { access, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Refusal } from '../core/recording.ts'

const decoder = () => fileURLToPath(new URL('kumo-frame', import.meta.url))

function runDecoder(args: string[]) {
  return new Promise<{ code: number | null; stdout: string; missing: boolean }>((done) => {
    execFile(decoder(), args, { maxBuffer: 1 << 20, timeout: 120000 }, (error, stdout) => {
      const missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0
      done({ code, stdout: String(stdout), missing })
    })
  })
}

export async function decodeFrame(
  file: string,
  out: string,
  target: { value: number; scale: number } | null,
  type: 'mp4' | 'mov',
) {
  if (!target) throw new Refusal('decode_failed', 'This sample has no tick time.', 'invalid')
  return decodeImage(out, target, [
    '--input',
    resolve(file),
    '--time-value',
    String(target.value),
    '--time-scale',
    String(target.scale),
    '--type',
    type,
  ])
}

export async function decodeImage(
  out: string,
  target: { value: number; scale: number } | { frame: number },
  args: string[],
) {
  try {
    await access(decoder())
  } catch {
    throw new Refusal(
      'missing_decoder',
      'The Mac frame decoder dist/kumo-frame is missing. Run npm run build on macOS with the Swift compiler.',
      'missing',
    )
  }
  const result = await runDecoder([...args, '--out', resolve(out)])
  if (result.missing)
    throw new Refusal('missing_decoder', 'The Mac frame decoder dist/kumo-frame could not start.', 'missing')
  let reply: {
    width?: number
    height?: number
    rotation?: number
    transformApplied?: boolean
    frames?: number
    actual?: { value: number; scale: number } | { frame: number }
    error?: { code: string; message: string }
  }
  try {
    reply = JSON.parse(result.stdout)
  } catch {
    throw new Refusal('decode_failed', `The frame decoder gave no result (exit ${result.code}).`, 'invalid')
  }
  if (result.code !== 0 || reply.error) {
    const code =
      reply.error?.code === 'output_exists'
        ? 'output_exists'
        : reply.error?.code === 'exact_frame_unavailable' || reply.error?.code === 'missing_reference'
          ? reply.error.code
          : 'decode_failed'
    throw new Refusal(
      code,
      reply.error?.message ?? 'The frame decoder failed.',
      code === 'output_exists' ? 'request' : 'invalid',
      {
        decoder: reply.error ?? { exit: result.code },
      },
    )
  }
  if ('frame' in target && reply.frames !== target.frame + 1)
    throw new Refusal('missing_reference', 'The decoded pictures do not match the image sequence.', 'invalid')
  const actual = reply.actual
  if (
    !actual ||
    ('frame' in target
      ? !('frame' in actual) || actual.frame !== target.frame
      : !('value' in actual) ||
        BigInt(actual.value) * BigInt(target.scale) !== BigInt(target.value) * BigInt(actual.scale))
  ) {
    await unlink(out).catch(() => undefined)
    throw new Refusal(
      'exact_frame_unavailable',
      'The decoder returned a different frame than the selected sample.',
      'invalid',
      { decoder: reply },
    )
  }
  return {
    format: 'png',
    width: reply.width,
    height: reply.height,
    rotation: reply.rotation,
    transformApplied: reply.transformApplied,
    decoderTime: actual,
  }
}
