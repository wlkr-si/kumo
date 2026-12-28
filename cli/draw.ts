import { execFile, spawn } from 'node:child_process'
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

const pictureHelper = fileURLToPath(new URL('./kumo-picture', import.meta.url))

function convert(args: string[], bytes: Uint8Array, maxBuffer: number) {
  return new Promise<Buffer | null>((resolve) => {
    const child = execFile(pictureHelper, args, { encoding: 'buffer', maxBuffer }, (error, stdout) => {
      resolve(error ? null : stdout)
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(bytes)
  })
}

function photoRows(bytes: Buffer | null): PhotoRows {
  const [width, height, stride] =
    bytes && bytes.length >= 12 ? [0, 4, 8].map((at) => bytes.readUInt32LE(at)) : []
  if (!bytes || !width || !height || stride < 4 * width || stride * height !== bytes.length - 12)
    throw new Refusal('decode_failed', 'A photograph in this scan could not be decoded.', 'invalid')
  return { width, height, stride, rgba: bytes.subarray(12) }
}

function textureBytes(bytes: Buffer | null): Uint8Array {
  if (bytes?.[0] !== 255 || bytes[1] !== 216)
    throw new Refusal(
      'texture_failed',
      'Could not encode the texture. Rebuild the Mac picture helper with npm run build.',
      'invalid',
    )
  return bytes
}

export async function readPixels(jpeg: Uint8Array) {
  return photoRows(await convert(['--pixels'], jpeg, 1 << 28))
}

type Pixels = { width: number; height: number; rgba: Uint8Array }

export async function encodeTexture(
  { width, height, rgba }: Pixels,
  mode: 'texture' | 'preview' = 'texture',
) {
  return textureBytes(await convert([`--${mode}`, String(width), String(height)], rgba, 1 << 26))
}

export function textureStream() {
  const child = spawn(pictureHelper, ['--textures'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  child.stdin.on('error', () => {})
  child.on('error', () => {})
  const input = child.stdout[Symbol.asyncIterator]()
  let chunk: Buffer = Buffer.alloc(0)
  let raw: Buffer = Buffer.alloc(0)
  async function read(data: Buffer) {
    let offset = 0
    while (offset < data.length) {
      if (!chunk.length) {
        const part = await input.next()
        if (part.done) return null
        chunk = part.value
      }
      const used = chunk.copy(data, offset)
      offset += used
      chunk = chunk.subarray(used)
    }
    return data
  }
  async function send(bytes: Uint8Array, width = 0, height = 0) {
    const header = Buffer.alloc(12)
    header.writeUInt32LE(bytes.length, 0)
    header.writeUInt32LE(width, 4)
    header.writeUInt32LE(height, 8)
    try {
      child.stdin.write(header)
      child.stdin.write(bytes)
      const response = await read(Buffer.alloc(4))
      const length = response?.readUInt32LE(0)
      if (!length || length > (width ? 1 << 26 : 1 << 28)) return null
      if (width) return await read(Buffer.allocUnsafe(length))
      if (raw.length < length) raw = Buffer.allocUnsafe(length)
      return await read(raw.subarray(0, length))
    } catch {
      return null
    }
  }
  return {
    decode: async (jpeg: Uint8Array) => photoRows(await send(jpeg)),
    encode: async ({ width, height, rgba }: Pixels) => textureBytes(await send(rgba, width, height)),
    close() {
      child.stdin.end()
      child.stdout.resume()
      return closed
    },
  }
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

function runHelper(spec: object): Promise<PictureOutput> {
  return new Promise((resolve, reject) => {
    const child = execFile(pictureHelper, [], (error, stdout) => {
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
