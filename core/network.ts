import { transform as apply, type XYZ } from './capture.ts'
import {
  cellAt,
  doubtBetween,
  findSpot,
  type Home,
  type HomeOpening,
  type HomeWall,
  type Part,
  routeBetween,
  type Storey,
  worstDoubt,
} from './home.ts'
import { cellState, centreOf, type Flat, planCell } from './plan.ts'
import { Refusal } from './recording.ts'
import { routeLimits } from './route.ts'

const settings = {
  trials: 4000,
  mapDraws: 101,
  step: 0.1,
  targetCells: 220,
  leastFloor: 0.5,
  nearest: 1,
  doorTop: 2,
  widestDoor: 1.2,
  wallThickness: 0.5,
  unseenRun: 0.3,
  cornerSpare: 0.15,
  sameSpot: 0.5,
  faintest: -90,
  needed: 0.9,
  held: 0.8,
  leans: 0.55,
  alike: 3,
  shown: 0.85,
  mostLayouts: 4,
  mostRouters: 3,
  mostTargets: 8,
  mostReadings: 100,
  slack: 0.1,
}

export const bands = {
  '2.4': [2.4, 2.4835],
  '5': [5.15, 5.85],
  '6': [5.925, 7.125],
} as const
export type Band = keyof typeof bands
const middle = (band: Band) => (bands[band][0] + bands[band][1]) / 2

export const networkModel = {
  name: 'Free space loss plus the loss of every wall, door and floor on the straight line',
  equation:
    'ITU-R P.1238-13 equation 2 with N = 20, its value for a clear line and for large rooms, and walls counted one by one as in a multi-wall model',
  walls: 'ITU-R P.2040-4 table 3 and equation 60b, straight on, averaged over the band',
  floors: 'ITU-R P.1238-13 table 5, residential',
  error: 'ITU-R P.1238-13 table 2, office: 3.68 dB in the open and 5.01 dB behind something. It gives none for homes',
  sources: [
    'https://www.itu.int/rec/R-REC-P.1238-13-202509-I/en',
    'https://www.itu.int/rec/R-REC-P.2040-4-202509-I/en',
  ],
  limits: [
    'Reflections, signal bending round a doorway, metal, mirrors, foil, pipes and people are left out, so the signal behind a heavy wall can be better than estimated and behind metal much worse.',
    'Furniture is only part of the general error. Neighbouring networks, speed and the weaker transmitter in a phone are not estimated.',
  ],
}
const office = {
  open: { alpha: 1.47, beta: 34.17, gamma: 2.08, sigma: 3.68 },
  behind: { alpha: 2.39, beta: 30.13, gamma: 2.4, sigma: 5.01 },
}
const floorLoss = { '2.4': { timber: 5, concrete: 10 }, '5': { timber: 7, concrete: 13 }, '6': { timber: 7, concrete: 13 } }
const substances = {
  concrete: [5.24, 0.0462, 0.7822],
  brick: [3.91, 0.0238, 0.16],
  plasterboard: [2.73, 0.0085, 0.9395],
  wood: [1.99, 0.0047, 1.0718],
  glass: [6.31, 0.0036, 1.3394],
} as const
type Substance = keyof typeof substances
export const wallMaterials = ['plasterboard', 'brick', 'concrete', 'wood'] as const
export type WallMaterial = (typeof wallMaterials)[number]
const unknownWall: WallMaterial[] = ['plasterboard', 'brick', 'concrete']
const board = 0.0125

type Complex = [number, number]
const times = (a: Complex, b: Complex): Complex => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]]
const plus = (a: Complex, b: Complex): Complex => [a[0] + b[0], a[1] + b[1]]
const over = (a: Complex, b: Complex): Complex => {
  const size = b[0] ** 2 + b[1] ** 2
  return [(a[0] * b[0] + a[1] * b[1]) / size, (a[1] * b[0] - a[0] * b[1]) / size]
}
function root([re, im]: Complex): Complex {
  const size = Math.hypot(re, im)
  return [Math.sqrt((size + re) / 2), Math.sign(im) * Math.sqrt((size - re) / 2)]
}

export type Layer = { of: Substance | 'air'; metres: number }

export function slabLoss(layers: Layer[], gigahertz: number) {
  let [a, b, c, d]: Complex[] = [[1, 0], [0, 0], [0, 0], [1, 0]]
  for (const { of, metres } of layers) {
    const [real, scale, power] = of === 'air' ? [1, 0, 0] : substances[of]
    const index = root([real, (-17.98 * scale * gigahertz ** power) / gigahertz])
    const [x, y] = times(index, [(2 * Math.PI * metres * gigahertz) / 0.299792458, 0])
    const cos: Complex = [Math.cos(x) * Math.cosh(y), -Math.sin(x) * Math.sinh(y)]
    const sin: Complex = [Math.sin(x) * Math.cosh(y), Math.cos(x) * Math.sinh(y)]
    const turned = times([0, 1], sin)
    const [across, back] = [over(turned, index), times(turned, index)]
    ;[a, b, c, d] = [
      plus(times(a, cos), times(b, back)),
      plus(times(a, across), times(b, cos)),
      plus(times(c, cos), times(d, back)),
      plus(times(c, across), times(d, cos)),
    ]
  }
  const passed = over([2, 0], plus(plus(a, d), plus(b, c)))
  return -20 * Math.log10(Math.hypot(...passed))
}

function bandLoss(layers: Layer[], band: Band) {
  const [low, high] = bands[band]
  const parts = [0, 0.25, 0.5, 0.75, 1].map((t) => 10 ** (-slabLoss(layers, low + (high - low) * t) / 10))
  return -10 * Math.log10(parts.reduce((sum, v) => sum + v, 0) / parts.length)
}

export const layersOf = (material: WallMaterial, metres: number): Layer[] =>
  material === 'plasterboard'
    ? [
        { of: 'plasterboard', metres: board },
        { of: 'air', metres: Math.max(0.02, metres - 2 * board) },
        { of: 'plasterboard', metres: board },
      ]
    : [{ of: material, metres }]

export const openLoss = (metres: number, gigahertz: number) =>
  20 * Math.log10(gigahertz * 1000) - 28 + 20 * Math.log10(Math.max(settings.nearest, metres))

const generalLoss = (metres: number, gigahertz: number, clear: boolean) => {
  const { alpha, beta, gamma } = clear ? office.open : office.behind
  const far = Math.max(settings.nearest, metres)
  const loss = 10 * alpha * Math.log10(far) + beta + 10 * gamma * Math.log10(gigahertz)
  return clear ? loss : Math.max(loss, openLoss(far, gigahertz))
}

const round = (v: number, places = 2) => Number(v.toFixed(places)) + 0
const flat = ([x, z]: Flat): Flat => [round(x), round(z)]
const dot = (a: Flat, b: Flat) => a[0] * b[0] + a[1] * b[1]
const gap = (a: Flat, b: Flat) => Math.hypot(a[0] - b[0], a[1] - b[1])
const bad = (message: string) => new Refusal('invalid_network', message, 'request')
const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'unavailable', details)
const list = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`)
const dbm = (v: number) => `${Math.round(v)} dBm`
const heard = (v: number) => Math.max(settings.faintest, Math.round(v))
const hundred = (share: number) => `${Math.round(share * 100)} of 100`

export type PlaceInput = string | { recording: string; at: number[] }
export type Equipment = { band: Band; powerDbm: number; antennaDbi: number }
export type EntryInput = { at: PlaceInput; height?: number; known?: 'seen' | 'told' | 'assumed' }
type TargetInput = string | { at: PlaceInput; name?: string; within?: number }
type RouterInput = { name?: string; at: PlaceInput; height?: number; backhaul?: 'cable' | 'wireless' }
type Shared = { targets?: TargetInput[]; equipment?: Partial<Equipment>; entry?: EntryInput | null }
export type LayoutInput = Shared & { name: string; routers: RouterInput[] }
export type ReadingInput = {
  at: PlaceInput
  height?: number
  router: PlaceInput
  routerHeight?: number
  time: string
  device: string
  band: Band
  dbm: number
  synthetic?: boolean
}
export type NetworkRequest = Shared & {
  layouts: LayoutInput[]
  walls?: { id: string; is: WallMaterial[]; because: string }[]
  readings?: ReadingInput[]
  enoughDbm?: number
  receiverHeight?: number
}

type Spot = Parameters<typeof routeBetween>[1]
export type Place = { text: string; spot: Spot; storey: Storey; at: Flat; height: number; y: number; given: boolean; thing: string | null }
type Target = { name: string; storey: Storey; cells: Flat[]; floor: number; unseen: number; spot: Spot; key: string; reach: number | null }

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function onlyFields(value: unknown, names: string[], where: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw bad(`Give ${where} as an object.`)
  const odd = Object.keys(value).find((k) => !names.includes(k))
  if (odd) throw bad(`${where} has no field "${odd}". It takes ${names.join(", ")}.`)
}

function checkPlace(value: unknown, where: string) {
  if (typeof value === 'string' && value.trim()) return
  if (isRecord(value) && typeof value.recording === 'string' && Array.isArray(value.at) && value.at.length === 3 && value.at.every(finite)) return
  throw bad(
    `Give the place of ${where} as a thing or room from draw_home such as "home-1/table-1", as "x,z" in the plan, or as {"recording", "at": [x, y, z]} in that recording.`,
  )
}

function checkNumber(value: unknown, where: string, low: number, high: number, need = false) {
  if (value === undefined && !need) return
  if (!finite(value) || value < low || value > high) throw bad(`Give ${where} as a number from ${low} to ${high}.`)
}

function checkShared(value: Record<string, unknown>, where: string) {
  const { targets, equipment, entry } = value
  if (targets !== undefined) {
    if (!Array.isArray(targets) || !targets.length || targets.length > settings.mostTargets)
      throw bad(`Give ${where} 1 to ${settings.mostTargets} targets.`)
    for (const target of targets) {
      if (typeof target === 'string') continue
      onlyFields(target, ['at', 'name', 'within'], 'A target')
      checkPlace(target.at, 'a target')
      checkNumber(target.within, 'within', 0.3, 5)
    }
  }
  if (equipment !== undefined) {
    onlyFields(equipment, ['band', 'powerDbm', 'antennaDbi'], 'Equipment')
    if (equipment.band !== undefined && !Object.hasOwn(bands, String(equipment.band)))
      throw bad(`Give the band as ${Object.keys(bands).map((b) => `"${b}"`).join(", ")}.`)
    checkNumber(equipment.powerDbm, 'powerDbm', 0, 36)
    checkNumber(equipment.antennaDbi, 'antennaDbi', -10, 20)
  }
  if (entry !== undefined && entry !== null) {
    onlyFields(entry, ['at', 'height', 'known'], 'The entry')
    checkPlace(entry.at, 'the network entry')
    checkNumber(entry.height, 'the height of the entry', 0, 4)
    if (entry.known !== undefined && !['seen', 'told', 'assumed'].includes(String(entry.known)))
      throw bad('Say how the entry is known: seen, told or assumed.')
  }
}

export function readNetwork(value: unknown): NetworkRequest {
  const shared = ['targets', 'equipment', 'entry']
  onlyFields(value, [...shared, 'layouts', 'walls', 'readings', 'enoughDbm', 'receiverHeight'], 'The comparison')
  checkShared(value, 'the comparison')
  checkNumber(value.enoughDbm, 'enoughDbm', -90, -30)
  checkNumber(value.receiverHeight, 'receiverHeight', 0, 2.5)
  const { layouts, walls, readings } = value
  if (!Array.isArray(layouts) || !layouts.length || layouts.length > settings.mostLayouts)
    throw bad(`Give 1 to ${settings.mostLayouts} layouts.`)
  for (const layout of layouts) {
    onlyFields(layout, [...shared, 'name', 'routers'], 'A layout')
    checkShared(layout, 'a layout')
    if (typeof layout.name !== 'string' || !layout.name.trim() || layout.name.length > 40)
      throw bad('Give each layout a name of up to 40 characters.')
    const { routers } = layout
    if (!Array.isArray(routers) || !routers.length || routers.length > settings.mostRouters)
      throw bad(`Give layout "${layout.name}" 1 to ${settings.mostRouters} routers.`)
    for (const router of routers) {
      onlyFields(router, ['name', 'at', 'height', 'backhaul'], 'A router')
      checkPlace(router.at, 'a router')
      checkNumber(router.height, 'the height of a router', 0, 4)
      if (router.backhaul !== undefined && !['cable', 'wireless'].includes(String(router.backhaul)))
        throw bad('Give the backhaul of a router as cable or wireless.')
    }
  }
  if (new Set(layouts.map((l) => l.name.trim().toLowerCase())).size < layouts.length)
    throw bad('Give each layout its own name.')
  if (walls !== undefined) {
    if (!Array.isArray(walls)) throw bad('Give walls as a list.')
    for (const wall of walls) {
      onlyFields(wall, ['id', 'is', 'because'], 'A wall')
      const { id, is, because } = wall
      if (typeof id !== 'string' || !Array.isArray(is) || !is.length || !is.every((m) => wallMaterials.includes(m)))
        throw bad(`Give each wall an id, or "all", and is as a list of ${wallMaterials.join(", ")}.`)
      if (typeof because !== 'string' || !because.trim())
        throw bad(`Say in because how anyone knows what ${id} is made of, such as "the person knocked on it".`)
    }
  }
  if (readings !== undefined) {
    if (!Array.isArray(readings) || readings.length > settings.mostReadings)
      throw bad(`Give up to ${settings.mostReadings} readings.`)
    for (const [n, reading] of readings.entries()) {
      const where = `Reading ${n + 1}`
      onlyFields(reading, ['at', 'height', 'router', 'routerHeight', 'time', 'device', 'band', 'dbm', 'synthetic'], where)
      checkPlace(reading.at, where)
      checkPlace(reading.router, `the router ${where} heard`)
      checkNumber(reading.height, 'the height of a reading', 0, 4)
      checkNumber(reading.routerHeight, 'routerHeight', 0, 4)
      checkNumber(reading.dbm, `the dbm of ${where}`, -120, 0, true)
      if (typeof reading.time !== 'string' || !Number.isFinite(Date.parse(reading.time)))
        throw bad(`${where} needs the time it was taken, such as 2026-12-24T18:30:00Z.`)
      if (typeof reading.device !== 'string' || !reading.device.trim()) throw bad(`${where} needs the device that took it.`)
      if (!Object.hasOwn(bands, String(reading.band))) throw bad(`${where} needs its band: ${Object.keys(bands).join(", ")}.`)
    }
  }
  return value as NetworkRequest
}

function sameAcross(request: NetworkRequest) {
  const { layouts } = request
  const sides = layouts.map((layout) => ({
    targets: layout.targets ?? request.targets ?? null,
    equipment: { band: '5' as Band, powerDbm: 20, antennaDbi: 0, ...request.equipment, ...layout.equipment },
    entry: layout.entry ?? request.entry ?? null,
  }))
  const [first] = sides
  const names = { targets: 'target areas', equipment: 'equipment', entry: 'network entry' }
  for (const [n, side] of sides.entries())
    for (const key of ['targets', 'equipment', 'entry'] as const)
      if (JSON.stringify(side[key]) !== JSON.stringify(first[key]))
        throw new Refusal(
          'layouts_not_alike',
          `"${layouts[0].name}" and "${layouts[n].name}" differ in ${names[key]}: ${JSON.stringify(first[key])} against ${JSON.stringify(side[key])}. A comparison means nothing then. Give both the same ${names[key]}.`,
          'request',
          { differs: key, layouts: [layouts[0].name, layouts[n].name] },
        )
  if (!first.targets)
    throw bad('Name the target areas that matter, such as ["Room 2"], or a thing with {"at": "home-1/table-1"}.')
  const given = { ...request.equipment, ...layouts[0].equipment }
  return { ...first, targets: first.targets, given }
}

const groupOf = (home: Home, storey: Storey) => home.groups.findIndex((g) => g.storeys.includes(storey))
const mainFloor = ({ levels }: Storey) => levels.reduce((a, b) => (b.cells > a.cells ? b : a), levels[0])?.y ?? 0

const isPair = (input: PlaceInput) => typeof input === 'string' && /^-?[\d.]+\s*,/.test(input.trim())

function placesIn(home: Home, inputs: PlaceInput[]) {
  const named = inputs.find((input) => !isPair(input))
  const group = named === undefined ? 0 : groupOf(home, placeOf(home, named, undefined).storey)
  const own = { ...home, groups: [home.groups[group]] }
  return (input: PlaceInput, height?: number) => placeOf(isPair(input) ? own : home, input, height)
}

function placeOf(home: Home, input: PlaceInput, height: number | undefined): Place {
  if (typeof input !== 'string') {
    const storeys = home.groups.flatMap((g) => g.storeys)
    const wanted = input.recording.trim()
    const named = (p: Part) => [p.name, p.recordingId].includes(wanted) || (/^[0-9a-f]{6,}$/.test(wanted) && p.recordingId.replace(/^kumo1-/, '').startsWith(wanted))
    const storey = storeys.find((s) => s.parts.some(named))
    const part = storey?.parts.find(named)
    if (!storey || !part)
      throw new Refusal('unknown_recording', `"${input.recording}" is not one of these recordings.`, 'request', {
        recordings: storeys.flatMap((s) => s.parts.map((p) => p.name)),
      })
    const [x, y, z] = apply(part.placement.transform, input.at[0], input.at[1], input.at[2])
    const at: Flat = [x, z]
    const k = cellAt(storey.grid, at)
    const text = `${flat(at).join(",")}`
    const spot: Spot = { text, storey, at, room: k < 0 ? -1 : storey.room[k], shownBy: part }
    const up = height ?? Math.max(0, y - mainFloor(storey))
    return { text, spot, storey, at, height: up, y: mainFloor(storey) + up, given: true, thing: null }
  }
  const spot = findSpot(home, input)
  const { storey, at, thing } = spot
  const top = thing ? thing.top - mainFloor(storey) : null
  const up = height ?? top ?? 1
  return {
    text: spot.text,
    spot,
    storey,
    at,
    height: up,
    y: mainFloor(storey) + up,
    given: height !== undefined || top !== null,
    thing: thing && height === undefined ? input.trim() : null,
  }
}

function requireSeen(place: Place, what: string) {
  const { grid } = place.storey
  const near = grid.state.some(
    (state, k) => (state === cellState.floor || state === cellState.covered || state === cellState.unseen) && gap(centreOf(grid, k), place.at) < settings.sameSpot,
  )
  if (near) return place
  throw refuse('place_not_seen', `${what} at ${flat(place.at).join(", ")} is outside everything the recordings show, so nothing can be estimated from there. Choose a place inside the plan, or record that part.`, {
    nextView: 'Record the room that place is in, starting in a room already recorded.',
  })
}

type Find = ReturnType<typeof placesIn>

function targetOf(home: Home, find: Find, input: TargetInput): Target {
  const { at, name, within } = typeof input === 'string' ? { at: input, name: undefined, within: undefined } : input
  const place = find(at)
  const { storey, spot, text } = place
  const { grid, room, rooms } = storey
  const whole = typeof at === 'string' && !spot.thing && !spot.opening && !isPair(at) && within === undefined
  const reach = within ?? 1
  const cells: Flat[] = []
  for (let k = 0; k < room.length; k++) {
    if (grid.state[k] !== cellState.floor) continue
    const here = centreOf(grid, k)
    if (whole ? room[k] === spot.room : gap(here, spot.at) <= reach && (spot.room < 0 || room[k] === spot.room)) cells.push(here)
  }
  const floor = cells.length * planCell ** 2
  const own = name ?? (whole ? text : `within ${reach} m of ${text}`)
  if (floor < settings.leastFloor)
    throw refuse(
      'target_not_seen',
      `Only ${floor.toFixed(1)} m² of floor was seen in the target "${own}", so there is no place to estimate a signal for. Film that floor, or choose another target.`,
      { target: own, nextView: 'Film that floor with the phone tipped down.' },
    )
  const stride = Math.max(1, Math.ceil(cells.length / settings.targetCells))
  return {
    name: own,
    storey,
    spot,
    reach: whole ? null : reach,
    floor,
    unseen: whole ? (rooms[spot.room]?.unseen ?? 0) : 0,
    cells: cells.filter((_, n) => n % stride === 0),
    key: `${groupOf(home, storey)}:${storey.levels[0]?.key}:${spot.room}`,
  }
}

function requireTogether(home: Home, places: { text: string; storey: Storey }[]) {
  const [first] = places
  const group = groupOf(home, first.storey)
  for (const other of places) {
    const own = groupOf(home, other.storey)
    if (own === group) continue
    const named = [home.groups[own], home.groups[group]].flatMap((g) => g.storeys.flatMap((s) => s.parts.map((p) => p.recordingId)))
    const why = home.joins.find((j) => j.apart && named.includes(j.recordingId))
    throw refuse(
      'rooms_not_joined',
      `Kumo does not know where ${other.text} is relative to ${first.text}, so nothing between them can be estimated. ${why?.apart ? `${why.name}: ${why.apart.message}` : "Record from one to the other in one go."}`,
      { nextView: why?.apart?.nextView ?? null, recording: why?.name ?? null },
    )
  }
  for (const storey of home.groups[group].storeys) {
    const doubt = doubtBetween(storey, storey.parts)
    if (!doubt) continue
    const [one, two] = doubt.pair.map((p) => p.name)
    throw refuse(
      'join_in_doubt',
      `${doubt.why}, which is more than their joins allow, so one of them is in the wrong place and so may be the walls between a router and a room. Kumo estimates no signal across that. Walk from what ${one} shows to what ${two} shows in one recording, or compare with only one of the two.`,
      { recordings: [one, two], nextView: `Walk from what ${one} shows to what ${two} shows in one recording.` },
    )
  }
  return home.groups[group].storeys
}

type Solid = { id: string; ids: string[]; faces: HomeWall[]; metres: [number, number]; seen: boolean; sure: boolean; storey: Storey }

function solidsOf(storey: Storey): Solid[] {
  const { walls } = storey
  const owner = walls.map((_, n) => n)
  const find = (n: number): number => (owner[n] === n ? n : find(owner[n]))
  const thick = new Map<number, number[]>()
  for (const [n, a] of walls.entries())
    for (const [m, b] of walls.entries()) {
      if (m <= n || dot(a.normal, b.normal) > -0.95) continue
      const at = (end: number): Flat => [b.along[0] * end + b.normal[0] * b.offset, b.along[1] * end + b.normal[1] * b.offset]
      const ends = [at(b.low.at), at(b.high.at)]
      const behind = a.offset - (dot(ends[0], a.normal) + dot(ends[1], a.normal)) / 2
      const along = ends.map((p) => dot(p, a.along))
      const both = Math.min(a.high.at, Math.max(...along)) - Math.max(a.low.at, Math.min(...along))
      if (behind < 0.02 || behind > settings.wallThickness || both < 0.2) continue
      owner[find(m)] = find(n)
      thick.set(n, [...(thick.get(n) ?? []), behind])
    }
  const groups = new Map<number, number[]>()
  for (const n of walls.keys()) groups.set(find(n), [...(groups.get(find(n)) ?? []), n])
  return [...groups.values()].map((members) => {
    const faces = members.map((n) => walls[n])
    const seen = members.flatMap((n) => thick.get(n) ?? [])
    const parts = [...new Set(faces.flatMap((f) => f.readings.map((r) => r.part)))]
    const doubt = parts.length > 1 ? Math.max(0, ...parts.map((p) => worstDoubt(p) ?? 0.05)) : 0
    return {
      id: faces[0].id,
      ids: faces.flatMap((f) => [f.id, ...f.readings.map((r) => `${r.part.name}/${r.id}`)]),
      faces,
      seen: seen.length > 0,
      sure: faces.some((f) => f.labelled),
      metres: seen.length ? [Math.max(0.05, Math.min(...seen) - 0.01 - doubt), Math.max(...seen) + 0.01 + doubt] : [0.1, 0.2],
      storey,
    }
  })
}

type Choice = { name: string; weight: number; loss: (band: Band, share: number) => number }
type Factor = { key: string; kind: 'wall' | 'door' | 'glass' | 'floor' | 'unseen'; id: string; choices: Choice[]; solid?: Solid; because?: string }
type Hit = { factor: number; at: Flat }
type Ray = { metres: number; hits: Hit[] }

const samples = 5

function materialChoice(name: string, layers: (share: number) => Layer[], weight = 1): Choice {
  const known = new Map<Band, number[]>()
  return {
    name,
    weight,
    loss: (band, share) => {
      const own = known.get(band) ?? Array.from({ length: samples }, (_, n) => bandLoss(layers(n / (samples - 1)), band))
      known.set(band, own)
      return own[Math.min(samples - 1, Math.floor(share * samples))]
    },
  }
}
const wallChoice = (material: WallMaterial, [low, high]: [number, number], weight = 1) =>
  materialChoice(material, (t) => layersOf(material, low + (high - low) * t), weight)
const nothing = (name: string, weight = 1): Choice => ({ name, weight, loss: () => 0 })
const isAbsent = ({ name }: Choice) => name.startsWith('no wall')

function tracer(storeys: Storey[], walls: NetworkRequest['walls'] = []) {
  const factors: Factor[] = []
  const byKey = new Map<string, number>()
  const factorOf = (key: string, make: () => Omit<Factor, 'key'>) => {
    const known = byKey.get(key)
    if (known !== undefined) return known
    factors.push({ key, ...make() })
    byKey.set(key, factors.length - 1)
    return factors.length - 1
  }
  const floors = storeys.map(mainFloor)
  const solids = storeys.map(solidsOf)
  for (const { id } of walls)
    if (id !== 'all' && !solids.flat().some((s) => s.ids.includes(id)))
      throw new Refusal('unknown_wall', `No wall here is called "${id}". Use an ID from the answer or draw_home, or "all".`, 'request', {
        walls: solids.flat().map((s) => s.id),
      })
  const wallFactor = (solid: Solid) =>
    factorOf(`wall ${solid.id}`, () => {
      const told = walls.find((w) => solid.ids.includes(w.id)) ?? walls.find((w) => w.id === 'all')
      const choices = (told?.is ?? unknownWall).map((m) => wallChoice(m, solid.metres))
      if (!solid.sure && !told) choices.push(nothing('no wall, such as the front of a cupboard', choices.length))
      return { kind: 'wall', id: solid.id, choices, solid, ...(told ? { because: told.because } : {}) }
    })
  const openingFactor = (opening: HomeOpening, solid: Solid) => {
    if (opening.kind === 'window')
      return factorOf(`glass ${opening.id}`, () => ({
        kind: 'glass',
        id: opening.id,
        choices: [materialChoice('glass', (t) => [{ of: 'glass', metres: 0.004 + 0.002 * t }])],
      }))
    if (opening.kind === 'opening' && opening.to - opening.from > settings.widestDoor) return -1
    return factorOf(`door ${solid.id} ${opening.other ? [opening.id, opening.other.id].sort()[0] : opening.id}`, () => ({
      kind: 'door',
      id: opening.id,
      choices: [nothing('open'), materialChoice('shut', (t) => [{ of: 'wood', metres: 0.035 + 0.01 * t }])],
    }))
  }
  const trace = (from: { at: Flat; y: number; storey: Storey }, to: { at: Flat; y: number; storey: Storey }): Ray => {
    const level = gap(from.at, to.at)
    const metres = Math.hypot(level, to.y - from.y)
    const hits: Hit[] = []
    const add = (factor: number, at: Flat) => {
      if (factor >= 0 && !hits.some((h) => h.factor === factor)) hits.push({ factor, at })
    }
    const [one, two] = [storeys.indexOf(from.storey), storeys.indexOf(to.storey)]
    for (let s = Math.min(one, two); s <= Math.max(one, two); s++) {
      const heightAt = (t: number) => from.y + (to.y - from.y) * t
      const within = (t: number) => one === two || ((s === 0 || heightAt(t) >= floors[s]) && (s === storeys.length - 1 || heightAt(t) < floors[s + 1]))
      const run: Flat = [to.at[0] - from.at[0], to.at[1] - from.at[1]]
      const spotAt = (t: number): Flat => [from.at[0] + run[0] * t, from.at[1] + run[1] * t]
      const crossed: number[] = []
      for (const solid of solids[s]) {
        let found: { t: number; opening: HomeOpening | null } | null = null
        for (const { normal, offset, along, low, high, openings } of solid.faces) {
          const slope = dot(run, normal)
          if (Math.abs(slope) < 1e-6) continue
          const t = (offset - dot(from.at, normal)) / slope
          if (t <= 0 || t >= 1 || !within(t)) continue
          const at = dot(spotAt(t), along)
          const spare = (end: typeof low) => (end.is === 'corner' ? settings.cornerSpare : 0.03)
          if (at < low.at - spare(low) || at > high.at + spare(high)) continue
          const opening = openings.find((o) => at > o.from && at < o.to) ?? null
          if (!found || (opening && !found.opening)) found = { t, opening }
        }
        if (!found) continue
        crossed.push(found.t)
        const above = heightAt(found.t) - floors[s]
        const through = found.opening && above < settings.doorTop ? found.opening : null
        add(through ? openingFactor(through, solid) : wallFactor(solid), spotAt(found.t))
      }
      const count = Math.ceil(level / settings.step)
      let unseen = 0
      let place: Flat = from.at
      for (let n = 0; n < count; n++) {
        const t = (n + 0.5) / count
        if (!within(t) || crossed.some((c) => Math.abs(c - t) * level < settings.wallThickness)) continue
        const k = cellAt(storeys[s].grid, spotAt(t))
        const state = k < 0 ? cellState.outside : storeys[s].grid.state[k]
        if (state === cellState.floor || state === cellState.covered || state === cellState.unseen) continue
        unseen += level / count
        place = spotAt(t)
      }
      if (unseen > settings.unseenRun) {
        const rooms = [from, to].map((p) => {
          const k = cellAt(p.storey.grid, p.at)
          return k < 0 ? -1 : p.storey.room[k]
        })
        add(
          factorOf(`unseen ${s} ${rooms.sort().join()}`, () => ({
            kind: 'unseen',
            id: 'space nobody saw',
            choices: [nothing('no wall there', unknownWall.length), ...unknownWall.map((m) => wallChoice(m, [0.1, 0.2]))],
          })),
          place,
        )
      }
      if (s > Math.min(one, two))
        add(
          factorOf(`floor ${s}`, () => ({
            kind: 'floor',
            id: `the floor under storey ${s + 1}`,
            choices: (['timber', 'concrete'] as const).map((name) => ({ name, weight: 1, loss: (band) => floorLoss[band][name] })),
          })),
          spotAt(0.5),
        )
    }
    return { metres, hits }
  }
  return { factors, solids: solids.flat(), trace }
}

function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, normal: () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()) }
}

type Draw = { picked: Int8Array; share: Float64Array; alike: WallMaterial | null }

function drawFactors(factors: Factor[], count: number): Draw[] {
  const { next } = random(66)
  return Array.from({ length: count }, (_, n) => {
    const alike = n % 2 ? unknownWall[Math.floor(next() * unknownWall.length)] : null
    const picked = new Int8Array(factors.length)
    const share = new Float64Array(factors.length)
    for (const [f, { choices, kind }] of factors.entries()) {
      share[f] = next()
      const total = choices.reduce((sum, c) => sum + c.weight, 0)
      let left = next() * total
      while (left >= choices[picked[f]].weight && picked[f] < choices.length - 1) left -= choices[picked[f]++].weight
      const same = alike && kind === 'wall' ? choices.findIndex((c) => c.name === alike) : -1
      if (same >= 0 && !isAbsent(choices[picked[f]])) picked[f] = same
    }
    return { picked, share, alike }
  })
}

const lossesIn = (factors: Factor[], { picked, share }: Draw, band: Band) =>
  Float64Array.from(factors, ({ choices }, f) => choices[picked[f]].loss(band, share[f]))

function quantile(values: ArrayLike<number>, at: number) {
  const sorted = Float64Array.from(values).sort()
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(at * (sorted.length - 1))))]
}

function oftenCrossed(rays: Ray[][][]) {
  const often = new Set<number>()
  for (const cells of rays.flat()) {
    const counts = new Map<number, number>()
    for (const { hits } of cells) for (const { factor } of hits) counts.set(factor, (counts.get(factor) ?? 0) + 1)
    for (const [factor, count] of counts) if (count > 0.05 * cells.length) often.add(factor)
  }
  return often
}

type Router = { name: string; place: Place; backhaul: 'cable' | 'wireless' | null; site: number }
type Layout = { name: string; routers: Router[] }
export type Cable = ReturnType<typeof cableBetween>

function cableBetween(home: Home, id: string, from: { name: string; place: Place }, to: { name: string; place: Place }, trace: ReturnType<typeof tracer>['trace'], factors: Factor[]) {
  const names = { from: from.name, to: to.name }
  const [a, b] = [from.place, to.place]
  const straight = trace({ ...a, storey: a.storey }, { ...b, storey: b.storey })
  const holes = straight.hits.map((h) => factors[h.factor]).filter((f) => f.kind === 'wall' || f.kind === 'floor')
  const drilled = holes.length
    ? {
        metres: round(gap(a.at, b.at) + a.height + b.height),
        holesIn: holes.map((f) => f.id),
        say: `Straight through instead, about ${(gap(a.at, b.at) + a.height + b.height).toFixed(1)} m would need a hole in ${list(holes.map((f) => f.id))}. What is inside is not known, and neither is whether you may drill.`,
      }
    : null
  let route: ReturnType<typeof routeBetween>
  try {
    route = routeBetween(home, a.spot, b.spot)
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return {
      id,
      ...names,
      metres: null,
      low: null,
      high: null,
      buyMetres: null,
      say: `No cable length from ${from.name} to ${to.name}. ${error.issue.message}`,
      refused: { code: error.issue.code, nextView: error.details.nextView ?? null },
      through: [],
      ...(drilled ? { drilled } : {}),
      line: null,
      storey: a.storey,
      seenBy: [] as Part[],
      partsUsed: [] as string[],
    }
  }
  const ground = (y: Storey) => mainFloor(y) + 0.02
  const up = (p: Place) => p.y + 0.02
  const [first, last] = [route.line[0], route.line[route.line.length - 1]]
  const line: XYZ[] = [
    [a.at[0], a.y, a.at[1]],
    [first[0], up(a), first[1]],
    ...route.line.map((p): XYZ => [p[0], ground(a.storey), p[1]]),
    [last[0], up(b), last[1]],
    [b.at[0], b.y, b.at[1]],
  ]
  const kept = line.filter((p, n) => !n || Math.hypot(...p.map((v, k) => v - line[n - 1][k])) > 0.005)
  const metres = kept.slice(1).reduce((sum, p, n) => sum + Math.hypot(...p.map((v, k) => v - kept[n][k])), 0)
  const more = metres - route.metres
  const [low, high] = [route.low, route.high].map((v) => (v === null ? null : round(v + more)))
  const needed = metres * (1 + settings.slack)
  const buy = routeLimits.soldMetres.find((v) => v >= needed) ?? null
  const doors = route.through.map((d) => d.id)
  const shown = (part: Part) =>
    route.legs.reduce((sum, leg) => sum + leg.metres * (leg.floorSeenIn.find((s) => s.recording === part.name)?.share ?? 0), 0) / Math.max(0.01, route.metres)
  const seenBy = a.storey.parts.filter((part) => shown(part) >= settings.shown)
  const joined = route.joinErrorMetres === null ? ' A join on the way has no stated error.' : route.joinErrorMetres > 0 ? ` Joining the recordings adds up to ${route.joinErrorMetres.toFixed(2)} m of that.` : ''
  return {
    id,
    ...names,
    metres: round(metres),
    low,
    high,
    buyMetres: buy,
    say: `${from.name} to ${to.name}: ${metres.toFixed(1)} m of cable, the shortest way over the floor${low === null || high === null ? "" : `, likely ${low.toFixed(1)} to ${high.toFixed(1)} m`}, with ${(a.height + b.height).toFixed(1)} m of it up and down.${joined} With 10% spare ${buy === null ? "no usual length is long enough" : `buy ${buy} m`}. ${doors.length ? `Round the edges of the rooms is longer. It goes through ${doors.length === 1 ? "the doorway" : "the doorways"} ${list(doors)}, so a door there must shut over it` : "It passes no doorway"}, and needs no hole.`,
    through: route.through,
    ...(route.unknown.length ? { floorNotSeen: route.unknown } : {}),
    ...(drilled ? { drilled } : {}),
    line: kept,
    storey: a.storey,
    seenBy,
    partsUsed: [...new Set(route.legs.flatMap((l) => l.floorSeenIn.map((s) => s.recording)))],
  }
}

export function intoRecording(part: Part, line: XYZ[]): XYZ[] {
  return line.map((p) => (apply(part.into, p[0], p[1], p[2]) as XYZ).map((v) => round(v, 4)) as XYZ)
}

const layoutSize = { width: 0.22, height: 0.05, depth: 0.15 }

function proposalsOf(layouts: { name: string; routers: Router[]; cables: Cable[] }[], entry: Place | null) {
  const shows = (part: Part, place: Place) => {
    if (!place.storey.parts.includes(part)) return false
    const [x, , z] = apply(part.into, place.at[0], place.y, place.at[1])
    const { grid } = part.source.plan
    const k = cellAt(grid, [x, z])
    return k >= 0 && [cellState.floor, cellState.covered, cellState.unseen].includes(grid.state[k])
  }
  const documents = new Map<Part, { name: string; equipment: unknown[]; points: unknown[]; paths: unknown[] }[]>()
  const notShown: string[] = []
  for (const { name, routers, cables } of layouts) {
    const parts = [...new Set(routers.flatMap((r) => r.place.storey.parts))]
    const left = new Set(routers)
    while (left.size) {
      const worth = (part: Part) => [...left].filter((r) => shows(part, r.place)).length * 10 + cables.filter((c) => c.seenBy.includes(part)).length
      const part = parts.reduce<Part | undefined>((best, p) => (!best || worth(p) > worth(best) ? p : best), undefined)
      const mine = part ? [...left].filter((r) => shows(part, r.place)) : []
      if (!part || !mine.length) {
        for (const r of left) notShown.push(`${r.name} of "${name}"`)
        break
      }
      const at = (p: XYZ) => intoRecording(part, [p])[0]
      const own = cables.filter((c) => c.line && c.seenBy.includes(part))
      const boxes = routers.filter((r) => mine.includes(r) || shows(part, r.place))
      documents.set(part, [
        ...(documents.get(part) ?? []),
        {
          name,
          equipment: boxes.map((r) => ({
            id: `router-${routers.indexOf(r) + 1}`,
            name: r.name,
            kind: 'wifi router',
            ...layoutSize,
            dimensionsFrom: 'assumed',
            anchor: 'bottom',
            position: at([r.place.at[0], r.place.y, r.place.at[1]]),
            yawDegrees: 0,
          })),
          points: entry && shows(part, entry) ? [{ id: 'entry', label: 'Network entry', at: at([entry.at[0], entry.y, entry.at[1]]) }] : [],
          paths: own.map((c) => ({ id: c.id, name: `Cable, ${c.from} to ${c.to}`, kind: 'network cable', vertices: intoRecording(part, c.line as XYZ[]) })),
        },
      ])
      for (const r of boxes) left.delete(r)
    }
  }
  return {
    documents: [...documents].map(([part, alternatives]) => ({ recording: part.name, recordingId: part.recordingId, alternatives })),
    notShown,
  }
}

export type CoverageMap = { storey: Storey; layout: number; step: number; cells: { at: Flat; dbm: number }[] }

export function compareNetworks(home: Home, request: NetworkRequest) {
  const { equipment, given: ownEquipment, ...same } = sameAcross(request)
  const { band, powerDbm, antennaDbi } = equipment
  const gigahertz = middle(band)
  const power = powerDbm + antennaDbi
  const enough = request.enoughDbm ?? -67
  const receiver = request.receiverHeight ?? 1
  const find = placesIn(home, [
    ...same.targets.map((t) => (typeof t === 'string' ? t : t.at)),
    ...request.layouts.flatMap((l) => l.routers.map((r) => r.at)),
    ...(same.entry ? [same.entry.at] : []),
  ])
  const targets = same.targets.map((t) => targetOf(home, find, t))
  if (new Set(targets.map((t) => t.name)).size < targets.length) throw bad('Two targets have the same name. Name each area once.')
  const entry = same.entry ? requireSeen(find(same.entry.at, same.entry.height), 'The internet entry') : null
  const sites: Place[] = []
  const layouts: Layout[] = request.layouts.map(({ name, routers }) => ({
    name: name.trim(),
    routers: routers.map((router, n) => {
      const place = requireSeen(find(router.at, router.height), `The router in "${name.trim()}"`)
      const near = sites.findIndex((s) => s.storey === place.storey && gap(s.at, place.at) < 0.05 && Math.abs(s.y - place.y) < 0.05)
      if (near < 0) sites.push(place)
      return { name: router.name?.trim() || `router ${n + 1}`, place, backhaul: n ? (router.backhaul ?? 'cable') : null, site: near < 0 ? sites.length - 1 : near }
    }),
  }))
  const storeys = requireTogether(home, [
    ...targets.map((t) => ({ text: t.name, storey: t.storey })),
    ...sites,
    ...(entry ? [entry] : []),
  ])
  const used = new Set([...targets.map((t) => t.spot), ...sites.map((s) => s.spot)].flatMap((s) => (s.shownBy ? [s.shownBy] : [])))
  const unchecked = used.size > 1 ? [...used].filter((part) => worstDoubt(part) === null).map((p) => p.name) : []
  const { factors, solids, trace } = tracer(storeys, request.walls)
  const phone = (storey: Storey, at: Flat, height = receiver) => ({ at, storey, y: mainFloor(storey) + height })
  const rays = targets.map(({ storey, cells }) => sites.map((site) => cells.map((at) => trace(site, phone(storey, at)))))
  const links = layouts.map(({ routers }) =>
    routers.map((r) => (r.backhaul === 'wireless' ? trace(routers[0].place, r.place) : null)),
  )
  const cables = layouts.map(({ routers }) => {
    const out: Cable[] = []
    const [first, ...others] = routers
    if (entry && !(gap(entry.at, first.place.at) < settings.sameSpot && entry.storey === first.place.storey))
      out.push(cableBetween(home, 'cable-1', { name: 'internet entry', place: entry }, first, trace, factors))
    for (const [n, other] of others.entries())
      if (other.backhaul === 'cable') out.push(cableBetween(home, `cable-${n + 2}`, first, other, trace, factors))
    return out
  })
  const readings = (request.readings ?? []).map((given) => {
    const at = requireSeen(find(given.at, given.height ?? receiver), 'The reading')
    const router = requireSeen(find(given.router, given.routerHeight), 'The router that was read')
    requireTogether(home, [sites[0], at, router])
    return { given, at, router, ray: trace(router, at) }
  })

  const maps = mapsOf(storeys, layouts, sites, links, trace, factors, { band, power, receiver, antennaDbi })

  const draws = drawFactors(factors, settings.trials)
  const noise = random(1238)
  const scores = layouts.map(() => new Float64Array(draws.length))
  const byTarget = layouts.map(() => targets.map(() => new Float64Array(draws.length)))
  const linkLevels = layouts.map(({ routers }) => routers.map(() => new Float64Array(draws.length)))
  const base = rays.map((bySite) => bySite.map((cells) => Float64Array.from(cells, (ray) => power - openLoss(ray.metres, gigahertz))))
  const sigma = (ray: Ray) => (ray.hits.length ? office.behind.sigma : office.open.sigma)
  const through = (ray: Ray, losses: Float64Array) => ray.hits.reduce((sum, h) => sum + losses[h.factor], 0)
  const roomKeys = [...new Set(targets.map((t) => t.key))]
  for (const [d, draw] of draws.entries()) {
    const losses = lossesIn(factors, draw, band)
    const errors = roomKeys.map(() => sites.map(() => noise.normal()))
    const linkErrors = new Map<string, number>()
    const levels = rays.map((bySite, t) =>
      bySite.map((cells, s) => {
        const error = errors[roomKeys.indexOf(targets[t].key)][s]
        return Float64Array.from(cells, (ray, c) => base[t][s][c] - through(ray, losses) + error * sigma(ray))
      }),
    )
    for (const [l, { routers }] of layouts.entries()) {
      const caps = routers.map((r, n) => {
        const ray = links[l][n]
        if (!ray) return Infinity
        const key = [routers[0].site, r.site].sort().join()
        const error = linkErrors.get(key) ?? noise.normal()
        linkErrors.set(key, error)
        const level = power + antennaDbi - openLoss(ray.metres, gigahertz) - through(ray, losses) + error * sigma(ray)
        linkLevels[l][n][d] = level
        return level
      })
      let weakest = Infinity
      for (const t of targets.keys()) {
        const best = Float64Array.from(targets[t].cells, (_, c) =>
          routers.reduce((most, r, n) => Math.max(most, Math.min(caps[n], levels[t][r.site][c])), -Infinity),
        )
        const level = quantile(best, 0.1)
        byTarget[l][t][d] = level
        weakest = Math.min(weakest, level)
      }
      scores[l][d] = weakest
    }
  }

  const general = layouts.map(({ routers }) =>
    Math.min(
      ...targets.map((_, t) =>
        quantile(
          rays[t][0].map((_, c) =>
            Math.max(...routers.map((r) => power - generalLoss(rays[t][r.site][c].metres, gigahertz, !rays[t][r.site][c].hits.length))),
          ),
          0.1,
        ),
      ),
    ),
  )
  const compared = readings.length
    ? { ...compareReadings(readings, factors, draws, power), rankLayouts: rankByReadings(readings, layouts, targets, sites, band) }
    : null
  const ranking = rank(layouts, scores, factors, draws, rays, general, band, compared, solids, unchecked)
  const often = oftenCrossed(rays)
  const met = factors.filter((_, f) => often.has(f))
  const undecided = met.filter((f) => f.kind === 'wall' && f.choices.length > 1)
  const share = (values: Float64Array, test: (v: number) => boolean) => values.reduce((n, v) => n + Number(test(v)), 0) / values.length
  const described = layouts.map(({ name, routers }, l) => ({
    name,
    routers: routers.map((r, n) => {
      const link = links[l][n]
      const level = link ? { dbm: heard(quantile(linkLevels[l][n], 0.5)), low: heard(quantile(linkLevels[l][n], 0.05)), high: heard(quantile(linkLevels[l][n], 0.95)) } : null
      return {
        name: r.name,
        at: flat(r.place.at),
        height: round(r.place.height),
        ...(r.place.thing ? { on: r.place.thing } : {}),
        ...(r.place.given ? {} : { heightAssumed: true }),
        seenIn: r.place.spot.shownBy?.name ?? null,
        ...(r.backhaul ? { backhaul: r.backhaul } : {}),
        ...(level
          ? {
              link: {
                ...level,
                say: `The wireless link from ${routers[0].name} to ${r.name} is estimated at ${dbm(level.dbm)}, likely ${level.low} to ${level.high}. A phone on ${r.name} is counted as no better served than that link.`,
              },
            }
          : {}),
      }
    }),
    cables: cables[l].map(({ line: _, storey: __, seenBy: ___, ...cable }) => cable),
    cableMetres: cables[l].some((c) => c.metres === null) ? null : round(cables[l].reduce((sum, c) => sum + (c.metres ?? 0), 0)),
    targets: targets.map((target, t) => {
      const values = byTarget[l][t]
      const [mid, low, high] = [0.5, 0.05, 0.95].map((q) => heard(quantile(values, q)))
      const reaches = share(values, (v) => v >= enough)
      return {
        target: target.name,
        estimatedDbm: mid,
        low,
        high,
        enoughIn: round(reaches),
        say: `${target.name}: estimated ${dbm(mid)} or better over 90% of the floor seen, likely ${low} to ${high}. It is estimated to reach ${enough} dBm in ${hundred(reaches)} trials.`,
      }
    }),
    enoughIn: round(share(scores[l], (v) => v >= enough)),
  }))
  const missing = [
    ...(entry
      ? same.entry?.known === 'seen' || same.entry?.known === 'told'
        ? []
        : [{ code: 'entry_assumed', message: 'Where the internet comes in is assumed. Check it before buying cable.' }]
      : [{ code: 'no_entry', message: 'Where the internet comes in is not known, so the cable to the first router has no length. Ask.' }]),
    { code: 'power', message: 'No scan names a power socket. Check that there is one at every router.' },
    ...(undecided.length
      ? [{ code: 'wall_materials', message: `What these walls are made of cannot be seen in a scan: ${list(undecided.slice(0, 8).map((f) => f.id))}${undecided.length > 8 ? " and others" : ""}. Each was tried as ${list(unknownWall)}.` }]
      : []),
    { code: 'inside_walls', message: 'Pipes, wires and metal inside walls are not known.' },
    ...(cables.flat().some((c) => 'drilled' in c) ? [{ code: 'permission', message: 'Whether you may drill is not known.' }] : []),
    ...targets.filter((t) => t.unseen >= 0.5).map((t) => ({ code: 'floor_not_seen', message: `About ${t.unseen.toFixed(1)} m² of floor in ${t.name} was never seen and is not in the estimate.` })),
    ...(met.some((f) => f.kind === 'unseen') ? [{ code: 'path_not_seen', message: 'Some of the signal would pass through space nobody recorded. A wall was tried there in half of the trials.' }] : []),
    ...(met.some((f) => f.kind === 'floor') ? [{ code: 'floor_between', message: 'What the floor between storeys is made of is not known. It was tried as timber and as concrete.' }] : []),
  ]
  const doubts = storeys.flatMap((s) => (s.parts.length > 1 ? s.parts.map((part) => ({ part, doubt: worstDoubt(part) })) : [])).filter(({ doubt }) => doubt === null || doubt > 0)
  const joins = doubts.map(({ part, doubt }) => ({
    recording: part.name,
    say: doubt === null ? `${part.name} is joined with an unknown error, so walls and places from it may be off.` : `${part.name} is joined to within ${Math.max(0.01, doubt).toFixed(2)} m.`,
  }))
  const allEnough = described.every((l) => l.enoughIn >= settings.needed)
  const say = [
    ...ranking.say,
    ...(request.walls ?? []).map((w) => `${w.id === 'all' ? 'Every wall' : w.id} was taken as ${list(w.is).replace(' and ', ' or ')}, because: ${w.because.trim().replace(/\.$/, '')}.`),
    ...(allEnough && layouts.length > 1 && compared?.verdict !== 'contradicts'
      ? [`Every layout is estimated to give at least ${enough} dBm in every target in at least 9 of 10 trials, so cable, power and looks may matter more.`]
      : []),
    ...(compared ? [...compared.say, compared.rankLayouts.say] : []),
    'All coverage here is estimated. Nothing about it was measured.',
  ]
  return {
    result: {
      kind: 'network' as const,
      basis: 'estimated' as const,
      say,
      ranking: { ...ranking, say: undefined },
      layouts: described,
      missing,
      ...(compared ? { readings: { ...compared, say: undefined } } : { readings: { count: 0, say: 'No readings were given, so nothing here was checked against a real signal and the layouts cannot be ranked by one.' } }),
      ...(joins.length ? { joins } : {}),
      assumptions: {
        equipment: { ...equipment, from: Object.fromEntries((['band', 'powerDbm', 'antennaDbi'] as const).map((k) => [k, k in ownEquipment ? 'given' : 'assumed'])), antenna: 'the same in every direction' },
        phone: `Held ${receiver} m above the floor, facing any way, with nobody in between`,
        enoughDbm: enough,
        enoughFrom: request.enoughDbm === undefined ? 'Cisco plans voice calls for -67 dBm, https://www.cisco.com/en/US/docs/solutions/Enterprise/Mobility/emob30dg/Voice.html' : 'given',
        doors: 'Every doorway up to 1.2 m wide was tried open and with a shut 4 cm wooden door',
        walls: met
          .filter((f) => f.kind === 'wall')
          .map((f) => ({
            id: f.id,
            thickness: f.solid?.seen ? `${((f.solid.metres[0] + f.solid.metres[1]) / 2).toFixed(2)} m seen` : '0.1 to 0.2 m assumed, one face seen',
            triedAs: f.choices.map((c) => ({ is: c.name, estimatedLossDb: Math.round(c.loss(band, 0.5)) })),
            ...(f.because ? { because: f.because } : {}),
          })),
        trials: `${settings.trials}. In half, every unknown wall is of one material. In the others each has its own. One error is drawn for each router place and room`,
      },
      model: networkModel,
    },
    maps,
    drawn: {
      deciding: solids.find((s) => 'decidedBy' in ranking && s.id === ranking.decidedBy?.id)?.storey ?? null,
      layouts: layouts.map((l, n) => ({ ...l, cables: cables[n] })),
      entry,
      targets,
      storeys,
      readings: readings.map(({ given, at }, n) => ({ at, dbm: given.dbm, synthetic: !!given.synthetic, estimated: compared?.points[n].estimatedDbm ?? null })),
    },
    proposals: proposalsOf(layouts.map((l, n) => ({ ...l, cables: cables[n] })), entry),
  }
}
export type Networks = ReturnType<typeof compareNetworks>

function mapsOf(
  storeys: Storey[],
  layouts: Layout[],
  sites: Place[],
  links: (Ray | null)[][],
  trace: ReturnType<typeof tracer>['trace'],
  factors: Factor[],
  { band, power, receiver, antennaDbi }: { band: Band; power: number; receiver: number; antennaDbi: number },
): CoverageMap[] {
  const every = Math.round(settings.step / planCell)
  const spots = storeys.map(({ grid }) => {
    const out: Flat[] = []
    for (let j = 0; j + every <= grid.rows; j += every)
      for (let i = 0; i + every <= grid.columns; i += every) {
        let seen = 0
        for (let v = 0; v < every; v++) for (let u = 0; u < every; u++) seen += Number(grid.state[(j + v) * grid.columns + i + u] === cellState.floor)
        if (seen) out.push([grid.x + (i + every / 2) * planCell, grid.z + (j + every / 2) * planCell])
      }
    return out
  })
  const rays = spots.map((cells, s) =>
    sites.map((site) => cells.map((at) => trace(site, { at, storey: storeys[s], y: mainFloor(storeys[s]) + receiver }))),
  )
  const draws = drawFactors(factors, settings.mapDraws).map((draw) => lossesIn(factors, draw, band))
  const gigahertz = middle(band)
  const level = (ray: Ray, losses: Float64Array) => power - openLoss(ray.metres, gigahertz) - ray.hits.reduce((sum, h) => sum + losses[h.factor], 0)
  return layouts.flatMap(({ routers }, l) => {
    const caps = draws.map((losses) => routers.map((_, n) => { const ray = links[l][n]; return ray ? level(ray, losses) + antennaDbi : Infinity }))
    return storeys.map((storey, s) => ({
      storey,
      layout: l,
      step: settings.step,
      cells: spots[s].map((at, c) => ({
        at,
        dbm: quantile(
          draws.map((losses, d) => routers.reduce((most, r, n) => Math.max(most, Math.min(caps[d][n], level(rays[s][r.site][c], losses))), -Infinity)),
          0.5,
        ),
      })),
    }))
  })
}

type Reading = { given: ReadingInput; at: Place; router: Place; ray: Ray }

function compareReadings(readings: Reading[], factors: Factor[], draws: Draw[], power: number) {
  const noise = random(2040)
  const byBand = new Map<Band, Float64Array[]>()
  const points = readings.map(({ given, at, router, ray }) => {
    const losses = byBand.get(given.band) ?? draws.map((draw) => lossesIn(factors, draw, given.band))
    byBand.set(given.band, losses)
    const { sigma } = ray.hits.length ? office.behind : office.open
    const clear = power - openLoss(ray.metres, middle(given.band))
    const values = Float64Array.from(losses, (own) => clear - ray.hits.reduce((sum, h) => sum + own[h.factor], 0) + noise.normal() * sigma)
    const [low, estimated, high] = [0.05, 0.5, 0.95].map((q) => Math.round(quantile(values, q)))
    const residual = round(given.dbm - estimated, 1)
    const behind = ray.hits.map((h) => factors[h.factor].id)
    return {
      given,
      at: flat(at.at),
      router: flat(router.at),
      estimatedDbm: estimated,
      low,
      high,
      residual,
      inside: given.dbm >= low && given.dbm <= high,
      ...(behind.length ? { behind } : {}),
      say: `Measured ${given.dbm} dBm at ${flat(at.at).join(", ")}, estimated ${estimated} (likely ${low} to ${high}): ${residual > 0 ? "+" : ""}${residual} dB.`,
    }
  })
  const spots: Flat[] = []
  for (const { at } of readings) if (!spots.some((s) => gap(s, at.at) < settings.sameSpot)) spots.push(at.at)
  const offset = points.reduce((sum, p) => sum + p.residual, 0) / points.length
  const outside = (shift: number) => points.filter((p) => p.given.dbm - shift < p.low || p.given.dbm - shift > p.high).length
  const many = (count: number) => count >= 2 && count > points.length / 4
  const verdict = spots.length < 3 ? 'too_few' : !many(outside(0)) ? 'fits' : many(outside(offset)) ? 'contradicts' : 'offset'
  const synthetic = points.filter((p) => p.given.synthetic).length
  const what = synthetic === points.length ? 'synthetic reading' : 'reading'
  const count = `${points.length} ${what}${points.length === 1 ? "" : "s"}`
  const worst = points.reduce((a, b) => (Math.abs(b.residual) > Math.abs(a.residual) ? b : a))
  const average = `${Math.abs(offset).toFixed(0)} dB ${offset < 0 ? "weaker" : "stronger"} than estimated on average`
  const says = {
    too_few: `${count} at ${spots.length} place${spots.length === 1 ? "" : "s"} cannot confirm or contradict the estimated coverage. Take readings in at least 3 places.`,
    fits: `${count}: ${points.length - outside(0)} lie inside the estimated range, ${average}. They fit the estimated coverage at those places and say nothing about others.`,
    offset: `${count} are ${average}, by about the same everywhere. That points to another router power or phone than assumed, and leaves the estimated order as it was.`,
    contradicts: `${count} contradict the estimated coverage: ${outside(0)} lie outside its range, the worst by ${Math.abs(worst.residual)} dB${worst.behind ? ` behind ${list(worst.behind)}` : ""}. Something here is not as assumed, so Kumo does not rank these layouts.`,
  }
  return { count: points.length, places: spots.length, synthetic, verdict: verdict as keyof typeof says, averageResidualDb: round(offset, 1), outside: outside(0), points, say: [says[verdict as keyof typeof says]] }
}

function rankByReadings(readings: Reading[], layouts: Layout[], targets: Target[], sites: Place[], band: Band) {
  const each = 3
  const measured: { layout: string; measuredDbm: number }[] = []
  for (const { name, routers } of layouts) {
    let weakest = Infinity
    for (const target of targets) {
      let best = -Infinity
      for (const router of routers) {
        const site = sites[router.site]
        const own = readings.filter(
          ({ given, at, router: heard }) =>
            given.band === band &&
            heard.storey === site.storey &&
            gap(heard.at, site.at) < settings.sameSpot &&
            at.storey === target.storey &&
            target.cells.some((c) => gap(c, at.at) < 0.3),
        )
        if (own.length < each)
          return {
            possible: false as const,
            say: `The layouts cannot be ranked by readings. That needs ${each} in every target from every router place, and there ${own.length === 1 ? "is" : "are"} ${own.length} in ${target.name} from where "${name}" has ${router.name}.`,
          }
        best = Math.max(best, quantile(own.map((r) => r.given.dbm), 0.5))
      }
      weakest = Math.min(weakest, best)
    }
    measured.push({ layout: name, measuredDbm: weakest })
  }
  const order = [...measured].sort((a, b) => b.measuredDbm - a.measuredDbm)
  const synthetic = readings.some((r) => r.given.synthetic) ? ' These include synthetic readings, which prove nothing about a real home.' : ''
  return {
    possible: true as const,
    measured,
    say: `In the readings, the weakest target is at ${order.map((m) => `${m.measuredDbm} dBm for "${m.layout}"`).join(" and ")}, at those times, with that phone.${synthetic}`,
  }
}

function rank(
  layouts: Layout[],
  scores: Float64Array[],
  factors: Factor[],
  draws: Draw[],
  rays: Ray[][][],
  general: number[],
  band: Band,
  readings: ReturnType<typeof compareReadings> | null,
  solids: Solid[],
  unchecked: string[],
) {
  const names = layouts.map((l) => `"${l.name}"`)
  if (layouts.length < 2)
    return { result: 'one_layout' as const, best: null, say: ['Only one layout was given, so there is nothing to rank.'] }
  const winners = draws.map((_, d) => {
    const best = Math.max(...scores.map((s) => s[d]))
    const at = scores.flatMap((s, l) => (best - s[d] < 1e-9 ? [l] : []))
    return at.length === 1 ? at[0] : -1
  })
  const sharesOf = (test: (draw: Draw) => boolean) => {
    const own = winners.filter((_, d) => test(draws[d]))
    return layouts.map((_, l) => own.filter((w) => w === l).length / Math.max(1, own.length))
  }
  const wins = sharesOf(() => true)
  const best = wins.indexOf(Math.max(...wins))
  const rival = wins.reduce((r, w, l) => (l !== best && (r < 0 || w > wins[r]) ? l : r), -1)
  const lead = quantile(scores[best].map((v, d) => v - scores[rival][d]), 0.5)
  const crossed = oftenCrossed(rays)
  const tests = factors.flatMap((factor, f) =>
    factor.choices.length > 1 && crossed.has(f)
      ? [{ factor, held: factor.choices.map(({ name }, c) => ({ is: name, wins: sharesOf((draw) => (factor.kind !== 'wall' || !draw.alike) && draw.picked[f] === c) })) }]
      : [],
  )
  const alike = factors.some((f) => f.kind === 'wall' && f.choices.length > 1)
    ? unknownWall.map((is) => ({ is, wins: sharesOf((draw) => draw.alike === is) }))
    : []
  const least = (held: { wins: number[] }[]) => Math.min(...held.map((h) => h.wins[best]))
  const most = (held: { wins: number[] }[]) => Math.max(...held.map((h) => h.wins[best]))
  const turns = tests.sort((a, b) => most(b.held) - least(b.held) - (most(a.held) - least(a.held)))
  const [top] = turns
  const floor = Math.min(1, ...tests.map((t) => least(t.held)), ...(alike.length ? [least(alike)] : []))
  const agrees = general[best] >= Math.max(...general) - 0.5
  const open = tests.some((t) => t.factor.kind === 'wall')
  const close = Math.abs(lead) < settings.alike
  const settled = wins[best] >= settings.needed && floor >= settings.held && !close && (agrees || !open)
  const contradicted = readings?.verdict === 'contradicts'
  const ranked = settled && !contradicted && !unchecked.length
  const spread = top ? most(top.held) - least(top.held) : 0
  const leaderOf = (shares: number[]) => shares.indexOf(Math.max(...shares))
  const leaders = (least: number) => new Set(top?.held.filter((h) => Math.max(...h.wins) >= least).map((h) => leaderOf(h.wins)))
  const flips = spread >= 0.15 && leaders(settings.leans).size > 1
  const matters = spread >= 0.15 && leaders(settings.held).size > 0
  const decides = top && (flips || matters) ? top : null
  const told = (held: { is: string; wins: number[] }[]) =>
    list(held.map(({ is, wins: own }) => `${is}: ${names[leaderOf(own)]} in ${hundred(Math.max(...own))}`))
  const settle = ranked
    ? null
    : contradicted
      ? {
          look: null,
          measureAt: null,
          say: 'To settle it, check the power, band and place of the router that was read, and what stands between it and the readings that differ most. Then read again.',
        }
      : unchecked.length
        ? {
            look: null,
            measureAt: null,
            say: `To settle it, let Kumo work out where ${list(unchecked)} ${unchecked.length > 1 ? 'go' : 'goes'} with ./kumo places align PLACE RECORDING --to RECORDING --save, then compare again.`,
          }
        : howToSettle(layouts, decides?.factor ?? null, [best, rival], band, solids)
  const ties = 1 - wins.reduce((sum, w) => sum + w, 0)
  const percent = [...wins.map((w, l) => `${names[l]} ${hundred(w)}`), ...(ties >= 0.02 ? [`no difference in ${Math.round(ties * 100)}`] : [])]
  const varied = `trials that vary ${open ? 'the walls, ' : ''}the doors and the error of the method`
  const settledBut = wins[best] >= settings.needed && floor >= settings.held
  const reason = ranked ? null : contradicted ? 'readings_contradict' : unchecked.length ? 'join_unknown' : flips ? 'walls_decide' : matters && !settledBut ? 'walls_matter' : wins[best] >= settings.needed && floor >= settings.held && !close ? 'methods_differ' : 'too_close'
  const why = {
    readings_contradict: 'The readings contradict the estimate.',
    join_unknown: `${list(unchecked)} ${unchecked.length > 1 ? 'are' : 'is'} joined with an unknown error, so the walls and places all of this rests on may be off by any amount.`,
    walls_decide: decides ? `It turns on ${nameOf(decides.factor)}. Estimated by what it is: ${told(decides.held)}.` : '',
    walls_matter: decides ? `It depends most on ${nameOf(decides.factor)}. Estimated by what it is: ${told(decides.held)}.` : '',
    methods_differ: `The general office formula of ITU-R P.1238, which does not count walls, puts ${names[general.indexOf(Math.max(...general))]} first by estimated signal.`,
    too_close: `The estimated difference between the best two, about ${Math.abs(lead).toFixed(0)} dB, is too small for a method that is often 4 to 5 dB out. Treat them as equal in estimated coverage until someone has measured.`,
  }
  return {
    result: ranked ? ('ranked' as const) : ('cannot_rank' as const),
    best: ranked ? layouts[best].name : null,
    ...(reason ? { reason } : {}),
    wins: layouts.map((l, n) => ({ layout: l.name, share: round(wins[n]) })),
    leadDb: round(lead, 0),
    leastWins: round(floor),
    ...(decides
      ? { decidedBy: { id: decides.factor.id, kind: decides.factor.kind, changesOrder: flips, estimatedWins: decides.held.map(({ is, wins: own }) => ({ is, wins: own.map((w) => round(w)) })) } }
      : {}),
    ...(alike.length ? { everyWall: alike.map(({ is, wins: own }) => ({ is, wins: own.map((w) => round(w)) })) } : {}),
    generalFormula: { estimatedDbm: general.map((v) => Math.round(v)), agrees },
    ...(settle ? { settle } : {}),
    say: ranked
      ? [
          `${names[best]} has the better estimated coverage. It comes out ahead in ${hundred(wins[best])} ${varied}, ${open ? 'and stays ahead whatever any one wall is made of' : 'with the walls as given'}. Its weakest target is estimated about ${lead.toFixed(0)} dB better.`,
        ]
      : contradicted
        ? ['Kumo cannot rank these layouts by estimated coverage, because the readings contradict the estimate.', ...(settle ? [settle.say] : [])]
        : [`Kumo cannot rank these layouts by estimated coverage. Ahead in ${varied}: ${list(percent)}.`, why[reason as keyof typeof why], ...(settle ? [settle.say] : [])],
  }
}

const nameOf = (factor: Factor) => (factor.solid ? nameWall(factor.solid) : factor.kind === 'door' ? `the doorway ${factor.id}` : factor.id)

function howToSettle(layouts: Layout[], factor: Factor | null, pair: number[], band: Band, solids: Solid[]) {
  const solid = factor?.solid ? solids.find((s) => s.id === factor.id) : undefined
  const sides = solid ? besideWall(solid) : null
  if (factor && sides) {
    const drops = factor.choices.filter((c) => !isAbsent(c)).map((c) => ({ is: c.name, estimatedDropDb: Math.round(c.loss(band, 0.5)) }))
    return {
      look: `Look at ${factor.id} or knock on it: plasterboard sounds hollow, brick and concrete do not. Then compare again with walls.`,
      measureAt: sides.map(flat),
      drops,
      say: `To narrow it down, look at or knock on ${nameOf(factor)}. Or put a router on one side and read the signal at A (${flat(sides[0]).join(", ")}) and B (${flat(sides[1]).join(", ")}), either side of it. Beyond the change with distance, the estimated drop from one to the other is ${list(drops.map((d) => `${d.estimatedDropDb} dB for ${d.is}`))}. One reading can be 5 dB out, so take several.`,
    }
  }
  const places = pair.map((l) => `"${layouts[l].name}"`)
  return {
    look: null,
    measureAt: null,
    say: `To settle it, try both: put the routers where ${places.join(" and then where ")} has them, and take 3 or more readings in each target with the same phone.`,
  }
}

function nameWall(solid: Solid) {
  const sides = besideWall(solid)
  const rooms = (sides ?? []).flatMap((p) => {
    const n = solid.storey.room[cellAt(solid.storey.grid, p)]
    return n >= 0 ? [`Room ${solid.storey.rooms[n].number}`] : []
  })
  return new Set(rooms).size === 2 ? `the wall between ${rooms.join(" and ")} (${solid.id})` : `the wall ${solid.id}`
}

function besideWall(solid: Solid): [Flat, Flat] | null {
  const { grid } = solid.storey
  const [face] = solid.faces
  const seen = (p: Flat) => {
    const k = cellAt(grid, p)
    return k >= 0 && grid.state[k] === cellState.floor
  }
  const length = face.high.at - face.low.at
  for (let n = 0; n <= 20; n++) {
    const at = (face.low.at + face.high.at) / 2 + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * (length / 21)
    if (face.openings.some((o) => at > o.from - 0.4 && at < o.to + 0.4)) continue
    const on = (away: number): Flat => [
      face.along[0] * at + face.normal[0] * (face.offset + away),
      face.along[1] * at + face.normal[1] * (face.offset + away),
    ]
    const both: [Flat, Flat] = [on(0.5), on(-0.5 - (solid.metres[0] + solid.metres[1]) / 2)]
    if (both.every(seen)) return both
  }
  return null
}
