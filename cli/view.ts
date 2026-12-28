import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import type { XYZ } from '../core/capture.ts'
import { Refusal } from '../core/recording.ts'
import {
  type Look,
  looks,
  openView,
  type Preset,
  presets,
  type Render,
  type SavedView,
  type ViewRequest,
} from '../core/render.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, save, withScan } from './files.ts'
import { cachedPoints } from './homecache.ts'
import { requireCurrent } from './kept.ts'

const help =
  'Use ./kumo view ROOM NEW.png [--preset overview|top|inside | --eye x,y,z --target x,y,z] [--fov DEGREES] [--look colour|surface] [--cut METRES|none] [--size WxH] [--point x,y,z]..., or --ref JSON_OR_FILE in place of the camera.'

function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(eye|target|point|fov|cut)$/.test(argv[i]) && next !== undefined && /^-[\d.IN]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  const text = { type: 'string' } as const
  try {
    return parseArgs({
      args: joined,
      allowPositionals: true,
      options: {
        preset: text,
        eye: text,
        target: text,
        fov: text,
        look: text,
        cut: text,
        size: text,
        ref: text,
        point: { type: 'string', multiple: true },
      },
    })
  } catch (e) {
    return refuse(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

const number = (text: string) => (text.trim() ? Number(text) : Number.NaN)
const place = (text: string | undefined) => text?.split(',').map(number) as XYZ | undefined

function row(out: Buffer, line: Uint8Array, above: Uint8Array, at: number) {
  let least = Infinity
  const trial = new Uint8Array(line.length)
  for (const type of [0, 1, 2, 4]) {
    let sum = 0
    for (let i = 0; i < line.length; i++) {
      const left = i < 3 ? 0 : line[i - 3],
        up = above[i],
        corner = i < 3 ? 0 : above[i - 3]
      let guess = type === 1 ? left : type === 2 ? up : 0
      if (type === 4) {
        const a = Math.abs(up - corner),
          b = Math.abs(left - corner),
          c = Math.abs(left + up - 2 * corner)
        guess = a <= b && a <= c ? left : b <= c ? up : corner
      }
      trial[i] = line[i] - guess
      sum += trial[i] < 128 ? trial[i] : 256 - trial[i]
    }
    if (sum >= least) continue
    least = sum
    out[at] = type
    out.set(trial, at + 1)
  }
}

export function png(
  { width, height, rgba }: Pick<Render, 'width' | 'height' | 'rgba'>,
  use: 'file' | 'backdrop' = 'file',
) {
  const wide = width * 3
  const raw = Buffer.alloc((wide + 1) * height)
  let above = new Uint8Array(wide)
  for (let y = 0; y < height; y++) {
    const line = new Uint8Array(wide)
    for (let x = 0; x < width; x++)
      for (let k = 0; k < 3; k++) line[3 * x + k] = rgba[4 * (y * width + x) + k]
    if (use === 'backdrop') raw.set(line, y * (wide + 1) + 1)
    else row(raw, line, above, y * (wide + 1))
    above = line
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    out.set(body, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('sRGB', Buffer.from([0])),
    chunk('IDAT', deflateSync(raw, { level: use === 'backdrop' ? 0 : 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

export function renderView(input: string, request: ViewRequest | SavedView, most = Infinity) {
  return withScan(input, async (file) => {
    const { opened, scan } = file
    const view = await openView(opened, scan, request, undefined, () => cachedPoints(file))
    let { picture, result } = view.draw()
    let image = png(picture)
    const asked = { width: result.width, height: result.height }
    while (image.length > most) {
      const scale = Math.min(0.95, Math.sqrt(most / image.length) * 0.97)
      const width = Math.floor(result.width * scale)
      ;({ picture, result } = view.draw(width, Math.round((width * asked.height) / asked.width)))
      image = png(picture)
    }
    if (result.width !== asked.width)
      result.notes.push(
        `Made smaller than ${asked.width}x${asked.height} to keep the picture under ${most} bytes. The camera and points match the returned size.`,
      )
    await requireCurrent(file)
    return { image, result: { ...result, bytes: image.length } }
  })
}

export async function view(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [input, output] = positionals
  if (positionals.length !== 2) refuse(help)
  if (extname(output).toLowerCase() !== '.png') refuse('Choose a new .png path for the picture.')
  const { ref, look, preset, size, cut, fov } = values
  if (look !== undefined && !looks.includes(look as Look)) refuse(`Choose --look ${looks.join(' or ')}.`)
  if (preset !== undefined && !presets.includes(preset as Preset))
    refuse(`Choose --preset ${presets.join(', ')}.`)
  const sides = size === undefined ? undefined : /^(\d+)x(\d+)$/i.exec(size)
  if (sides === null) refuse('Give --size as WIDTHxHEIGHT in pixels, such as 960x720.')
  const shared = { look: look as Look | undefined, points: values.point?.map((v) => place(v) as XYZ) }
  if (ref !== undefined && [preset, values.eye, values.target, fov, cut, size].some((v) => v !== undefined))
    refuse('Use --ref without another camera, cut or size. --look and --point can go with it.')
  const out = resolve(output)
  if (await exists(out))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  const { image, result } = await renderView(
    input,
    ref !== undefined
      ? { ...shared, saved: await readReference(ref, 'a view reference') }
      : {
          ...shared,
          preset: preset as Preset | undefined,
          eye: place(values.eye),
          target: place(values.target),
          fov: fov === undefined ? undefined : number(fov),
          cut: cut === undefined ? undefined : cut === 'none' ? null : number(cut),
          ...(sides ? { width: Number(sides[1]), height: Number(sides[2]) } : {}),
        },
  )
  try {
    await save(out, image)
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
  return { path: out, ...result }
}
