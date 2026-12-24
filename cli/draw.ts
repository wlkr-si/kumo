import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { type Drawing, drawingSpec } from '../core/drawing.ts'
import type { PictureSpec } from '../core/picture.ts'
import { Refusal } from '../core/select.ts'

type PanelRect = { x: number; y: number; width: number; height: number }
type PictureOutput = { width: number; height: number; panels: PanelRect[]; jpeg?: string }

export const drawPicture = (spec: PictureSpec) => runHelper(spec)

export const drawMarks = (drawing: Drawing, out?: string, most?: number) =>
  runHelper({ drawing: drawingSpec(drawing), out, most })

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
