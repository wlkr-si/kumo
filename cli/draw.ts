import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { type Drawing, drawingSpec } from '../core/drawing.ts'
import type { PictureSpec } from '../core/picture.ts'
import { Refusal } from '../core/select.ts'
import type { Photograph } from '../core/strand.ts'
import type { PhotoRows } from '../core/texels.ts'

type PanelRect = { x: number; y: number; width: number; height: number }
type PictureOutput = { width: number; height: number; panels: PanelRect[]; jpeg?: string }

export const drawPicture = (spec: PictureSpec) => runHelper(spec)

export const drawMarks = (drawing: Drawing, out?: string, most?: number) =>
  runHelper({ drawing: drawingSpec(drawing), out, most })

export function readPixels(jpeg: Uint8Array): Promise<PhotoRows> {
  const helper = fileURLToPath(new URL('./kumo-picture', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = execFile(
      helper,
      ['--pixels'],
      { encoding: 'buffer', maxBuffer: 1 << 28 },
      (error, stdout) => {
        const [width, height, stride] =
          stdout.length < 12 ? [] : [0, 4, 8].map((at) => stdout.readUInt32LE(at))
        if (error || !width || !height || stride < 4 * width || stride * height !== stdout.length - 12) {
          reject(new Refusal('decode_failed', 'A photograph in this scan could not be decoded.', 'invalid'))
          return
        }
        resolve({ width, height, stride, rgba: stdout.subarray(12) })
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(jpeg)
  })
}

export async function readPhotograph(jpeg: Uint8Array): Promise<Photograph> {
  const { width, height, stride, rgba } = await readPixels(jpeg)
  const rgb = new Uint8Array(3 * width * height)
  for (let y = 0, to = 0; y < height; y++)
    for (let x = 0, from = y * stride; x < width; x++, from += 4) {
      rgb[to++] = rgba[from]
      rgb[to++] = rgba[from + 1]
      rgb[to++] = rgba[from + 2]
    }
  return { width, height, rgb }
}

export function encodeTexture(
  {
    width,
    height,
    rgba,
  }: {
    width: number
    height: number
    rgba: Uint8Array
  },
  mode: 'texture' | 'preview' = 'texture',
): Promise<Uint8Array> {
  const helper = fileURLToPath(new URL('./kumo-picture', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = execFile(
      helper,
      [`--${mode}`, String(width), String(height)],
      { encoding: 'buffer', maxBuffer: 1 << 26 },
      (error, stdout) => {
        if (error || stdout[0] !== 255 || stdout[1] !== 216) {
          reject(
            new Refusal(
              'texture_failed',
              'Could not encode the texture. Rebuild the Mac picture helper with npm run build.',
              'invalid',
            ),
          )
          return
        }
        resolve(stdout)
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(rgba)
  })
}

function runHelper(spec: object): Promise<PictureOutput> {
  const helper = fileURLToPath(new URL('./kumo-picture', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = execFile(helper, [], (error, stdout) => {
      if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'ENOEXEC') {
        reject(
          new Refusal(
            'missing_decoder',
            'The Mac picture helper could not start. Run npm run build on macOS.',
            'missing',
          ),
        )
        return
      }
      let reply: PictureOutput & { error?: { code: string; message: string } }
      try {
        reply = JSON.parse(stdout)
      } catch {
        reject(new Refusal('decode_failed', 'The Mac picture helper gave no result.', 'invalid'))
        return
      }
      if (error || reply.error) {
        const code = reply.error?.code
        const request = code === 'output_exists' || code === 'output_unwritable'
        reject(
          new Refusal(
            request ? code : 'decode_failed',
            reply.error?.message ?? 'The Mac picture helper could not save the image.',
            request ? 'request' : 'invalid',
          ),
        )
        return
      }
      resolve(reply)
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify(spec))
  })
}
