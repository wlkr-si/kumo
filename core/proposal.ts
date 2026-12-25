import { readSizeReference, requireRecording, type SizeReference } from './answer.ts'
import { classes, type Scan, transform, type XYZ } from './capture.ts'
import { damagedNote, damagedSections, roomSurface, type Surface } from './geometry.ts'
import { nearestOnTriangle, readObjects } from './object.ts'
import { partsOf, type Product, readWhere, storedProduct, type Where } from './product.ts'
import { type OpenedScan, Refusal, sampleReference } from './recording.ts'
import { fold } from './rooms.ts'
import { pickEnd } from './size.ts'

export const dimensionSources = ['measured', 'product', 'stated', 'assumed'] as const
export const proposalLimits = {
  observedToleranceMetres: 0.03,
  turnToleranceDegrees: 0.01,
  movedTurnToleranceDegrees: 1,
  flatTriangleMetres: 1e-5,
  reachMetres: 1000,
  sideMetres: 100,
  items: 500,
  vertices: 1000,
  name: 80,
} as const

export type Status = 'observed' | 'assumed'
export type Source =
  | { kind: 'pixel'; frame: number; x: number; y: number }
  | { kind: 'size'; reference: SizeReference; pair: number; end: 'a' | 'b' }
  | { kind: 'mesh' }
export type Checked = {
  point: XYZ
  offMetres: number
  sampleId?: string
  time?: number
  confidence?: number
  edge?: boolean
  surface?: string
}
export type Anchor = { at: XYZ; status: Status; source?: Source; checked?: Checked }
export type Quaternion = [number, number, number, number]
export type Equipment = {
  id: string
  name: string
  kind: string
  width: number
  height: number
  depth: number
  dimensionsFrom: (typeof dimensionSources)[number]
  anchor: string
  position: Anchor
  yawDegrees?: number
  rotation?: Quaternion
  moves?: Moves
  product?: Product
  where?: Where
  rests?: Rests
}
export const restSides = ['back', 'front', 'left', 'right', 'bottom', 'top'] as const
export type Rests = Partial<Record<(typeof restSides)[number], string>>
export type Freed = { at: XYZ; yawDegrees: number; width: number; height: number; depth: number }
export type Moves = { object: string; at: XYZ; yawDegrees?: number; checked?: Freed }
export type TakenOut = Omit<Moves, 'yawDegrees'>
export type Point = { id: string; label: string } & Anchor
export type Vertex = Anchor | { point: string } | { equipment: string; anchor: string }
export type Path = { id: string; name: string; kind: string; vertices: Vertex[] }
export type Document = { equipment: Equipment[]; points: Point[]; paths: Path[]; takeOut?: TakenOut[] }
export type Revision = Document & { revision: number; createdAt: string }
export type Recording = { recordingId: string; sha256: string; bytes: number }
export type Header = {
  version: 1
  id: string
  name: string
  recording: Recording
  createdAt: string
  deletedAt: string | null
}
export type Alternative = {
  version: 1
  id: string
  name: string
  createdAt: string
  hidden: boolean
  deletedAt: string | null
  revisions: Revision[]
}
export type Proposal = Header & { alternatives: Alternative[] }
export type Damaged = { id: string; name?: string; recordingId?: string; reason: string }
export type Weakness = 'edge' | 'low_confidence'

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)

const invalid = (message: string) => refuse('invalid_document', message)
const tidy = (v: number) => Math.round(v * 1e6) / 1e6 + 0
const metres = (v: number) => Math.round(v * 1e4) / 1e4 + 0
const radians = Math.PI / 180

function record(value: unknown, where: string, keys: string[]) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalid(`${where} must be an object with ${keys.join(', ')}.`)
  const extra = Object.keys(value).find((key) => !keys.includes(key))
  if (extra !== undefined) throw invalid(`${where} has an unknown field "${extra}". Use ${keys.join(', ')}.`)
  return value as Record<string, unknown>
}

function list(value: unknown, where: string, most: number): unknown[] {
  if (!Array.isArray(value) || value.length > most)
    throw invalid(`${where} must be a list of at most ${most} entries.`)
  return value
}

function words(value: unknown, where: string) {
  const text = typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : ''
  if (!text || [...text].length > proposalLimits.name || /\p{C}/u.test(text))
    throw invalid(`Give ${where} as text of 1 to ${proposalLimits.name} characters.`)
  return text
}

function identifier(value: unknown, where: string) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value))
    throw invalid(`Give ${where} an id of letters, numbers, dots, dashes or underscores, up to 64.`)
  return value
}

export function coordinates(value: unknown, where: string): XYZ {
  const most = proposalLimits.reachMetres
  if (value && typeof value === 'object' && ('source' in value || 'status' in value))
    throw refuse(
      'invalid_coordinates',
      `${where} has its status and source inside at. Put them beside at instead: {"status": "observed", "source": {...}}. Leave at out for a pixel source.`,
    )
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= most)
  )
    throw refuse(
      'invalid_coordinates',
      `${where} needs [x, y, z] as three finite numbers within ${most} metres of the recording's origin, Y up.`,
    )
  return value.map(tidy) as XYZ
}

function side(value: unknown, where: string) {
  if (typeof value !== 'number' || !(value > 0 && value <= proposalLimits.sideMetres))
    throw refuse(
      'invalid_dimensions',
      `${where} must be a number of metres above 0 and at most ${proposalLimits.sideMetres}.`,
    )
  return tidy(value)
}

const faces: Record<string, [number, number]> = {
  left: [0, -0.5],
  right: [0, 0.5],
  bottom: [1, -0.5],
  top: [1, 0.5],
  back: [2, -0.5],
  front: [2, 0.5],
}

function anchorName(value: unknown, where: string) {
  const parts = typeof value === 'string' ? value.split('-') : []
  const axes = new Set(parts.map((part) => (Object.hasOwn(faces, part) ? faces[part][0] : -1)))
  if (value !== 'centre' && (!parts.length || axes.has(-1) || axes.size !== parts.length))
    throw invalid(
      `${where} needs an anchor: centre, or bottom or top, back or front and left or right joined by dashes, such as bottom or bottom-back.`,
    )
  return value as string
}

function offsetOf(anchor: string, size: XYZ): XYZ {
  const offset: XYZ = [0, 0, 0]
  for (const part of anchor.split('-'))
    if (Object.hasOwn(faces, part)) offset[faces[part][0]] = faces[part][1] * size[faces[part][0]]
  return offset
}

function readSource(value: unknown, where: string): Source {
  const kind = (value as { kind?: unknown } | null)?.kind
  if (kind === 'mesh') {
    record(value, `${where} source`, ['kind'])
    return { kind }
  }
  if (kind === 'pixel') {
    const s = record(value, `${where} source`, ['kind', 'frame', 'x', 'y'])
    if (![s.frame, s.x, s.y].every(Number.isSafeInteger))
      throw invalid(`${where} needs whole frame, x and y numbers in its source.`)
    return { kind, frame: s.frame as number, x: s.x as number, y: s.y as number }
  }
  if (kind === 'size') {
    const s = record(value, `${where} source`, ['kind', 'reference', 'pair', 'end'])
    const reference = readSizeReference(s.reference)
    const pair = s.pair ?? 1
    if (!Number.isSafeInteger(pair) || (pair as number) < 1 || (pair as number) > reference.a.length)
      throw invalid(`${where}: give pair from 1 to ${reference.a.length}.`)
    if (s.end !== 'a' && s.end !== 'b') throw invalid(`${where}: give end as a or b.`)
    return { kind, reference, pair: pair as number, end: s.end }
  }
  throw invalid(`${where} needs a source of kind pixel, size or mesh.`)
}

function readAnchor(value: unknown, where: string): Anchor {
  if (Array.isArray(value)) return { at: coordinates(value, where), status: 'assumed' }
  const a = record(value, where, ['at', 'status', 'source', 'checked'])
  const status = a.status ?? 'assumed'
  if (status !== 'observed' && status !== 'assumed')
    throw invalid(`${where} needs status observed or assumed.`)
  const source = a.source === undefined ? undefined : readSource(a.source, where)
  if (status === 'assumed' && source)
    throw invalid(`${where} is assumed but names a source. Set status to observed, or leave the source out.`)
  if (status === 'observed' && !source)
    throw refuse(
      'missing_source',
      `${where} claims to be observed without a source. Give a pixel, size or mesh source, or mark it assumed.`,
    )
  const needsAt = !source || source.kind === 'mesh'
  const at = a.at === undefined && !needsAt ? undefined : coordinates(a.at, where)
  return { at: at as XYZ, status, ...(source ? { source } : {}) }
}

function readRotation(e: Record<string, unknown>, where: string) {
  if (e.yawDegrees !== undefined && e.rotation !== undefined)
    throw invalid(`${where}: give yawDegrees or rotation, not both.`)
  if (e.rotation !== undefined) {
    const q = e.rotation
    if (
      !Array.isArray(q) ||
      q.length !== 4 ||
      !q.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
      Math.abs(Math.hypot(...(q as number[])) - 1) > 1e-3
    )
      throw invalid(`${where}: give rotation as a unit quaternion [x, y, z, w].`)
    const length = Math.hypot(...(q as number[]))
    const scale = Math.abs(length - 1) > 2e-6 ? length : 1
    return { rotation: (q as number[]).map((v) => tidy(v / scale)) as Quaternion }
  }
  const yaw = e.yawDegrees ?? 0
  if (typeof yaw !== 'number' || !Number.isFinite(yaw))
    throw invalid(`${where}: give yawDegrees as a finite number.`)
  return { yawDegrees: tidy(((((yaw + 180) % 360) + 360) % 360) - 180) }
}

function readEquipment(value: unknown, at: number): Equipment {
  const e = record(value, `equipment ${at}`, [
    'id',
    'name',
    'kind',
    'width',
    'height',
    'depth',
    'dimensionsFrom',
    'anchor',
    'position',
    'yawDegrees',
    'rotation',
    'moves',
    'product',
    'where',
    'rests',
  ])
  const id = identifier(e.id, `equipment ${at}`)
  const where = `equipment "${id}"`
  if (!dimensionSources.includes(e.dimensionsFrom as Equipment['dimensionsFrom']))
    throw invalid(`${where} needs dimensionsFrom as ${dimensionSources.join(', ')}.`)
  const product = e.product === undefined ? undefined : storedProduct(e.product, where)
  if (
    product &&
    (['width', 'height', 'depth'] as const).some(
      (key) => Math.abs(product.size[key].metres - (e[key] as number)) > 1e-6,
    )
  )
    throw refuse(
      'invalid_dimensions',
      `${where} is not the size of its product. Change a product with ./kumo fit change or place_products, so the new number keeps where it came from.`,
    )
  return {
    id,
    name: words(e.name, `the name of ${where}`),
    kind: words(e.kind, `the kind of ${where}`),
    width: side(e.width, `The width of ${where}`),
    height: side(e.height, `The height of ${where}`),
    depth: side(e.depth, `The depth of ${where}`),
    dimensionsFrom: e.dimensionsFrom as Equipment['dimensionsFrom'],
    anchor: anchorName(e.anchor, where),
    position: readAnchor(e.position, `The position of ${where}`),
    ...(e.moves === undefined ? {} : { moves: readMoves(e.moves, where) }),
    ...(product ? { product } : {}),
    ...(e.where === undefined ? {} : { where: readWhere(e.where, `${where} where`) }),
    ...(e.rests === undefined ? {} : { rests: readRests(e.rests, where) }),
    ...readRotation(e, where),
  }
}

function readMoves(value: unknown, where: string): Moves {
  const m = record(value, `${where} moves`, ['object', 'at', 'yawDegrees', 'checked'])
  const yaw = m.yawDegrees
  if (yaw !== undefined && (typeof yaw !== 'number' || !Number.isFinite(yaw)))
    throw invalid(`${where}: give moves.yawDegrees as a finite number.`)
  return {
    object: identifier(m.object, `${where} moves`),
    at: coordinates(m.at, `${where} moves`),
    ...(yaw === undefined ? {} : { yawDegrees: tidy(yaw) }),
  }
}

function readRests(value: unknown, where: string): Rests {
  const r = record(value, `${where} rests`, [...restSides])
  return Object.fromEntries(Object.entries(r).map(([side, on]) => [side, identifier(on, `${where} rests`)]))
}

function readTaken(value: unknown, at: number): TakenOut {
  const t = record(value, `takeOut ${at}`, ['object', 'at', 'checked'])
  return { object: identifier(t.object, `takeOut ${at}`), at: coordinates(t.at, `takeOut ${at}`) }
}

function readPoint(value: unknown, at: number): Point {
  const p = record(value, `point ${at}`, ['id', 'label', 'at', 'status', 'source', 'checked'])
  const { id: given, label, ...anchor } = p
  const id = identifier(given, `point ${at}`)
  return { id, label: words(label, `the label of point "${id}"`), ...readAnchor(anchor, `point "${id}"`) }
}

function readVertex(value: unknown, where: string): Vertex {
  const v = value as { point?: unknown; equipment?: unknown }
  if (v && !Array.isArray(v) && v.point !== undefined)
    return { point: identifier(record(v, where, ['point']).point, where) }
  if (v && !Array.isArray(v) && v.equipment !== undefined) {
    const e = record(v, where, ['equipment', 'anchor'])
    return { equipment: identifier(e.equipment, where), anchor: anchorName(e.anchor, where) }
  }
  return readAnchor(value, where)
}

function readPath(value: unknown, at: number): Path {
  const p = record(value, `path ${at}`, ['id', 'name', 'kind', 'vertices'])
  const id = identifier(p.id, `path ${at}`)
  const where = `path "${id}"`
  const vertices = list(p.vertices, `The vertices of ${where}`, proposalLimits.vertices)
  if (vertices.length < 2)
    throw refuse('short_path', `${where} needs at least two vertices, in order from one end to the other.`)
  return {
    id,
    name: words(p.name, `the name of ${where}`),
    kind: p.kind === undefined || p.kind === '' ? '' : words(p.kind, `the kind of ${where}`),
    vertices: vertices.map((v, i) => readVertex(v, `Vertex ${i} of ${where}`)),
  }
}

export const empty: Document = { equipment: [], points: [], paths: [] }

export function readDocument(value: Record<string, unknown>, base: Document = empty): Document {
  const given = <K extends 'equipment' | 'points' | 'paths'>(
    key: K,
    read: (v: unknown, at: number) => Document[K][number],
  ) =>
    value[key] === undefined ? base[key] : list(value[key], key, proposalLimits.items).map(read)
  const takeOut =
    value.takeOut === undefined
      ? (base.takeOut ?? [])
      : list(value.takeOut, 'takeOut', proposalLimits.items).map(readTaken)
  const document: Document = {
    equipment: given('equipment', readEquipment) as Equipment[],
    points: given('points', readPoint) as Point[],
    paths: given('paths', readPath) as Path[],
    ...(takeOut.length ? { takeOut } : {}),
  }
  const moved = new Set<string>()
  for (const { object } of takeOut) {
    if (moved.has(object)) throw invalid(`Observed object "${object}" is taken out twice.`)
    moved.add(object)
  }
  for (const { moves } of document.equipment) {
    if (!moves) continue
    if (moved.has(moves.object))
      throw invalid(
        `Observed object "${moves.object}" is moved twice, or moved and taken out. One alternative puts it in one place.`,
      )
    moved.add(moves.object)
  }
  const seen = new Set<string>()
  for (const { id } of [...document.equipment, ...document.points, ...document.paths]) {
    if (seen.has(id))
      throw refuse('duplicate_id', `"${id}" is used twice. Give every item its own id.`, { id })
    seen.add(id)
  }
  for (const path of document.paths)
    for (const [i, vertex] of path.vertices.entries()) {
      const wanted = 'point' in vertex ? 'points' : 'equipment' in vertex ? 'equipment' : null
      if (!wanted) continue
      const id = 'point' in vertex ? vertex.point : (vertex as { equipment: string }).equipment
      if (!document[wanted].some((item) => item.id === id))
        throw refuse(
          'unknown_reference',
          `Vertex ${i} of path "${path.id}" refers to "${id}", which is not in ${wanted}. Add it or change the vertex.`,
          { id },
        )
    }
  return document
}

export const content = ({ equipment, points, paths, takeOut }: Document) =>
  JSON.stringify({ equipment, points, paths, takeOut }, (key, value) => (key === 'checked' ? undefined : value))

function quaternion(e: Pick<Equipment, 'rotation' | 'yawDegrees'>): Quaternion {
  if (e.rotation) return e.rotation
  const half = ((e.yawDegrees ?? 0) * radians) / 2
  return [0, Math.sin(half), 0, Math.cos(half)]
}

function degreesBetween(a: Equipment, b: Equipment) {
  const [ax, ay, az, aw] = quaternion(a),
    [bx, by, bz, bw] = quaternion(b)
  const sine = Math.hypot(
    aw * bx - ax * bw - ay * bz + az * by,
    aw * by + ax * bz - ay * bw - az * bx,
    aw * bz - ax * by + ay * bx - az * bw,
  )
  return (2 * Math.atan2(sine, Math.abs(aw * bw + ax * bx + ay * by + az * bz))) / radians
}

export function sameDocument(before: Document, after: Document) {
  const byId = <T extends { id: string }>(all: T[]) => [...all].sort((a, b) => a.id.localeCompare(b.id))
  const equipment = after.equipment.map((item) => {
    const held = before.equipment.find((other) => other.id === item.id)
    if (!held || degreesBetween(held, item) > proposalLimits.turnToleranceDegrees) return item
    const { yawDegrees: _, rotation: __, ...rest } = item
    const { yawDegrees, rotation } = held
    return { ...rest, ...(rotation ? { rotation } : { yawDegrees }) }
  })
  const ordered = (d: Document) =>
    content({
      equipment: byId(d.equipment),
      points: byId(d.points),
      paths: byId(d.paths),
      ...(d.takeOut ? { takeOut: [...d.takeOut].sort((a, b) => a.object.localeCompare(b.object)) } : {}),
    })
  return ordered(before) === ordered({ ...after, equipment })
}

function solidTriangles(mesh: Surface) {
  const vertex = (i: number): XYZ => [
    mesh.positions[3 * i],
    mesh.positions[3 * i + 1],
    mesh.positions[3 * i + 2],
  ]
  return [...mesh.categories].flatMap((category, i) => {
    const [a, b, c] = [0, 1, 2].map((k) => vertex(mesh.indices[3 * i + k]))
    const [u, v, w] = [
      [b, a],
      [c, a],
      [c, b],
    ].map(([to, from]) => to.map((x, k) => x - from[k]))
    const twiceArea = Math.hypot(
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    )
    const longest = Math.max(Math.hypot(...u), Math.hypot(...v), Math.hypot(...w))
    return twiceArea > proposalLimits.flatTriangleMetres * longest
      ? [{ a, b, c, surface: classes[category] ?? 'unknown' }]
      : []
  })
}

function nearestSurface(triangles: ReturnType<typeof solidTriangles>, p: XYZ) {
  let best: { point: XYZ; distance: number; surface: string } | null = null
  for (const { a, b, c, surface } of triangles) {
    const point = nearestOnTriangle(p, a, b, c)
    const distance = Math.hypot(point[0] - p[0], point[1] - p[1], point[2] - p[2])
    if (Number.isFinite(distance) && (!best || distance < best.distance)) best = { point, distance, surface }
  }
  return best
}

async function checkMoves({ equipment, takeOut = [] }: Document, opened: OpenedScan, scan: Scan) {
  const claims: { says: string; moves: Moves }[] = [
    ...equipment.flatMap((e) => (e.moves ? [{ says: `Equipment "${e.id}" moves`, moves: e.moves }] : [])),
    ...takeOut.map((moves) => ({ says: 'takeOut names', moves })),
  ]
  if (!claims.length) return
  const { objects } = await readObjects(opened, scan)
  for (const { says, moves } of claims) {
    const found = objects.find((object) => object.id === moves.object)
    if (!found)
      throw refuse(
        'unknown_object',
        `${says} "${moves.object}", which is not an object in this recording. Run ./kumo object list to see them.`,
        { objects: objects.map((object) => object.id) },
      )
    const off = Math.hypot(...found.box.base.map((v, k) => v - moves.at[k]))
    const most = proposalLimits.observedToleranceMetres
    if (!(off <= most))
      throw refuse(
        'unsupported_observation',
        `${says} "${moves.object}" at ${JSON.stringify(moves.at)}, ${metres(off)} m from where it was scanned, ${JSON.stringify(found.box.base)}. Use that place.`,
        { claimed: moves.at, supported: found.box.base, offMetres: metres(off), toleranceMetres: most },
      )
    const { base: at, yawDegrees, width, height, depth } = found.box
    const turn = ((((moves.yawDegrees ?? yawDegrees) - yawDegrees) % 180) + 180) % 180
    const offDegrees = Math.min(turn, 180 - turn)
    const mostDegrees = proposalLimits.movedTurnToleranceDegrees
    if (!(offDegrees <= mostDegrees))
      throw refuse(
        'unsupported_observation',
        `${says} "${moves.object}" turned ${moves.yawDegrees} degrees, ${tidy(offDegrees)} from how it was scanned, ${yawDegrees}. Use that turn, or leave moves.yawDegrees out.`,
        {
          claimed: moves.yawDegrees,
          supported: yawDegrees,
          offDegrees: tidy(offDegrees),
          toleranceDegrees: mostDegrees,
        },
      )
    if (!takeOut.includes(moves)) moves.yawDegrees ??= yawDegrees
    moves.checked = { at, yawDegrees, width, height, depth }
  }
}

export async function checkAnchors(document: Document, opened: OpenedScan, scan: Scan): Promise<Document> {
  const result = structuredClone(document)
  const claims: [Anchor, string][] = [
    ...result.equipment.map((e): [Anchor, string] => [e.position, `The position of equipment "${e.id}"`]),
    ...result.points.map((p): [Anchor, string] => [p, `Point "${p.id}"`]),
    ...result.paths.flatMap((path) =>
      path.vertices.flatMap((v, i): [Anchor, string][] =>
        'status' in v ? [[v, `Vertex ${i} of path "${path.id}"`]] : [],
      ),
    ),
  ]
  await checkMoves(result, opened, scan)
  let triangles: ReturnType<typeof solidTriangles> | undefined
  let gone = ''
  for (const [anchor, where] of claims) {
    const { source } = anchor
    if (!source) continue
    let checked: Checked
    if (source.kind === 'mesh') {
      triangles ??= solidTriangles(await roomSurface(scan))
      const damaged = await damagedSections(scan)
      if (damaged) gone = ` ${damagedNote(damaged)} The surface you mean may be in there.`
      const near = nearestSurface(triangles, anchor.at)
      if (!near)
        throw refuse(
          'unsupported_observation',
          `${where}: no surface in this recording's mesh can support it. Use a pixel source or mark it assumed.${gone}`,
        )
      checked = {
        point: near.point.map(metres) as XYZ,
        offMetres: metres(near.distance),
        surface: near.surface,
      }
    } else {
      if (source.kind === 'size') requireRecording(source.reference, opened.recordingId)
      const at = source.kind === 'pixel' ? source : source.reference[source.end][source.pair - 1]
      const end = await pickEnd(scan, { frame: at.frame, x: at.x, y: at.y }, where)
      const point = end.world.map(metres) as XYZ
      anchor.at ??= point
      checked = {
        point,
        offMetres: metres(Math.hypot(...end.world.map((v, i) => v - anchor.at[i]))),
        sampleId: sampleReference(opened, 'image', at.frame).sampleId,
        time: end.time,
        confidence: end.level,
        edge: end.edge,
      }
    }
    const most = proposalLimits.observedToleranceMetres
    if (!Number.isFinite(checked.offMetres))
      throw refuse(
        'unsupported_observation',
        `${where}: the gap to its ${source.kind} source cannot be computed, so nothing supports it. Mark it assumed.`,
      )
    if (checked.offMetres > most)
      throw refuse(
        'unsupported_observation',
        `${where} is ${checked.offMetres} m from what its ${source.kind} source gives, ${JSON.stringify(checked.point)}. An observed point must be within ${most} m. Use that point, or mark it assumed.${source.kind === 'mesh' ? gone : ''}`,
        { claimed: anchor.at, supported: checked.point, offMetres: checked.offMetres, toleranceMetres: most },
      )
    anchor.checked = checked
  }
  return result
}

type Boxed = Pick<Equipment, 'width' | 'height' | 'depth' | 'anchor' | 'position' | 'yawDegrees' | 'rotation'>

function boxOf(e: Boxed) {
  const [x, y, z, w] = quaternion(e)
  const turn = [
    [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)],
    [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)],
    [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)],
  ]
  const size: XYZ = [e.width, e.height, e.depth]
  const offset = offsetOf(e.anchor, size)
  const centre = [0, 1, 2].map(
    (k) => e.position.at[k] - turn.reduce((n, column, i) => n + column[k] * offset[i], 0),
  )
  const pose = [...turn[0], 0, ...turn[1], 0, ...turn[2], 0, ...centre, 1].map(tidy)
  const place = (local: XYZ) => transform(pose, ...local).map(tidy) as XYZ
  return { size, pose, place }
}

function weakness({ status, checked }: Anchor): Weakness[] {
  if (status !== 'observed') return []
  const weak: Weakness[] = []
  if (checked?.edge) weak.push('edge')
  if (checked?.confidence === 0) weak.push('low_confidence')
  return weak
}

const cornersOf = (size: XYZ, place: (local: XYZ) => XYZ) =>
  Array.from({ length: 8 }, (_, i) =>
    place([0, 1, 2].map((k) => (i & (1 << k) ? 0.5 : -0.5) * size[k]) as XYZ),
  )

function freedBy({ rotation: _, ...e }: Pick<Equipment, 'rotation'>, { at, ...observed }: Freed) {
  const position = { at, status: 'observed' as const }
  const { size, place } = boxOf({ ...e, ...observed, anchor: 'bottom', position })
  return cornersOf(size, place)
}

const takenBox = (checked: Freed) => freedBy({}, checked)

type PlacedPart = Record<'width' | 'height' | 'depth', number> & {
  name: string
  from: string
  colour?: string
  centre: XYZ
  pose: number[]
  corners: XYZ[]
}

function partsPlaced(
  e: Equipment,
  size: XYZ,
  place: (local: XYZ) => XYZ,
  pose: number[],
): { parts?: PlacedPart[]; colour?: string; light?: string } {
  if (!e.product) return {}
  const parts = partsOf(e.product).map(({ name, at, size: own, from, colour }) => {
    const middle = at.map((v, k) => v + own[k] / 2 - size[k] / 2) as XYZ
    const centre = place(middle)
    return {
      name,
      from,
      ...(colour ? { colour } : {}),
      width: own[0],
      height: own[1],
      depth: own[2],
      centre,
      pose: [...pose.slice(0, 12), ...centre, 1],
      corners: cornersOf(own, (local) => place(local.map((v, k) => v + middle[k]) as XYZ)),
    }
  })
  const { colour, light } = e.product
  return { parts, ...(colour ? { colour } : {}), ...(light ? { light: light.colour } : {}) }
}

export function geometryOf(document: Document) {
  const boxes = document.equipment.map((e) => {
    const { size, pose, place } = boxOf(e)
    const q = quaternion(e)
    const upright = Math.abs(q[0]) < 1e-6 && Math.abs(q[2]) < 1e-6
    const yaw = (2 * Math.atan2(q[1], q[3])) / radians
    return {
      id: e.id,
      name: e.name,
      kind: e.kind,
      status: e.position.status,
      weakEvidence: weakness(e.position),
      dimensionsFrom: e.dimensionsFrom,
      width: e.width,
      height: e.height,
      depth: e.depth,
      centre: [pose[12], pose[13], pose[14]] as XYZ,
      rotation: q.map(tidy) as Quaternion,
      yawDegrees: upright ? tidy(((((yaw + 180) % 360) + 360) % 360) - 180) : null,
      pose,
      corners: cornersOf(size, place),
      ...partsPlaced(e, size, place, pose),
      ...(e.moves?.checked ? { moves: { ...e.moves, corners: freedBy(e, e.moves.checked) } } : {}),
    }
  })
  const points = document.points.map((point) => {
    const { id, label, at, status } = point
    return { id, label, at, status, weakEvidence: weakness(point) }
  })
  const vertex = (v: Vertex) => {
    if ('point' in v) {
      const point = document.points.find((p) => p.id === v.point) as Point
      return { at: point.at, status: point.status, weakEvidence: weakness(point), point: v.point }
    }
    if ('equipment' in v) {
      const e = document.equipment.find((item) => item.id === v.equipment) as Equipment
      const { size, place } = boxOf(e)
      const held = v.anchor === e.anchor
      return {
        at: place(offsetOf(v.anchor, size)),
        status: held ? e.position.status : ('assumed' as const),
        weakEvidence: held ? weakness(e.position) : [],
        equipment: v.equipment,
        anchor: v.anchor,
      }
    }
    return { at: v.at, status: v.status, weakEvidence: weakness(v) }
  }
  const paths = document.paths.map(({ id, name, kind, vertices }) => {
    const line = vertices.map(vertex)
    const length = line
      .slice(1)
      .reduce((n, v, i) => n + Math.hypot(...v.at.map((c, k) => c - line[i].at[k])), 0)
    const status: Status = line.every((v) => v.status === 'observed') ? 'observed' : 'assumed'
    const weakEvidence = [...new Set(line.flatMap((v) => v.weakEvidence))].sort()
    return { id, name, kind, status, weakEvidence, lengthMetres: metres(length), vertices: line }
  })
  const takeOut = (document.takeOut ?? []).map(({ object, checked }) => ({
    object,
    ...(checked ? { corners: takenBox(checked) } : {}),
  }))
  return { surface: 'proposed' as const, boxes, points, paths, ...(takeOut.length ? { takeOut } : {}) }
}

const apart = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)

export function compare(from: Document, to: Document) {
  const a = geometryOf(from),
    b = geometryOf(to)
  type Item = { type: 'equipment' | 'point' | 'path' | 'takeOut'; id: string }
  const added: Item[] = [],
    removed: Item[] = []
  const moved: (Item & Record<string, unknown>)[] = [],
    resized: (Item & Record<string, unknown>)[] = [],
    turned: (Item & { degrees: number })[] = [],
    changed: (Item & { fields: string[] })[] = []
  function pair<T extends { id: string }>(
    type: Item['type'],
    before: T[],
    after: T[],
    both: (x: T, y: T, item: Item) => void,
  ) {
    for (const x of before) {
      const y = after.find((other) => other.id === x.id)
      if (y) both(x, y, { type, id: x.id })
      else removed.push({ type, id: x.id })
    }
    for (const y of after) if (!before.some((x) => x.id === y.id)) added.push({ type, id: y.id })
  }
  const note = (item: Item, checks: [string, unknown, unknown][]) => {
    const fields = checks.filter(([, x, y]) => differs(x, y)).map(([name]) => name)
    if (fields.length) changed.push({ ...item, fields })
  }
  pair('equipment', from.equipment, to.equipment, (x, y, item) => {
    const before = a.boxes.find((box) => box.id === x.id) as (typeof a.boxes)[number]
    const after = b.boxes.find((box) => box.id === y.id) as (typeof b.boxes)[number]
    const distance = apart(before.centre, after.centre)
    if (distance > 1e-4)
      moved.push({ ...item, from: before.centre, to: after.centre, metres: metres(distance) })
    const size = (e: Equipment) => ({ width: e.width, height: e.height, depth: e.depth })
    if (differs(size(x), size(y))) resized.push({ ...item, from: size(x), to: size(y) })
    const degrees = degreesBetween(x, y)
    if (degrees > proposalLimits.turnToleranceDegrees) turned.push({ ...item, degrees: +degrees.toFixed(2) })
    note(item, [
      ['name', x.name, y.name],
      ['kind', x.kind, y.kind],
      ['dimensionsFrom', x.dimensionsFrom, y.dimensionsFrom],
      ['anchor', x.anchor, y.anchor],
      ['status', x.position.status, y.position.status],
      ['source', x.position.source, y.position.source],
      ['moves', x.moves, y.moves],
      ['product', x.product, y.product],
    ])
  })
  pair('point', from.points, to.points, (x, y, item) => {
    const distance = apart(x.at, y.at)
    if (distance > 1e-4) moved.push({ ...item, from: x.at, to: y.at, metres: metres(distance) })
    note(item, [
      ['label', x.label, y.label],
      ['status', x.status, y.status],
      ['source', x.source, y.source],
    ])
  })
  pair('path', from.paths, to.paths, (x, y, item) => {
    const before = a.paths.find((p) => p.id === x.id) as (typeof a.paths)[number]
    const after = b.paths.find((p) => p.id === y.id) as (typeof b.paths)[number]
    const same = before.vertices.length === after.vertices.length
    const most = same ? Math.max(...before.vertices.map((v, i) => apart(v.at, after.vertices[i].at))) : null
    if (most === null || most > 1e-4)
      moved.push({
        ...item,
        metres: most === null ? null : metres(most),
        vertices: { from: before.vertices.length, to: after.vertices.length },
        lengthMetres: {
          from: before.lengthMetres,
          to: after.lengthMetres,
          change: metres(after.lengthMetres - before.lengthMetres),
        },
      })
    note(item, [
      ['name', x.name, y.name],
      ['kind', x.kind, y.kind],
      ['route', JSON.parse(content({ ...empty, paths: [x] })), JSON.parse(content({ ...empty, paths: [y] }))],
    ])
  })
  const out = (d: Document) => (d.takeOut ?? []).map(({ object: id }) => ({ id }))
  pair('takeOut', out(from), out(to), () => undefined)
  const same = [added, removed, moved, resized, turned, changed].every((all) => !all.length)
  return { same, added, removed, moved, resized, turned, changed }
}

export function edited(document: Document, edits: unknown): Document {
  const next: Record<keyof Document, Record<string, unknown>[]> = structuredClone(document) as never
  const collections = { equipment: 'equipment', point: 'points', path: 'paths' } as const
  const find = (id: unknown, among: (keyof Document)[]) => {
    for (const key of among) {
      const at = next[key].findIndex((item) => item.id === id)
      if (at >= 0) return { key, at, item: next[key][at] }
    }
    throw refuse(
      'unknown_reference',
      `There is no "${id}" in ${among.join(' or ')}. Read the alternative to see its ids.`,
      { id },
    )
  }
  for (const [i, value] of list(edits, 'edits', proposalLimits.items).entries()) {
    const where = `edit ${i}`
    const e = (value ?? {}) as Record<string, unknown>
    if (e.move !== undefined) {
      record(e, where, ['move', 'to', 'yawDegrees', 'rotation'])
      const { key, item } = find(e.move, ['equipment', 'points'])
      const turns = e.yawDegrees !== undefined || e.rotation !== undefined
      if (e.to === undefined && !turns) throw invalid(`${where} needs to, yawDegrees or rotation.`)
      if (key === 'points') {
        if (turns) throw invalid(`${where}: a point has no orientation.`)
        const { at: _, status: __, source: ___, checked: ____, ...rest } = item
        next.points[next.points.indexOf(item)] = { ...rest, ...readAnchor(e.to, where) }
        continue
      }
      if (e.to !== undefined) item.position = e.to
      delete item.where
      delete item.rests
      if (turns) {
        delete item.yawDegrees
        delete item.rotation
        Object.assign(item, readRotation(e, where))
      }
    } else if (e.path !== undefined) {
      record(e, where, ['path', 'vertex', 'to'])
      const vertices = find(e.path, ['paths']).item.vertices as unknown[]
      if (!Number.isSafeInteger(e.vertex) || !vertices[e.vertex as number])
        throw invalid(`${where}: give vertex from 0 to ${vertices.length - 1}.`)
      vertices[e.vertex as number] = e.to
    } else if (e.put !== undefined) {
      record(e, where, ['put', 'item'])
      if (!Object.hasOwn(collections, e.put as string))
        throw invalid(`${where}: put is equipment, point or path.`)
      const all = next[collections[e.put as keyof typeof collections]]
      const item = (e.item ?? {}) as Record<string, unknown>
      const at = all.findIndex((other) => other.id === item.id)
      if (at < 0) all.push(item)
      else all[at] = item
    } else if (e.remove !== undefined) {
      record(e, where, ['remove'])
      const { key, at } = find(e.remove, ['equipment', 'points', 'paths'])
      next[key].splice(at, 1)
    } else throw invalid(`${where} needs move, path, put or remove.`)
  }
  return readDocument(next)
}

export function proposalName(value: unknown, what: 'proposal' | 'alternative') {
  const name = typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : ''
  if (
    !name ||
    [...name].length > proposalLimits.name ||
    /[\p{C}/\\@]/u.test(name) ||
    /^([-.~]|proposal-|alt-)/i.test(name)
  )
    throw refuse(
      'invalid_name',
      `Give the ${what} a name of up to ${proposalLimits.name} characters without slashes or @. It cannot start with . ~ - proposal- or alt-.`,
    )
  return name
}

const damage = (reason: string) => new Refusal('proposals_invalid', reason, 'invalid')
const isText = (value: unknown) => typeof value === 'string' && value !== ''
const isTime = (value: unknown) => isText(value) && Number.isFinite(Date.parse(value as string))

function requireFields(record: unknown, checks: (stored: Record<string, unknown>) => [string, boolean][]) {
  if (typeof record !== 'object' || record === null || Array.isArray(record))
    throw damage('It does not hold a record.')
  const stored = record as Record<string, unknown>
  if (typeof stored.version === 'number' && stored.version > 1)
    throw damage(`It is version ${stored.version}, written by a newer Kumo. Update Kumo to read it.`)
  for (const [name, holds] of [['version', stored.version === 1] as const, ...checks(stored)])
    if (!holds) throw damage(`It has a missing or wrong ${name}.`)
  return stored
}

export function storedHeader(value: unknown, id: string) {
  return requireFields(value, (h) => {
    const recording = h.recording as Partial<Recording> | undefined
    return [
      ['id', h.id === id],
      ['name', isText(h.name)],
      [
        'recording',
        isText(recording?.recordingId) && isText(recording?.sha256) && Number.isFinite(recording?.bytes),
      ],
      ['createdAt', isTime(h.createdAt)],
      ['deletedAt', h.deletedAt === null || isTime(h.deletedAt)],
    ]
  }) as unknown as Header
}

function storedAnchor(value: unknown, where: string) {
  const anchor = value as Partial<Anchor>
  if (Array.isArray(value) || anchor.at === undefined || anchor.status === undefined)
    throw damage(`${where} lacks its place or status.`)
  if (anchor.status !== 'observed') return
  const { checked, source } = anchor
  const measured =
    source?.kind === 'mesh'
      ? isText(checked?.surface)
      : Number.isInteger(checked?.confidence) && typeof checked?.edge === 'boolean'
  if (!measured || !((checked?.offMetres as number) <= proposalLimits.observedToleranceMetres))
    throw damage(`${where} is observed but lacks what was checked.`)
}

function storedDocument(value: Revision) {
  if (![value.equipment, value.points, value.paths].every(Array.isArray))
    throw damage(`Revision ${value.revision} lacks equipment, points or paths.`)
  readDocument(value)
  for (const e of value.equipment) {
    storedAnchor(e.position, `Equipment "${e.id}"`)
    if (!e.moves) continue
    const freed = e.moves.checked
    const numbers = freed && [...freed.at, freed.yawDegrees, freed.width, freed.height, freed.depth]
    if (!numbers?.every(Number.isFinite))
      throw damage(`Equipment "${e.id}" moves an object but lacks what was checked.`)
  }
  for (const p of value.points) storedAnchor(p, `Point "${p.id}"`)
  for (const path of value.paths)
    for (const v of path.vertices)
      if (Array.isArray(v) || !('point' in v || 'equipment' in v)) storedAnchor(v, `Path "${path.id}"`)
}

export function storedAlternative(value: unknown, id: string) {
  const alternative = requireFields(value, (a) => [
    ['id', a.id === id],
    ['name', isText(a.name)],
    ['createdAt', isTime(a.createdAt)],
    ['hidden', typeof a.hidden === 'boolean'],
    ['deletedAt', a.deletedAt === null || isTime(a.deletedAt)],
    ['revisions', Array.isArray(a.revisions) && a.revisions.length > 0],
  ]) as unknown as Alternative
  for (const [i, revision] of alternative.revisions.entries()) {
    if (revision?.revision !== i + 1 || !isTime(revision.createdAt))
      throw damage(`Revision ${i + 1} has a missing or wrong number or time.`)
    storedDocument(revision)
  }
  return alternative
}

const named = ({ id, name }: { id: string; name: string }) => ({ id, name })
const matches = (query: string) => (item: { id: string; name: string }) =>
  item.id === query || fold(item.name) === fold(query)

export function sameCopy(proposal: Header, recording: Recording) {
  if (proposal.recording.recordingId !== recording.recordingId)
    throw refuse(
      'wrong_recording',
      `"${proposal.name}" belongs to another recording. Open it with the scan it was made on.`,
      { expected: proposal.recording.recordingId, actual: recording.recordingId },
    )
  if (proposal.recording.sha256 !== recording.sha256)
    throw refuse(
      'changed_copy',
      `This is a different copy of the recording "${proposal.name}" was made on: its bytes differ. Open the original copy, or make a new proposal under another name.`,
      { expected: proposal.recording, actual: recording },
    )
}

export function matchProposal<P extends Header>(
  all: P[],
  query: string,
  recording: Recording,
  deleted = false,
) {
  const found = all.filter(matches(query))
  const here = found.filter((p) => p.recording.recordingId === recording.recordingId)
  const live = deleted ? [] : here.filter((p) => !p.deletedAt)
  const candidates = live.length ? live : here
  if (candidates.length > 1)
    throw refuse(
      'ambiguous_proposal',
      `"${query}" names ${candidates.length} proposals on this recording: ${candidates.map((p) => p.id).join(', ')}. Use one of those IDs.`,
      { proposals: candidates.map(({ id, name, createdAt }) => ({ id, name, createdAt })) },
    )
  return candidates[0] ?? found[0] ?? null
}

const couldBe = (d: Damaged, name: string, recording: Recording) =>
  (d.recordingId === undefined || d.recordingId === recording.recordingId) &&
  (d.name === undefined || fold(d.name) === fold(name))
const identified = (d: Damaged) => d.name !== undefined && d.recordingId !== undefined

export function unreadRecords(damaged: Damaged[], name: string, recording: Recording) {
  return damaged.filter((d) => !identified(d) && couldBe(d, name, recording))
}

export function unreadWarning(name: string, records: Damaged[]) {
  const ids = records.map((d) => d.id).join(', ')
  return `Kumo cannot tell whether a damaged record is also "${name}": ${ids}. Its files were left untouched. If one is repaired under that name, say which proposal you mean by its ID.`
}

export function refuseDamaged(
  proposals: Header[],
  damaged: Damaged[],
  query: string,
  recording: Recording,
  where: string,
) {
  const byId = query.startsWith('proposal-')
  const here = (p: Header) => matches(query)(p) && p.recording.recordingId === recording.recordingId
  if (!byId && proposals.some(here)) return
  const hits = damaged.filter((d) => (byId ? d.id === query : identified(d) && couldBe(d, query, recording)))
  if (!hits.length) return
  const records = hits.map((d) => `${d.id}: ${d.reason}`)
  throw new Refusal(
    'proposals_invalid',
    `"${query}" cannot be used, because its record is damaged. ${records.join(' ')} Nothing was changed. Repair it or move its folder out of ${where}. Other names still work.`,
    'invalid',
    { damaged: hits },
  )
}

export function findProposal<P extends Header>(
  all: P[],
  query: string,
  recording: Recording,
  deleted = false,
) {
  const found = matchProposal(all, query, recording, deleted)
  if (!found)
    throw refuse(
      'proposal_not_found',
      `No proposal is called "${query}". Run ./kumo proposal list to see them, or create one.`,
      { proposals: all.filter((p) => !p.deletedAt).map(named) },
    )
  sameCopy(found, recording)
  if (found.deletedAt && !deleted)
    throw refuse(
      'proposal_deleted',
      `"${found.name}" was deleted. Bring it back with ./kumo proposal restore SCAN "${found.name}".`,
    )
  return found
}

export function findAlternative(proposal: Proposal, query: string, deleted = false) {
  const found = proposal.alternatives.find(matches(query))
  if (!found)
    throw refuse(
      'alternative_not_found',
      `"${proposal.name}" has no alternative called "${query}". Read the proposal to see them.`,
      { alternatives: proposal.alternatives.filter((a) => !a.deletedAt).map(named) },
    )
  if (found.deletedAt && !deleted)
    throw refuse(
      'alternative_deleted',
      `"${found.name}" was deleted. Bring it back with ./kumo proposal restore SCAN "${proposal.name}" "${found.name}".`,
    )
  return found
}

export const latest = (alternative: Alternative) => alternative.revisions[alternative.revisions.length - 1]

export function findRevision(alternative: Alternative, revision?: number) {
  if (revision === undefined) return latest(alternative)
  const found = alternative.revisions.find((r) => r.revision === revision)
  if (!found)
    throw refuse(
      'revision_not_found',
      `"${alternative.name}" has revisions 1 to ${latest(alternative).revision}.`,
      { currentRevision: latest(alternative).revision },
    )
  return found
}

export function stale(alternative: Alternative, base: number) {
  const current = latest(alternative)
  const read = alternative.revisions.find((r) => r.revision === base)
  return refuse(
    'stale_revision',
    `"${alternative.name}" is at revision ${current.revision}, not ${base}, so nothing was changed. Read it again and send your change with revision ${current.revision}.`,
    { currentRevision: current.revision, ...(read ? { changedSince: compare(read, current) } : {}) },
  )
}
