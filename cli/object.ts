import { extname, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import type { Scan } from '../core/capture.ts'
import {
  briefList,
  briefObject,
  describeObject,
  exportObject,
  listObjects,
  movedEquipment,
  type ObjectPick,
  pickObject,
  readLayout,
  readObjects,
} from '../core/object.ts'
import { type OpenedScan, Refusal } from '../core/recording.ts'
import {
  exists,
  fileRefusal,
  readReference,
  requireInput,
  requireOutputFolder,
  save,
  withScan,
} from './files.ts'
import { createProposal } from './proposal.ts'

const help =
  'Use ./kumo object list|show|export|layout ROOM. Pick with an ID, --box x0,y0,z0,x1,y1,z1, --pixel frame,x,y or --ref JSON_OR_FILE. See docs/objects.md.'

function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

const sets = new WeakMap<Scan, ReturnType<typeof readObjects>>()

async function objectsOf(opened: OpenedScan, scan: Scan) {
  let reading = sets.get(scan)
  if (!reading) {
    reading = readObjects(opened, scan)
    sets.set(scan, reading)
    reading.catch(() => sets.delete(scan))
  }
  const set = await reading
  return { ...set, observed: set.observed.slice() }
}

export function showObjects(input: string, pick?: ObjectPick) {
  return withScan(input, async ({ opened, scan }) => {
    const set = await objectsOf(opened, scan)
    if (!pick) return listObjects(set)
    return describeObject(set, await pickObject(set, scan, pick))
  })
}

export function briefObjects(input: string, pick?: ObjectPick) {
  return withScan(input, async ({ opened, scan }) => {
    const set = await objectsOf(opened, scan)
    if (!pick) return briefList(set)
    return briefObject(set, await pickObject(set, scan, pick))
  })
}

export async function exportTo(
  input: string,
  out: string,
  pick: ObjectPick,
  { at, close, wholeRoom }: { at: 'room' | 'base'; close: boolean; wholeRoom: boolean },
) {
  const format = extname(out).toLowerCase().slice(1)
  if (format !== 'glb' && format !== 'obj') refuse('Choose a new .glb or .obj path for the export.')
  const path = resolve(out)
  if (await exists(path))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(path)
  return withScan(input, async ({ opened, scan }) => {
    const set = await objectsOf(opened, scan)
    const object = await pickObject(set, scan, pick)
    const { bytes, manifest } = await exportObject(set, scan, object, { format, at, close, wholeRoom })
    try {
      await save(path, bytes)
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
    return { path, bytes: bytes.length, ...manifest }
  })
}

export async function takeLayout(
  input: string,
  pick: ObjectPick,
  layout: string,
  proposal: string,
  alternative: string,
  dryRun = false,
) {
  const path = resolve(layout)
  if (await requireInput(path)) refuse('Give the layout as a .glb file, not a folder.')
  const bytes = await readFile(path).catch((e) => {
    throw fileRefusal(e, 'input')
  })
  const read = await withScan(input, async ({ opened, scan }) => {
    const set = await objectsOf(opened, scan)
    const object = await pickObject(set, scan, pick)
    const moved = readLayout(set, object, bytes)
    return { moved, equipment: movedEquipment(object, moved) }
  })
  const made = await createProposal(
    input,
    proposal,
    [{ name: alternative, equipment: [read.equipment] }],
    dryRun,
  )
  return { layout: read.moved, ...made }
}

const text = { type: 'string' as const }
const flag = { type: 'boolean' as const }
const options = {
  box: text,
  pixel: text,
  ref: text,
  at: text,
  close: flag,
  'whole-room': flag,
  'dry-run': flag,
}
const picks = ['box', 'pixel', 'ref']
const actions: Record<string, { names: [number, number]; flags: string[] }> = {
  list: { names: [1, 1], flags: [] },
  show: { names: [1, 2], flags: picks },
  export: { names: [2, 3], flags: [...picks, 'at', 'close', 'whole-room'] },
  layout: { names: [5, 5], flags: ['dry-run'] },
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(box|pixel)$/.test(argv[i]) && next !== undefined && /^-[\d.IN]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({ args: joined, options, allowPositionals: true })
  } catch (e) {
    return refuse(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function numbers(input: string, count: number, how: string) {
  const parts = input.split(',')
  if (parts.length !== count) refuse(how)
  return parts.map((part) => (part.trim() ? Number(part) : Number.NaN))
}

async function picked(id: string | undefined, values: ReturnType<typeof parse>['values']) {
  const given = [id, values.box, values.pixel, values.ref].filter((v) => v !== undefined)
  if (given.length !== 1)
    refuse('Pick one object: give an ID such as table-1, or --box, --pixel or --ref. Run ./kumo object list.')
  if (values.box !== undefined)
    return { box: numbers(values.box, 6, 'Give --box as x0,y0,z0,x1,y1,z1 in metres.') }
  if (values.pixel !== undefined) {
    const [frame, x, y] = numbers(values.pixel, 3, 'Give --pixel as frame,x,y in upright picture pixels.')
    return { pixel: { frame, x, y } }
  }
  if (values.ref !== undefined) return { reference: await readReference(values.ref, 'an object reference') }
  return { id: id as string }
}

export async function object(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [action = '', ...given] = positionals
  const rule = Object.hasOwn(actions, action) ? actions[action] : null
  if (!rule || given.length < rule.names[0] || given.length > rule.names[1]) refuse(help)
  for (const key of Object.keys(values))
    if (!rule.flags.includes(key)) refuse(`Unsupported option for object ${action} --${key}`)
  const [room, first, second] = given
  if (action === 'list') return showObjects(room)
  if (action === 'show') return showObjects(room, await picked(first, values))
  if (action === 'export') {
    const at = values.at ?? 'room'
    if (at !== 'room' && at !== 'base') refuse('Choose --at room or --at base.')
    return exportTo(room, first, await picked(second, values), {
      at,
      close: !!values.close,
      wholeRoom: !!values['whole-room'],
    })
  }
  const [, , layout, proposal, alternative] = given
  return takeLayout(room, { id: first }, layout, proposal, alternative, !!values['dry-run'])
}
