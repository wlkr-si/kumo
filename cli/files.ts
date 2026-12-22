import { constants } from 'node:fs'
import { access, type FileHandle, open, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { requireValue, type Scan, type Source } from '../core/capture.ts'
import { openRecording, type OpenedScan, Refusal } from '../core/recording.ts'
import { resolveInput } from './rooms.ts'

export const save = (file: string, data: string | Uint8Array) =>
  writeFile(file, data, { flag: 'wx', mode: 0o600 })
export function fileRefusal(e: unknown, side: 'input' | 'output') {
  const code = (e as NodeJS.ErrnoException)?.code
  if (side === 'input') {
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return new Refusal('input_not_found', 'The input file does not exist. Check the path.', 'request')
    return new Refusal(
      'input_unreadable',
      `The input file cannot be read${code ? ` (${code})` : ''}. Choose a readable regular file.`,
      'request',
    )
  }
  if (code === 'EEXIST')
    return new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  if (code === 'ENOENT' || code === 'ENOTDIR')
    return new Refusal(
      'output_unwritable',
      'The output folder does not exist. Create it or choose another path.',
      'request',
    )
  return new Refusal(
    'output_unwritable',
    `The output cannot be written${code ? ` (${code})` : ''}. Choose a folder you can write to.`,
    'request',
  )
}
export async function requireInput(path: string) {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch (e) {
    throw fileRefusal(e, 'input')
  }
  if (info.isDirectory()) return true
  if (!info.isFile())
    throw new Refusal(
      'input_unreadable',
      'The input is not a regular file. Choose a recording or clip.',
      'request',
    )
  return false
}
export function fileSource(file: FileHandle, size: number): Source {
  return {
    size,
    bytes: async (offset, n) => {
      const buf = Buffer.alloc(n)
      let pos = 0
      while (pos < n) {
        const { bytesRead } = await file.read(buf, pos, n - pos, offset + pos)
        requireValue(bytesRead, 'Recording changed during read.')
        pos += bytesRead
      }
      return buf
    },
  }
}
export async function requireOutputFolder(path: string) {
  try {
    const info = await stat(dirname(resolve(path)))
    if (!info.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
    await access(dirname(resolve(path)), constants.W_OK)
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
}
export async function exists(path: string) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function readReference(arg: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(/^(?:\{|\[)/.test(arg.trimStart()) ? arg : await readFile(arg, 'utf8'))
  } catch {
    throw new Refusal('invalid_reference', `Give JSON or a readable file containing ${what}.`, 'request')
  }
}

export type ScanFile = { path: string; opened: OpenedScan; scan: Scan }

export async function withScan<T>(input: string, use: (file: ScanFile) => Promise<T>): Promise<T> {
  const path = await resolveInput(input)
  if (await requireInput(path))
    throw new Refusal('unsupported_format', 'This command reads KUMO/1 scans, not folders.', 'unsupported')
  let file: FileHandle
  try {
    file = await open(path, constants.O_RDONLY)
  } catch (e) {
    throw fileRefusal(e, 'input')
  }
  try {
    const source = fileSource(file, (await file.stat()).size)
    const opened = await openRecording(source, { video: true, continuous: true })
    if ('continuous' in opened || opened.format !== 'KUMO')
      throw new Refusal(
        'unsupported_format',
        'This command needs a KUMO/1 scan with depth. Use ./kumo frame for a video image.',
        'unsupported',
      )
    return await use({ path: resolve(path), opened, scan: { ...opened.index, source } })
  } finally {
    await file.close()
  }
}
