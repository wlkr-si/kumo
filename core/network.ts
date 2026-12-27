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
  wallEvidenceAt,
  wallPieces,
  worstDoubt,
} from './home.ts'
import { selectInPlace } from './order.ts'
import { cellState, centreOf, type Flat, planCell } from './plan.ts'
import { Refusal } from './recording.ts'
import { placementLinks } from './relative.ts'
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
  onWall: 0.03,
  firmJoin: 0.03,
  faintest: -90,
  needed: 0.9,
  held: 0.8,
  leans: 0.55,
  alike: 3,
  tie: 1,
  sharedOver: 6,
  shifts: 25,
  edges: 16,
  crossing: 0.2,
  steady: 8,
  leastUnseen: 0.2,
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
  floors:
    'ITU-R P.1238-13: 20 dB, give or take 3, for reinforced concrete with a suspended ceiling, measured at 5.2 GHz and meant for models that count floors one by one. It gives none of that kind for timber or for 2.4 GHz, so timber takes the house value of table 5, 5 to 7 dB, and concrete at 2.4 GHz runs from the apartment value there, 10 dB, to 20. 6 GHz takes the values of 5 GHz',
  error: 'ITU-R P.1238-13 table 2, office: 3.68 dB in the open and 5.01 dB behind something. It gives none for homes. Routers near each other share it, over the 6 m of 3GPP TR 38.901 table 7.5-6 for indoor offices',
  sources: [
    'https://www.itu.int/rec/R-REC-P.1238-13-202509-I/en',
    'https://www.itu.int/rec/R-REC-P.2040-4-202509-I/en',
    'https://www.etsi.org/deliver/etsi_TR/138900_138999/138901/14.00.00_60/tr_138901v140000p.pdf',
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
export const floorMaterials = ['timber', 'concrete'] as const
export type FloorMaterial = (typeof floorMaterials)[number]
const floorLoss: Record<Band, Record<FloorMaterial, [number, number]>> = {
  '2.4': { timber: [5, 5], concrete: [10, 20] },
  '5': { timber: [7, 7], concrete: [17, 23] },
  '6': { timber: [7, 7], concrete: [17, 23] },
}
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
  floors?: { is: FloorMaterial[]; because: string }
  readings?: ReadingInput[]
  enoughDbm?: number
  receiverHeight?: number
}

type Spot = Parameters<typeof routeBetween>[1]
export type Place = {
  text: string
  spot: Spot
  storey: Storey
  at: Flat
  height: number
  y: number
  given: boolean
  thing: string | null
  part: Part | null
}
type Target = {
  name: string
  storey: Storey
  cells: Flat[]
  parts: (Part | null)[]
  requestedRecordingId: string | null
  floor: number
  unseen: number
  spot: Spot
  key: string
  reach: number | null
}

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
  onlyFields(value, [...shared, 'layouts', 'walls', 'floors', 'readings', 'enoughDbm', 'receiverHeight'], 'The comparison')
  checkShared(value, 'the comparison')
  checkNumber(value.enoughDbm, 'enoughDbm', -90, -30)
  checkNumber(value.receiverHeight, 'receiverHeight', 0, 2.5)
  const { layouts, walls, floors, readings } = value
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
  if (floors !== undefined) {
    onlyFields(floors, ['is', 'because'], 'Floors')
    const { is, because } = floors
    if (!Array.isArray(is) || !is.length || !is.every((m) => floorMaterials.includes(m)))
      throw bad(`Give floors is as a list of ${floorMaterials.join(', ')}.`)
    if (typeof because !== 'string' || !because.trim()) throw bad('Say in because how anyone knows what the floors are made of.')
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

const inOrder = (value: unknown): string =>
  isRecord(value)
    ? `{${Object.keys(value).sort().map((k) => `${k}:${inOrder(value[k])}`).join()}}`
    : Array.isArray(value)
      ? `[${value.map(inOrder).join()}]`
      : JSON.stringify(value)

function sameAcross(request: NetworkRequest) {
  const { layouts } = request
  const sides = layouts.map((layout) => ({
    targets: layout.targets ?? request.targets ?? null,
    equipment: { band: '5' as Band, powerDbm: 20, antennaDbi: 0, ...request.equipment, ...layout.equipment },
    entry: layout.entry ?? request.entry ?? null,
  }))
  const [first] = sides
  const marks = sides.map(({ targets, equipment, entry }) => ({
    targets: inOrder(targets?.map(inOrder).sort()),
    equipment: inOrder(equipment),
    entry: inOrder(entry),
  }))
  const names = { targets: 'target areas', equipment: 'equipment', entry: 'network entry' }
  for (const [n, side] of sides.entries())
    for (const key of ['targets', 'equipment', 'entry'] as const)
      if (marks[n][key] !== marks[0][key])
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

const firmest = new WeakMap<Storey, { part: Part; bit: number }[]>()

function surest(storey: Storey, mask: number) {
  const doubt = ({ part }: { part: Part }) => worstDoubt(part) ?? Infinity
  const order =
    firmest.get(storey) ??
    storey.parts
      .map((part, n) => ({ part, bit: 1 << n, doubt: doubt({ part }) }))
      .sort((a, b) => a.doubt - b.doubt || (a.part.recordingId < b.part.recordingId ? -1 : 1))
  firmest.set(storey, order)
  return order.find(({ bit }) => mask & bit)?.part ?? null
}

function partAt(storey: Storey, at: Flat) {
  const { grid, floorBy } = storey
  const reach = Math.ceil(settings.sameSpot / planCell)
  let best = { away: Infinity, mask: 0 }
  for (let j = -reach; j <= reach; j++)
    for (let i = -reach; i <= reach; i++) {
      const spot: Flat = [at[0] + i * planCell, at[1] + j * planCell]
      const k = cellAt(grid, spot)
      const away = gap(spot, at)
      if (k >= 0 && floorBy[k] && away < best.away) best = { away, mask: floorBy[k] }
    }
  return surest(storey, best.mask)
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
    return { text, spot, storey, at, height: up, y: mainFloor(storey) + up, given: true, thing: null, part }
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
    part: thing || spot.opening ? spot.shownBy : partAt(storey, at),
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

function crossesWall({ along, normal, offset }: HomeWall, { from, to }: { from: number; to: number }, a: Flat, b: Flat) {
  const [p, q] = [a, b].map((v) => dot(v, normal) - offset)
  if (p * q >= 0) return false
  const t = p / (p - q)
  const at = dot(a, along) + (dot(b, along) - dot(a, along)) * t
  return at > from && at < to
}

function targetOf(home: Home, find: Find, input: TargetInput): Target {
  const { at, name, within } = typeof input === 'string' ? { at: input, name: undefined, within: undefined } : input
  const place = find(at)
  const { storey, spot, text } = place
  const { grid, room, rooms } = storey
  const whole = typeof at === 'string' && !spot.thing && !spot.opening && !isPair(at) && within === undefined
  const reach = within ?? 1
  const cells: { at: Flat; mask: number }[] = []
  let hidden = 0
  const behind = (to: Flat) => storey.walls.some((wall) => wallPieces(wall).some((piece) => crossesWall(wall, piece, spot.at, to)))
  for (let k = 0; k < room.length; k++) {
    const here = centreOf(grid, k)
    if (grid.state[k] !== cellState.floor) {
      if (!whole && grid.state[k] !== cellState.covered && gap(here, spot.at) <= reach && !behind(here)) hidden++
      continue
    }
    if (whole ? room[k] === spot.room : gap(here, spot.at) <= reach && (spot.room < 0 || room[k] === spot.room))
      cells.push({ at: here, mask: storey.floorBy[k] })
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
  const samples = cells.filter((_, n) => n % stride === 0)
  const named = typeof at === 'string' || !place.part ? -1 : storey.parts.indexOf(place.part)
  const ownBit = named < 0 ? 0 : 1 << named
  return {
    name: own,
    storey,
    spot,
    reach: whole ? null : reach,
    floor,
    unseen: whole ? (rooms[spot.room]?.unseen ?? 0) : hidden * planCell ** 2,
    cells: samples.map((c) => c.at),
    parts: samples.map(({ mask }) => (mask & ownBit ? place.part : surest(storey, mask))),
    requestedRecordingId: named < 0 ? null : storey.parts[named].recordingId,
    key: `${groupOf(home, storey)}:${storey.levels[0]?.key}:${spot.room}`,
  }
}

function targetSamples({ name, cells, parts, requestedRecordingId }: Target) {
  const counts = new Map<string | null, number>()
  for (const part of parts) {
    const id = part?.recordingId ?? null
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return {
    target: name,
    requestedRecordingId,
    samples: cells.length,
    byRecording: Array.from(counts, ([recordingId, samples]) => ({ recordingId, samples })),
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

function thicknessOf(a: HomeWall, b: HomeWall, drawn: number) {
  const own = a.readings.flatMap((one) =>
    b.readings.flatMap((other) => {
      if (one.part !== other.part) return []
      const middle = (other.low.at + other.high.at) / 2
      const spot: Flat = [
        other.along[0] * middle + other.normal[0] * other.offset,
        other.along[1] * middle + other.normal[1] * other.offset,
      ]
      const metres = one.offset - dot(spot, one.normal)
      return metres >= 0.02 && metres <= settings.wallThickness ? [metres] : []
    }),
  )
  if (own.length) return own.reduce((sum, v) => sum + v, 0) / own.length
  const doubt = [a, b].reduce((sum, w) => sum + (worstDoubt(w.readings[0].part) ?? Infinity), 0)
  return doubt <= settings.firmJoin ? drawn : null
}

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
      const known = thicknessOf(a, b, behind)
      if (known !== null) thick.set(n, [...(thick.get(n) ?? []), known])
    }
  const groups = new Map<number, number[]>()
  for (const n of walls.keys()) groups.set(find(n), [...(groups.get(find(n)) ?? []), n])
  return [...groups.values()].map((members) => {
    const faces = members.map((n) => walls[n])
    const seen = members.flatMap((n) => thick.get(n) ?? [])
    return {
      id: faces[0].id,
      ids: faces.flatMap((f) => [f.id, ...f.readings.map((r) => `${r.part.name}/${r.id}`)]),
      faces,
      seen: seen.length > 0,
      sure: faces.some((f) => f.labelled),
      metres: seen.length ? [Math.max(0.05, Math.min(...seen) - 0.01), Math.max(...seen) + 0.01] : [0.1, 0.2],
      storey,
    }
  })
}

type Shift = { turn: number; by: Flat }
type Moves = Map<Part | null, Shift>

const turned = ([x, z]: Flat, by: number): Flat => [x * Math.cos(by) - z * Math.sin(by), x * Math.sin(by) + z * Math.cos(by)]
const moved = (at: Flat, shift: Shift | undefined): Flat => {
  if (!shift) return at
  const [x, z] = turned(at, shift.turn)
  return [x + shift.by[0], z + shift.by[1]]
}

function sameShift(a: Shift, b: Shift | undefined) {
  return !!b && a.turn === b.turn && a.by[0] === b.by[0] && a.by[1] === b.by[1]
}

function movedFace(face: HomeWall, shift: Shift | undefined): HomeWall {
  if (!shift) return face
  const [normal, along] = [turned(face.normal, shift.turn), turned(face.along, shift.turn)]
  const on = dot(shift.by, along)
  return {
    ...face,
    normal,
    along,
    offset: face.offset + dot(shift.by, normal),
    low: { ...face.low, at: face.low.at + on },
    high: { ...face.high, at: face.high.at + on },
    openings: face.openings.map((o) => ({ ...o, from: o.from + on, to: o.to + on })),
  }
}

function movesOf(home: Home, parts: Part[]) {
  const loose = parts
    .filter((part) => (worstDoubt(part) ?? 0) > 0)
    .map((part) => {
      const path = placementLinks(home, parts, part) ?? []
      const { metresAtPivot, degrees } = path[0]?.fit.uncertainty ?? part.placement.uncertainty
      const parents = path.map((link) => link.parent)
      return {
        part,
        parents,
        roll: random(hash(part.recordingId)),
        metresAtPivot,
        degrees,
        pivot: part.placement.uncertainty.pivot,
      }
    })
  const shift = (pivot: number[], x: number, z: number, degrees: number): Shift => {
    const turn = (degrees * Math.PI) / 180
    const at: Flat = [pivot[0], pivot[2]]
    const [px, pz] = turned(at, turn)
    return { turn, by: [at[0] - px + x, at[1] - pz + z] }
  }
  function make(count: number, one: (own: (typeof loose)[number], n: number) => Shift): Moves[] {
    if (!loose.length) return []
    return Array.from({ length: count }, (_, n) => {
      const direct = new Map(loose.map((own) => [own.part, one(own, n)]))
      const combined: Moves = new Map()
      for (const { part, parents } of loose) {
        let shift = direct.get(part) as Shift
        for (const parent of parents) {
          const outer = direct.get(parent)
          if (outer) shift = { turn: shift.turn + outer.turn, by: moved(shift.by, outer) }
        }
        combined.set(part, shift)
      }
      return combined
    })
  }
  return {
    drawn: make(settings.shifts, ({ roll, metresAtPivot, degrees, pivot }) => {
      const spread = (metresAtPivot ?? 0) / 2.45
      return shift(
        pivot,
        spread * roll.normal(),
        spread * roll.normal(),
        ((degrees ?? 0) / 1.96) * roll.normal(),
      )
    }),
    edges: make(settings.edges, ({ roll, metresAtPivot, degrees, pivot }, n) => {
      const angle = 2 * Math.PI * roll.next()
      const metres = metresAtPivot ?? 0
      return shift(
        pivot,
        metres * Math.cos(angle),
        metres * Math.sin(angle),
        (n % 2 ? 1 : -1) * (degrees ?? 0),
      )
    }),
  }
}

type Choice = { name: string; weight: number; loss: (band: Band, share: number) => number }
type Factor = { key: string; kind: 'wall' | 'door' | 'glass' | 'floor' | 'unseen'; id: string; choices: Choice[]; solid?: Solid; because?: string }
type Hit = { factor: number; at: Flat; face?: HomeWall }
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

type Told = NonNullable<NetworkRequest['walls']>[number]

function agreed(own: Told[]): Told | undefined {
  const [first] = own
  if (!first) return undefined
  const isOf = ({ is }: Told) => wallMaterials.filter((m) => is.includes(m))
  const other = own.find((w) => isOf(w).join() !== isOf(first).join())
  if (other) {
    const [a, b] = orderBy([first, other], (w) => `${w.id} ${isOf(w).join()}`)
    const said = (w: Told) => `${w.id === 'all' ? 'every wall' : w.id} is ${list(isOf(w)).replace(' and ', ' or ')} (${reasonOf(w)})`
    throw new Refusal(
      'wall_told_twice',
      `Two statements about one wall disagree: ${said(a)}, and ${said(b)}. ${a.id === b.id ? '' : 'Both name the same wall. '}Find out which is right and give only that one.`,
      'request',
      { walls: [a, b] },
    )
  }
  const reasons = [...new Set(own.map(reasonOf))].sort()
  return { ...first, is: isOf(first), because: list(reasons) }
}
const reasonOf = ({ because }: { because: string }) => because.trim().replace(/\.$/, '')
const heardOf = (walls: Told[], solid: Solid) =>
  agreed(walls.filter((w) => solid.ids.includes(w.id))) ?? agreed(walls.filter((w) => w.id === 'all'))

function toldWalls(walls: Told[], solids: Solid[]) {
  const all = agreed(walls.filter((w) => w.id === 'all'))
  const own = solids.flatMap((solid) => {
    const told = agreed(walls.filter((w) => solid.ids.includes(w.id)))
    return told ? [{ ...told, name: nameWall(solid) }] : []
  })
  return [...orderBy(own, (w) => w.name), ...(all ? [{ ...all, name: own.length ? 'every other wall' : 'every wall' }] : [])]
}

type End = { at: Flat; y: number; storey: Storey; part: Part | null }

function tracer(storeys: Storey[], walls: NetworkRequest['walls'] = [], floorsTold?: NetworkRequest['floors']) {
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
  const told = toldWalls(walls, solids.flat())
  const wallFactor = (solid: Solid) =>
    factorOf(`wall ${solid.id}`, () => {
      const told = heardOf(walls, solid)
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
  const seen = new Map<Solid | HomeOpening, number>()
  const facesIn = new Map<Moves | undefined, { solid: Solid; faces: HomeWall[] }[][]>()
  const placed = (moves?: Moves) => {
    const known = facesIn.get(moves)
    if (known) return known
    const made = solids.map((own) =>
      own.map((solid) => ({ solid, faces: solid.faces.map((face) => movedFace(face, moves?.get(face.readings[0].part))) })),
    )
    facesIn.set(moves, made)
    return made
  }
  const trace = (start: End, end: End, moves?: Moves, drawn?: Ray): Ray => {
    const a = moves?.get(start.part)
    const b = moves?.get(end.part)
    const shared = a && sameShift(a, b) ? a : null
    const from = a ? { ...start, at: moved(start.at, a) } : start
    const to = b ? { ...end, at: moved(end.at, b) } : end
    const level = shared ? gap(start.at, end.at) : gap(from.at, to.at)
    const metres = Math.hypot(level, to.y - from.y)
    const hits: Hit[] = []
    const add = (factor: number, at: Flat, face?: HomeWall) => {
      if (factor < 0) return
      for (let i = 0; i < hits.length; i++) if (hits[i].factor === factor) return
      hits.push({ factor, at, face })
    }
    const [one, two] = [storeys.indexOf(from.storey), storeys.indexOf(to.storey)]
    const walled = placed(moves)
    for (let s = Math.min(one, two); s <= Math.max(one, two); s++) {
      const heightAt = (t: number) => from.y + (to.y - from.y) * t
      const within = (t: number) => one === two || ((s === 0 || heightAt(t) >= floors[s]) && (s === storeys.length - 1 || heightAt(t) < floors[s + 1]))
      const run: Flat = [to.at[0] - from.at[0], to.at[1] - from.at[1]]
      const original: Flat = shared ? [end.at[0] - start.at[0], end.at[1] - start.at[1]] : run
      const spotAt = (t: number): Flat => [from.at[0] + run[0] * t, from.at[1] + run[1] * t]
      const crossed: number[] = []
      for (const { solid, faces } of walled[s]) {
        let found: { t: number; opening: HomeOpening | null; face: HomeWall } | null = null
        for (let i = 0; i < faces.length; i++) {
          const local = shared && sameShift(shared, moves?.get(faces[i].readings[0].part))
          const face = local ? solid.faces[i] : faces[i]
          const { normal, offset, along, low, high, openings } = face
          const origin = local ? start.at : from.at
          const path = local ? original : run
          const slope = dot(path, normal)
          if (Math.abs(slope) < 1e-6) continue
          const t = (offset - dot(origin, normal)) / slope
          if (t <= 0 || t >= 1 || !within(t)) continue
          const at = (origin[0] + path[0] * t) * along[0] + (origin[1] + path[1] * t) * along[1]
          const spare = (end: typeof low) => (end.is === 'corner' ? settings.cornerSpare : 0.03)
          if (at < low.at - spare(low) || at > high.at + spare(high)) continue
          const opening = openings.find((o) => at > o.from && at < o.to) ?? null
          if (!found || (opening && !found.opening)) found = { t, opening, face }
        }
        if (!found) continue
        if (!drawn) crossed.push(found.t)
        const through = found.opening && heightAt(found.t) - floors[s] < settings.doorTop ? found.opening : null
        const key = through ?? solid
        let factor = seen.get(key)
        if (factor === undefined) {
          factor = through ? openingFactor(through, solid) : wallFactor(solid)
          seen.set(key, factor)
        }
        add(factor, spotAt(found.t), found.face)
      }
      if (drawn) continue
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
          factorOf(`unseen ${s} ${rooms.sort((a, b) => a - b).join()}`, () => ({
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
            id: `the floor between storey ${s} and storey ${s + 1}`,
            choices: floorMaterials.filter((m) => floorsTold?.is.includes(m) ?? true).map((name) => ({
              name,
              weight: 1,
              loss: (band, share) => floorLoss[band][name][0] + (floorLoss[band][name][1] - floorLoss[band][name][0]) * share,
            })),
            ...(floorsTold ? { because: floorsTold.because } : {}),
          })),
          spotAt(0.5),
        )
    }
    if (drawn)
      for (const hit of drawn.hits) {
        const kind = factors[hit.factor].kind
        if (kind === 'unseen' || kind === 'floor') hits.push(hit)
      }
    return { metres, hits }
  }
  return { factors, told, trace }
}

function hash(text: string) {
  let value = 0x811c9dc5
  for (let n = 0; n < text.length; n++) value = Math.imul(value ^ text.charCodeAt(n), 0x01000193)
  return value >>> 0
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

type Draw = { picked: Int8Array; share: Float64Array; alike: WallMaterial | null; apart: boolean }

function drawFactors(factors: Factor[], count: number): Draw[] {
  const turns = random(66)
  const draws = Array.from({ length: count }, (_, n) => ({
    picked: new Int8Array(factors.length),
    share: new Float64Array(factors.length),
    alike: n % 2 ? unknownWall[Math.floor(turns.next() * unknownWall.length)] : null,
    apart: n % 4 > 1,
  }))
  for (const [f, { key, choices, kind }] of factors.entries()) {
    const { next } = random(hash(key))
    const total = choices.reduce((sum, c) => sum + c.weight, 0)
    for (const { picked, share, alike } of draws) {
      share[f] = next()
      let left = next() * total
      while (left >= choices[picked[f]].weight && picked[f] < choices.length - 1) left -= choices[picked[f]++].weight
      const same = alike && kind === 'wall' ? choices.findIndex((c) => c.name === alike) : -1
      if (same >= 0 && !isAbsent(choices[picked[f]])) picked[f] = same
    }
  }
  return draws
}

function errorsOf(seed: string, places: XYZ[][]) {
  const [shared, alone] = [settings.sharedOver, 1e-6].map((over) => errorsOver(`${seed} ${over}`, places, over))
  return (draw: Draw) => (draw.apart ? alone() : shared())
}

function errorsOver(seed: string, places: XYZ[][], reach: number) {
  const { normal } = random(hash(seed))
  const apart = (a: XYZ[], b: XYZ[]) => a.reduce((sum, p, n) => sum + Math.hypot(...p.map((v, k) => v - b[n][k])), 0)
  const lower = places.map(() => new Float64Array(places.length))
  for (const [n, a] of places.entries())
    for (let m = 0; m <= n; m++) {
      let left = Math.exp(-apart(a, places[m]) / reach)
      for (let k = 0; k < m; k++) left -= lower[n][k] * lower[m][k]
      lower[n][m] = m === n ? Math.sqrt(Math.max(0, left)) : lower[m][m] > 1e-6 ? left / lower[m][m] : 0
    }
  return () => {
    const own = places.map(normal)
    return lower.map((row) => own.reduce((sum, v, n) => sum + v * row[n], 0))
  }
}

const lossesIn = (factors: Factor[], { picked, share }: Draw, band: Band) =>
  Float64Array.from(factors, ({ choices }, f) => choices[picked[f]].loss(band, share[f]))

function signalPaths(rays: Ray[][][], power: number, gigahertz: number) {
  const next = [new Map<number, number>()]
  const parent = [0]
  const obstacle = [0]
  const paths = rays.map((bySite) =>
    bySite.map((cells) => {
      const open = new Float64Array(cells.length)
      const path = new Uint32Array(cells.length)
      for (let c = 0; c < cells.length; c++) {
        const ray = cells[c]
        open[c] = power - openLoss(ray.metres, gigahertz)
        let slot = 0
        for (const { factor } of ray.hits) {
          let branch = next[slot].get(factor)
          if (branch === undefined) {
            branch = next.length
            next[slot].set(factor, branch)
            next.push(new Map())
            parent.push(slot)
            obstacle.push(factor)
          }
          slot = branch
        }
        path[c] = slot
      }
      return { open, path }
    }),
  )
  const sum = new Float64Array(parent.length)
  function lossesOn(losses: Float64Array) {
    for (let n = 1; n < sum.length; n++) sum[n] = sum[parent[n]] + losses[obstacle[n]]
    return sum
  }
  return { paths, lossesOn }
}

function through({ hits }: Ray, losses: Float64Array) {
  let loss = 0
  for (let i = 0; i < hits.length; i++) loss += losses[hits[i].factor]
  return loss
}

function signalQuantile(values: Float64Array, at: number) {
  return selectInPlace(values, Math.round(at * (values.length - 1)))
}

function quantile(values: ArrayLike<number>, at: number) {
  return signalQuantile(Float64Array.from(values), at)
}

function oftenCrossed(rays: Ray[][][], single: Ray[]) {
  const often = new Set(single.flatMap((ray) => ray.hits.map((h) => h.factor)))
  for (const cells of rays.flat()) {
    const counts = new Map<number, number>()
    for (const { hits } of cells) for (const { factor } of hits) counts.set(factor, (counts.get(factor) ?? 0) + 1)
    for (const [factor, count] of counts) if (count > 0.05 * cells.length) often.add(factor)
  }
  return often
}

function isBeside(a: Place, b: Place, trace: ReturnType<typeof tracer>['trace']) {
  const away = gap(a.at, b.at)
  if (a.storey !== b.storey || away >= settings.sameSpot || Math.abs(a.y - b.y) >= 1) return false
  const share = Math.min(settings.onWall / Math.max(away, 1e-9), 0.25)
  const off = (from: Place, to: Place): Place => ({ ...from, at: [from.at[0] + (to.at[0] - from.at[0]) * share, from.at[1] + (to.at[1] - from.at[1]) * share] })
  return !trace(off(a, b), off(b, a)).hits.length
}

type Router = { name: string; place: Place; backhaul: 'cable' | 'wireless' | null; site: number }
type Layout = { name: string; routers: Router[] }
export type Cable = ReturnType<typeof cableBetween>

function cableBetween(home: Home, id: string, from: { name: string; place: Place }, to: { name: string; place: Place }, trace: ReturnType<typeof tracer>['trace'], factors: Factor[]) {
  const names = { from: from.name, to: to.name }
  const [a, b] = [from.place, to.place]
  const climbs = a.storey !== b.storey
  const across = gap(a.at, b.at)
  const upright = climbs ? Math.abs(a.y - b.y) : a.height + b.height
  const straight = across + upright
  const holes = [...new Set(trace(a, b).hits.map((h) => factors[h.factor]))].filter((f) => f.kind === 'wall' || f.kind === 'floor').map(nameOf)
  const buyOf = (metres: number) => routeLimits.soldMetres.find((v) => v >= metres * (1 + settings.slack)) ?? null
  const spare = (buy: number | null) => `With 10% spare ${buy === null ? 'no usual length is long enough' : `buy ${buy} m`}.`
  const drilled =
    climbs || holes.length
      ? {
          metres: round(straight),
          acrossMetres: round(across),
          upMetres: round(upright),
          buyMetres: buyOf(straight),
          holesIn: holes,
          say: `${climbs ? 'Straight up through the floor' : 'Straight through instead'} it takes about ${straight.toFixed(1)} m: ${across.toFixed(1)} m across and ${upright.toFixed(1)} m ${climbs ? 'up' : 'up and down'}. That needs a hole in ${list(holes)}. What is inside is not known, and neither is whether you may drill. ${spare(buyOf(straight))}`,
        }
      : null
  const without = (say: string, code: string, nextView: unknown) => ({
    id,
    ...names,
    metres: null,
    low: null,
    high: null,
    buyMetres: null,
    say,
    refused: { code, nextView },
    through: [],
    ...(drilled ? { drilled } : {}),
    line: null,
    storey: a.storey,
    seenBy: [] as Part[],
    partsUsed: [] as string[],
  })
  if (climbs)
    return without(`${from.name} to ${to.name}: they are on different storeys and Kumo does not follow stairs, so there is no route.`, 'no_route', null)
  let route: ReturnType<typeof routeBetween>
  try {
    route = routeBetween(home, a.spot, b.spot)
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return without(`No cable length from ${from.name} to ${to.name}. ${error.issue.message}`, error.issue.code, error.details.nextView ?? null)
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
  const buy = buyOf(metres)
  const dark = route.unknown.reduce((sum, u) => sum + u.metres, 0)
  const doors = route.through.map((d) => d.id)
  const shown = (part: Part) =>
    route.legs.reduce((sum, leg) => sum + leg.metres * (leg.floorSeenIn.find((s) => s.recording === part.name)?.share ?? 0), 0) / Math.max(0.01, route.metres)
  const seenBy = a.storey.parts.filter((part) => shown(part) >= settings.shown)
  const rest = route.say.indexOf('. ')
  const notes = [
    ...(rest < 0 ? [] : [route.say.slice(rest + 2).replace(/\.?$/, '.')]),
    ...route.through.flatMap((d) => ('door' in d && d.door ? [`At ${d.id}: ${d.door}`] : [])),
  ]
  const joined = route.joinErrorMetres === null ? ' A join on the way has no stated error.' : route.joinErrorMetres > 0 ? ` Joining the recordings adds up to ${route.joinErrorMetres.toFixed(2)} m of that.` : ''
  return {
    id,
    ...names,
    metres: round(metres),
    low,
    high,
    buyMetres: buy,
    say: `${from.name} to ${to.name}: ${metres.toFixed(1)} m of cable, the shortest way over the floor${low === null || high === null ? "" : `, likely ${low.toFixed(1)} to ${high.toFixed(1)} m`}, with ${(a.height + b.height).toFixed(1)} m of it up and down.${joined} ${spare(buy)} ${dark >= 0.05 ? `Nobody saw ${dark.toFixed(1)} m of the floor on the way. ` : ""}${doors.length ? `Round the edges of the rooms is longer. It goes through ${doors.length === 1 ? "the doorway" : "the doorways"} ${list(doors)}, so a door there must shut over it` : "It passes no doorway"}, and needs no hole.${notes.map((note) => ` ${note}`).join('')}`,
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

const orderBy = <T>(list: T[], key: (item: T) => string) =>
  [...list].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
const keyOf = ({ storey, at, y }: Place) => [mainFloor(storey), ...at, y].map((v) => (v + 1000).toFixed(4).padStart(10, '0')).join()

function cableTo(home: Home, a: Place, b: Place) {
  if (gap(a.at, b.at) < 0.01) return Math.abs(a.y - b.y)
  try {
    return routeBetween(home, a.spot, b.spot).metres + a.height + b.height
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return 1000 + gap(a.at, b.at)
  }
}

type Site = Place & { errorAt: XYZ }

function errorPlaces(places: Place[]): XYZ[] {
  const groups: Place[][] = []
  for (const place of orderBy(places, keyOf)) {
    const near = groups.filter((group) =>
      group.some((other) => other.storey === place.storey && Math.hypot(gap(other.at, place.at), other.y - place.y) < settings.sameSpot),
    )
    for (const group of near) groups.splice(groups.indexOf(group), 1)
    groups.push([...near.flat(), place])
  }
  return places.map((place) => {
    const [first] = groups.find((group) => group.includes(place)) as Place[]
    return [first.at[0], first.y, first.at[1]]
  })
}

function aloneIn(routers: Router[], trace: ReturnType<typeof tracer>['trace']): number[][] {
  const together = (n: number, m: number) => isBeside(routers[n].place, routers[m].place, trace)
  return routers.reduce<number[][]>(
    (choices, _, n) => {
      const next = choices.flatMap((own) => {
        const near = own.filter((m) => together(m, n))
        return near.length ? [own, [...own.filter((m) => !near.includes(m)), n]] : [[...own, n]]
      })
      return [...new Map(next.map((own) => [own.join(), own])).values()]
    },
    [[]],
  )
}

type Asked = { name: string; place: Place; backhaul: RouterInput['backhaul'] }

function wiredFirst(home: Home, layout: string, given: Asked[], entry: Place | null) {
  const routers = orderBy(given, (r) => `${r.name} ${keyOf(r.place)}`)
  const free = routers.filter((r) => !r.backhaul)
  const able = free.length ? free : routers.filter((r) => r.backhaul === 'cable')
  if (!able.length) throw bad(`One router of "${layout}" has to be wired to the internet. Leave its backhaul out.`)
  const total = (first: Asked) =>
    Math.round(
      10 *
        ((entry ? cableTo(home, entry, first.place) : 0) +
          routers.reduce((sum, r) => sum + (r === first || r.backhaul === 'wireless' ? 0 : cableTo(home, first.place, r.place)), 0)),
    )
  const first = able.length > 1 ? able.map((r) => ({ r, metres: total(r) })).reduce((a, b) => (b.metres < a.metres ? b : a)).r : able[0]
  return [first, ...routers.filter((r) => r !== first)]
}

function changedWall(factors: Factor[], before: Ray[], after: Ray[]) {
  const counts = (lines: Ray[]) => {
    const walls = new Map<number, number>()
    for (const { hits } of lines)
      for (const { factor } of hits)
        if (factors[factor].kind === 'wall') walls.set(factor, (walls.get(factor) ?? 0) + 1)
    return walls
  }
  const a = counts(before)
  const b = counts(after)
  const samples = before.length
  let best: { factor: number; before: number; after: number; samples: number; share: number } | undefined
  for (const f of new Set([...a.keys(), ...b.keys()])) {
    const first = a.get(f) ?? 0
    const last = b.get(f) ?? 0
    const share = Math.abs(last - first) / samples
    if (share > (best?.share ?? settings.crossing))
      best = { factor: f, before: first, after: last, samples, share }
  }
  if (!best) return null
  const { factor } = best
  const solid = factors[factor].solid
  if (!solid) return null
  const crossed = (line: Ray) => line.hits.some((hit) => hit.factor === factor)
  const wasThrough = best.before > best.after
  const sample = before.findIndex((r, n) => crossed(r) === wasThrough && crossed(after[n]) !== wasThrough)
  const hit = (wasThrough ? before : after)[sample].hits.find((h) => h.factor === factor)
  return hit?.face ? { ...best, solid, sample, face: hit.face, point: hit.at, wasThrough } : null
}

function placementCheck(
  change: NonNullable<ReturnType<typeof changedWall>>,
  step: number,
  moves: Moves,
  layout: Layout,
  router: Router,
  target?: Target,
) {
  const { solid, sample, before, after, samples, face, point, wasThrough } = change
  const { part, id } = face.readings[0]
  const shift = moves.get(part)
  const at =
    !wasThrough && shift ? turned([point[0] - shift.by[0], point[1] - shift.by[1]], -shift.turn) : point
  const endpoint = (name: string, at: Flat, part: Part | null) => ({
    name,
    recordingId: part?.recordingId ?? null,
    at: flat(at),
    shifted: flat(moved(at, moves.get(part))),
  })
  const source = target ? router : layout.routers[0]
  return {
    path: target ? ('target' as const) : ('wireless' as const),
    layout: layout.name,
    wall: solid.id,
    crossing: {
      through: wasThrough ? ('original' as const) : ('shifted' as const),
      at: flat(at),
      shifted: flat(moved(at, shift)),
      recordingId: part.recordingId,
      wall: id,
    },
    seenIn: wallEvidenceAt(face, at),
    before,
    after,
    samples,
    trial: step + 1,
    from: endpoint(source.name, source.place.at, source.place.part),
    to: target
      ? endpoint(target.name, target.cells[sample], target.parts[sample])
      : endpoint(router.name, router.place.at, router.place.part),
  }
}

type PlacementCheck = ReturnType<typeof placementCheck>

function crossingNote({ layout, path, wall, from, to, before, after, samples, seenIn }: PlacementCheck) {
  const route =
    path === 'wireless'
      ? `the wireless link from ${from.name} to ${to.name} crosses ${wall} in only one placement`
      : `moving the scans changes how often the path from ${from.name} to ${to.name} crosses ${wall}, from ${before} to ${after} of ${samples} sampled points`
  const conflict = seenIn.some((s) => s.plan === 'opening') && seenIn.some((s) => s.plan === 'observed')
  return `In “${layout}”, ${route}.${conflict ? ' One recording shows an opening where another suggests a wall.' : ''}`
}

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
  const asked = request.layouts.map(({ name, routers }) => ({
    name: name.trim(),
    routers: routers.map(({ name: own, at, height, backhaul }): Asked => ({
      name: own?.trim() ?? '',
      place: requireSeen(find(at, height), `The router in "${name.trim()}"`),
      backhaul,
    })),
  }))
  const storeys = requireTogether(home, [
    ...targets.map((t) => ({ text: t.name, storey: t.storey })),
    ...asked.flatMap((l) => l.routers.map((r) => r.place)),
    ...(entry ? [entry] : []),
  ])
  const wired = orderBy(asked, (l) => l.name.toLowerCase()).map(({ name, routers }) => {
    const own = wiredFirst(home, name, routers, entry)
    return { name, own, errorAt: errorPlaces(own.map((r) => r.place)) }
  })
  const siteKey = (site: Site) => `${keyOf(site)} ${site.errorAt.join()} ${site.part?.recordingId ?? ''}`
  const sites: Site[] = orderBy(
    [...new Map(wired.flatMap((l) => l.own.map((r, n) => ({ ...r.place, errorAt: l.errorAt[n] }))).map((s) => [siteKey(s), s] as const)).values()],
    siteKey,
  )
  const layouts: Layout[] = wired.map(({ name, own, errorAt }) => ({
    name,
    routers: own.map((r, n) => ({
      name: r.name || `router ${n + 1}`,
      place: r.place,
      backhaul: n ? (r.backhaul ?? 'cable') : null,
      site: sites.findIndex((s) => siteKey(s) === siteKey({ ...r.place, errorAt: errorAt[n] })),
    })),
  }))
  const parts = storeys.length > 1 || storeys[0].parts.length > 1 ? storeys.flatMap((s) => s.parts) : []
  const unchecked = parts.filter((part) => worstDoubt(part) === null).map((p) => p.name)
  const { factors, told, trace } = tracer(storeys, request.walls, request.floors)
  const { drawn: shifts, edges } = movesOf(home, parts)
  const phones = targets.map(({ storey, cells, parts }) => {
    const y = mainFloor(storey) + receiver
    return cells.map((at, c) => ({ at, storey, part: parts[c], y }))
  })
  const rays = phones.map((cells) => sites.map((site) => cells.map((phone) => trace(site, phone))))
  const links = layouts.map(({ routers }) =>
    routers.map((r) => (r.backhaul === 'wireless' ? trace(routers[0].place, r.place) : null)),
  )
  const raysIn = (moves: Moves) =>
    phones.map((cells, t) => sites.map((site, s) => cells.map((phone, c) => trace(site, phone, moves, rays[t][s][c]))))
  const linksIn = (moves: Moves) =>
    layouts.map(({ routers }, l) =>
      routers.map((r, n) => {
        const ray = links[l][n]
        return ray && trace(routers[0].place, r.place, moves, ray)
      }),
    )
  let targetCheck: PlacementCheck | undefined
  let linkCheck: PlacementCheck | undefined
  const hasWireless = links.some((own) => own.some(Boolean))
  for (const [step, moves] of edges.entries()) {
    if (!targetCheck) {
      let largest = settings.crossing
      for (const [t, bySite] of raysIn(moves).entries()) {
        for (const [s, after] of bySite.entries()) {
          const change = changedWall(factors, rays[t][s], after)
          if (!change || change.share <= largest) continue
          const layout = layouts.find((l) => l.routers.some((r) => r.site === s)) as Layout
          const router = layout.routers.find((r) => r.site === s) as Router
          targetCheck = placementCheck(change, step, moves, layout, router, targets[t])
          largest = change.share
        }
      }
    }
    if (hasWireless && !linkCheck) {
      for (const [l, own] of linksIn(moves).entries()) {
        for (const [n, after] of own.entries()) {
          const before = links[l][n]
          if (!before || !after || linkCheck) continue
          const change = changedWall(factors, [before], [after])
          if (change) linkCheck = placementCheck(change, step, moves, layouts[l], layouts[l].routers[n])
        }
      }
    }
    if (targetCheck && (!hasWireless || linkCheck)) break
  }
  const placementChecks = [linkCheck, targetCheck].filter((check): check is PlacementCheck => !!check)
  const atEntry = layouts.map(({ routers }) => !!entry && isBeside(entry, routers[0].place, trace))
  const cables = layouts.map(({ routers }, l) => {
    const out: Cable[] = []
    const [first, ...others] = routers
    if (entry && !atEntry[l]) out.push(cableBetween(home, 'cable-1', { name: 'internet entry', place: entry }, first, trace, factors))
    for (const [n, other] of others.entries())
      if (other.backhaul === 'cable') out.push(cableBetween(home, `cable-${n + 2}`, first, other, trace, factors))
    return out
  })
  const readings = orderBy(
    (request.readings ?? []).map((given) => {
      const at = requireSeen(find(given.at, given.height ?? receiver), 'The reading')
      const router = requireSeen(find(given.router, given.routerHeight), 'The router that was read')
      requireTogether(home, [sites[0], at, router])
      return { given, at, router, ray: trace(router, at) }
    }),
    ({ given, at, router }) => [keyOf(at), keyOf(router), given.band, given.time, given.dbm, given.device].join(),
  )

  const maps = mapsOf(storeys, layouts, sites, links, trace, factors, { band, power, receiver, antennaDbi })
  const variants = (shifts.length ? shifts : [undefined]).map((moves) => ({
    ...signalPaths(moves ? raysIn(moves) : rays, power, gigahertz),
    links: moves ? linksIn(moves) : links,
  }))

  const draws = drawFactors(factors, settings.trials)
  const scores = layouts.map(() => new Float64Array(draws.length))
  const byTarget = layouts.map(() => targets.map(() => new Float64Array(draws.length)))
  const linkLevels = layouts.map(({ routers }) => routers.map(() => new Float64Array(draws.length)))
  const sigma = (ray: Ray) => (ray.hits.length ? office.behind.sigma : office.open.sigma)
  const where = ({ at, y }: Place): XYZ => [at[0], y, at[1]]
  const roomKeys = [...new Set(targets.map((t) => t.key))]
  const inRoom = roomKeys.map((key) => errorsOf(key, sites.map((site) => [site.errorAt])))
  const linkOf = (from: Place, to: Place) => `${keyOf(from)} ${keyOf(to)}`
  const wireless = orderBy(
    [...new Map(layouts.flatMap(({ routers }) => routers.flatMap((r) => (r.backhaul === 'wireless' ? [[linkOf(routers[0].place, r.place), [where(routers[0].place), where(r.place)] as XYZ[]] as const] : [])))).entries()],
    ([key]) => key,
  )
  const onLinks = errorsOf('links', wireless.map(([, ends]) => ends))
  const linkAt = layouts.map(({ routers }) =>
    routers.map((r) => wireless.findIndex(([key]) => r.backhaul === 'wireless' && key === linkOf(routers[0].place, r.place))),
  )
  const alone = layouts.map(({ routers }) => aloneIn(routers, trace))
  const levels = rays.map((bySite) => bySite.map((cells) => new Float64Array(cells.length)))
  const roomAt = targets.map((t) => roomKeys.indexOf(t.key))
  const signal = targets.map(({ cells }) => new Float64Array(cells.length))
  const reached = new Float64Array(targets.length)
  const caps = new Float64Array(settings.mostRouters)
  for (const [d, draw] of draws.entries()) {
    const losses = lossesIn(factors, draw, band)
    const errors = inRoom.map((next) => next(draw))
    const linkErrors = onLinks(draw)
    const variant = variants[d % variants.length]
    const loss = variant.lossesOn(losses)
    for (let t = 0; t < targets.length; t++) {
      for (let s = 0; s < sites.length; s++) {
        const { open, path } = variant.paths[t][s]
        const level = levels[t][s]
        const error = errors[roomAt[t]][s]
        const behind = error * office.behind.sigma
        const clear = error * office.open.sigma
        for (let c = 0; c < level.length; c++) level[c] = open[c] - loss[path[c]] + (path[c] ? behind : clear)
      }
    }
    for (const [l, { routers }] of layouts.entries()) {
      for (let n = 0; n < routers.length; n++) {
        const ray = variant.links[l][n]
        caps[n] = Infinity
        if (!ray) continue
        const level =
          power +
          antennaDbi -
          openLoss(ray.metres, gigahertz) -
          through(ray, losses) +
          linkErrors[linkAt[l][n]] * sigma(ray)
        caps[n] = level
        linkLevels[l][n][d] = level
      }
      scores[l][d] = -Infinity
      for (const own of alone[l]) {
        let weakest = Infinity
        for (let t = 0; t < targets.length; t++) {
          const cells = signal[t]
          for (let i = 0; i < own.length; i++) {
            const n = own[i]
            const level = levels[t][routers[n].site]
            const cap = caps[n]
            for (let c = 0; c < cells.length; c++) {
              const strength = Math.min(cap, level[c])
              cells[c] = i ? Math.max(cells[c], strength) : strength
            }
          }
          reached[t] = signalQuantile(cells, 0.1)
          weakest = Math.min(weakest, reached[t])
          if (weakest <= scores[l][d]) break
        }
        if (weakest <= scores[l][d]) continue
        scores[l][d] = weakest
        for (let t = 0; t < reached.length; t++) byTarget[l][t][d] = reached[t]
      }
    }
  }

  const general = layouts.map(({ routers }, l) =>
    Math.max(
      ...alone[l].map((own) =>
        Math.min(
          ...targets.map((_, t) =>
            quantile(
              rays[t][0].map((_, c) =>
                Math.max(...own.map((n) => power - generalLoss(rays[t][routers[n].site][c].metres, gigahertz, !rays[t][routers[n].site][c].hits.length))),
              ),
              0.1,
            ),
          ),
        ),
      ),
    ),
  )
  const compared = readings.length
    ? { ...compareReadings(readings, factors, draws, power, band), rankLayouts: rankByReadings(readings, layouts, targets, band, trace) }
    : null
  const single = [...links.flat().flatMap((ray) => (ray ? [ray] : [])), ...readings.map((r) => r.ray)]
  const crossed = oftenCrossed(rays, links.flat().flatMap((ray) => (ray ? [ray] : [])))
  const named = oftenCrossed(rays, single)
  const ranking = rank({
    layouts, scores, factors, draws, crossed, general, band, readings: compared, unchecked,
    check: placementChecks[0],
    shifted: shifts.length > 0,
  })
  const stands = !unchecked.length && !placementChecks.length && !(compared && ['contradicts', 'offset'].includes(compared.verdict))
  const met = factors.filter((_, f) => named.has(f))
  const undecided = met.filter((f) => f.kind === 'wall' && f.choices.length > 1)
  const untold = met.filter((f) => f.solid && !f.because)
  const maybeDoors = untold.filter((f) => f.solid?.faces.some((face) => face.maybeDoor))
  const maybeGlass = untold.filter((f) => f.solid?.storey.seenThrough.some(({ wall }) => f.solid?.faces.includes(wall)))
  const used = home.groups.find((g) => g.storeys.includes(storeys[0]))
  const apart = home.groups.filter((g) => g !== used).map((group) => {
    const [own, ours] = [group, used].map((g) => (g?.storeys ?? []).flatMap((s) => s.parts))
    const why = [...own, ...ours].flatMap((p) => home.joins.filter((j) => j.apart && j.recordingId === p.recordingId))[0]
    return { names: own.map((p) => p.name), why }
  })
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
        seenIn: r.place.part?.name ?? null,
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
    ...(entry && atEntry[l]
      ? {
          atEntry:
            gap(entry.at, routers[0].place.at) < 0.05
              ? `The internet comes in at ${routers[0].name}, so it needs no cable there.`
              : `The internet comes in ${gap(entry.at, routers[0].place.at).toFixed(1)} m from ${routers[0].name}, so a short lead will do.`,
        }
      : {}),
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
        enoughIn: stands ? round(reaches) : null,
        say: `${target.name}: estimated ${dbm(mid)} or better over 90% of the floor seen, likely ${low} to ${high}.${stands ? ` It is estimated to reach ${enough} dBm in ${hundred(reaches)} trials.` : ''}`,
      }
    }),
    enoughIn: stands ? round(share(scores[l], (v) => v >= enough)) : null,
  }))
  const missing = [
    ...(entry
      ? same.entry?.known === 'seen' || same.entry?.known === 'told'
        ? []
        : [{ code: 'entry_assumed', message: 'Where the internet comes in is assumed. Check it before buying cable.' }]
      : [{ code: 'no_entry', message: 'Where the internet comes in is not known, so the cable to the first router has no length. Ask.' }]),
    { code: 'power', message: 'No scan names a power socket. Check that there is one at every router.' },
    ...(undecided.length
      ? [{ code: 'wall_materials', message: `What these walls are made of cannot be seen in a scan: ${list(undecided.slice(0, 8).map(nameOf))}${undecided.length > 8 ? ` and ${undecided.length - 8} more` : ''}. Each was tried as every material it could be.` }]
      : []),
    ...(maybeDoors.length
      ? [{ code: 'maybe_door', message: `What was seen as ${list(maybeDoors.map(nameOf))} may be an open door rather than a wall. The signal was estimated as if it stays where it was seen.` }]
      : []),
    ...(maybeGlass.length
      ? [{ code: 'maybe_glass', message: `A camera saw something through ${list(maybeGlass.map(nameOf))}, so there may be glass, or it may be open lower down. It was tried like any other wall.` }]
      : []),
    ...apart.map(({ names, why }) => ({
      code: 'recording_apart',
      message: `${list(names)} ${names.length > 1 ? 'are' : 'is'} not in this comparison, because Kumo could not join ${names.length > 1 ? 'them' : 'it'} to the others.${why?.apart ? ` ${names.join() === why.name ? '' : `${why.name}: `}${why.apart.message}` : ''}`,
    })),
    { code: 'inside_walls', message: 'Pipes, wires and metal inside walls are not known.' },
    ...(cables.flat().some((c) => 'drilled' in c) ? [{ code: 'permission', message: 'Whether you may drill is not known.' }] : []),
    ...targets.filter((t) => t.unseen >= (t.reach === null ? 0.5 : settings.leastUnseen)).map((t) => ({ code: 'floor_not_seen', message: `About ${t.unseen.toFixed(1)} m² of floor ${t.reach === null ? 'in' : 'of the target'} ${t.reach === null ? t.name : `"${t.name}"`} was never seen and is not in the estimate.` })),
    ...(met.some((f) => f.kind === 'unseen') ? [{ code: 'path_not_seen', message: 'Some of the signal would pass through space nobody recorded. A wall was tried there in half of the trials.' }] : []),
    ...(met.some((f) => f.kind === 'floor' && f.choices.length > 1) ? [{ code: 'floor_between', message: 'What the floor between storeys is made of is not known. It was tried as timber and as concrete.' }] : []),
  ]
  const doubts = parts.map((part) => ({ part, doubt: worstDoubt(part) })).filter(({ doubt }) => doubt === null || doubt > 0)
  const joins = doubts.map(({ part, doubt }) => ({
    recording: part.name,
    say: doubt === null ? `${part.name} is joined with an unknown error, so walls and places from it may be off.` : `${part.name} is joined to within ${Math.max(0.01, doubt).toFixed(2)} m. The trials move it by up to about that much.`,
  }))
  const weakReading = readings.some(({ given }) => given.band === band && given.dbm < enough)
  const allEnough = stands && !weakReading && described.every((l) => (l.enoughIn ?? 0) >= settings.needed)
  const say = [
    ...ranking.say,
    ...told.map((w) => `${w.name[0].toUpperCase()}${w.name.slice(1)} was taken as ${list(w.is).replace(' and ', ' or ')}, because: ${reasonOf(w)}.`),
    ...(request.floors ? [`Every floor between storeys was taken as ${list(request.floors.is).replace(' and ', ' or ')}, because: ${request.floors.because.trim().replace(/\.$/, '')}.`] : []),
    ...(allEnough && layouts.length > 1
      ? [`Every layout is estimated to give at least ${enough} dBm in every target in at least 9 of 10 trials, so cable, power and looks may matter more.`]
      : []),
    ...(compared ? [...compared.say, compared.rankLayouts.say] : []),
    'All coverage here is estimated. Nothing about it was measured.',
  ]
  const order = asked.map((l) => layouts.findIndex((own) => own.name === l.name))
  const lossOf = (f: Factor) => f.choices.map((c) => ({ is: c.name, estimatedLossDb: Math.round(c.loss(band, 0.5)) }))
  const floors = met.filter((f) => f.kind === 'floor')
  return {
    result: {
      kind: 'network' as const,
      basis: 'estimated' as const,
      say,
      ranking: { ...ranking, say: undefined },
      layouts: order.map((l) => described[l]),
      missing,
      ...(compared ? { readings: { ...compared, say: undefined } } : { readings: { count: 0, say: 'No readings were given, so nothing here was checked against a real signal and the layouts cannot be ranked by one.' } }),
      ...(joins.length ? { joins } : {}),
      targetSamples: targets.map(targetSamples),
      ...(placementChecks.length ? { placementChecks } : {}),
      assumptions: {
        equipment: { ...equipment, from: Object.fromEntries((['band', 'powerDbm', 'antennaDbi'] as const).map((k) => [k, k in ownEquipment ? 'given' : 'assumed'])), antenna: 'the same in every direction' },
        phone: `Held ${receiver} m above the floor, facing any way, with nobody in between`,
        enoughDbm: enough,
        enoughFrom: request.enoughDbm === undefined ? 'Cisco plans voice calls for -67 dBm, https://www.cisco.com/en/US/docs/solutions/Enterprise/Mobility/emob30dg/Voice.html' : 'given',
        ...(alone.some((own) => own.length > 1)
          ? { together: 'Routers within 0.5 m of each other with no wall between count as the better one of them alone. Each keeps its own place and its own walls' }
          : {}),
        doors: 'Every doorway up to 1.2 m wide was tried open and with a shut 4 cm wooden door',
        walls: met
          .filter((f) => f.kind === 'wall')
          .map((f) => ({
            id: f.id,
            name: nameOf(f),
            thickness: f.solid?.seen ? `${((f.solid.metres[0] + f.solid.metres[1]) / 2).toFixed(2)} m seen` : '0.1 to 0.2 m assumed, because no recording shows both faces',
            triedAs: lossOf(f),
            ...(f.because ? { because: f.because } : {}),
          })),
        ...(floors.length ? { floors: floors.map((f) => ({ id: f.id, triedAs: lossOf(f), ...(f.because ? { because: f.because } : {}) })) } : {}),
        trials: `${settings.trials}. In half, every unknown wall is of one material. In the others each has its own. Each trial draws one error for each router and room, in half of them shared by routers near each other and in half not, and moves each computed fit with its parent. Saved placements vary independently`,
      },
      model: networkModel,
    },
    maps: order.flatMap((own, l) => maps.filter((m) => m.layout === own).map((m) => ({ ...m, layout: l }))),
    drawn: {
      deciding: 'decidedBy' in ranking && ranking.decidedBy ? (factors.find((f) => f.id === ranking.decidedBy?.id)?.solid?.storey ?? null) : null,
      layouts: order.map((l) => ({ ...layouts[l], cables: cables[l] })),
      entry,
      targets,
      storeys,
      readings: readings.map(({ given, at }, n) => ({ at, dbm: given.dbm, synthetic: !!given.synthetic, estimated: compared?.points[n].estimatedDbm ?? null })),
    },
    proposals: proposalsOf(order.map((l) => ({ ...layouts[l], cables: cables[l] })), entry),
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
    sites.map((site) => cells.map((at) => trace(site, { at, storey: storeys[s], part: null, y: mainFloor(storeys[s]) + receiver }))),
  )
  const draws = drawFactors(factors, settings.mapDraws).map((draw) => lossesIn(factors, draw, band))
  const gigahertz = middle(band)
  const samples = new Float64Array(draws.length)
  return layouts.flatMap(({ routers }, l) => {
    const caps = routers.map((_, n) => {
      const ray = links[l][n]
      if (!ray) return null
      const open = power - openLoss(ray.metres, gigahertz)
      return draws.map((losses) => open - through(ray, losses) + antennaDbi)
    })
    return storeys.map((storey, s) => ({
      storey,
      layout: l,
      step: settings.step,
      cells: spots[s].map((at, c) => {
        for (let n = 0; n < routers.length; n++) {
          const ray = rays[s][routers[n].site][c]
          const open = power - openLoss(ray.metres, gigahertz)
          const cap = caps[n]
          for (let d = 0; d < samples.length; d++) {
            const strength = Math.min(cap ? cap[d] : Infinity, open - through(ray, draws[d]))
            samples[d] = n ? Math.max(samples[d], strength) : strength
          }
        }
        return { at, dbm: signalQuantile(samples, 0.5) }
      }),
    }))
  })
}

type Reading = { given: ReadingInput; at: Place; router: Place; ray: Ray }

type Point = {
  given: ReadingInput
  at: Flat
  router: Flat
  estimatedDbm: number
  low: number
  high: number
  residual: number
  inside: boolean
  behind?: string[]
  say: string
}
type Judged = { point: Point; place: Place; sigma: number; least: number; most: number }

function judge(own: Judged[]) {
  const spots: Place[] = []
  for (const { place } of own) if (!spots.some((s) => s.storey === place.storey && gap(s.at, place.at) < settings.sameSpot)) spots.push(place)
  const middle = (of: (j: Judged) => number) => (own.length ? quantile(own.map(of), 0.5) : 0)
  const steady = middle((j) => j.point.residual)
  const beyond = middle(({ point, least, most }) => point.given.dbm - Math.min(most, Math.max(least, point.given.dbm)))
  const near = own.filter((j) => j.point.inside).length
  const reach = near > 20 ? 4 : near > 5 ? 3.5 : 3
  const far = (by: number) => own.filter(({ point, sigma, least, most }) => point.given.dbm - by < least - reach * sigma || point.given.dbm - by > most + reach * sigma).length
  const outside = (by: number) => own.filter(({ point: p }) => p.given.dbm - by < p.low || p.given.dbm - by > p.high).length
  const fails = (by: number) => far(by) > 0 || (outside(by) >= 2 && 3 * outside(by) > own.length - outside(by))
  const few = spots.length < 3
  const verdict = few ? (far(0) ? 'contradicts' : 'too_few') : !fails(0) && Math.abs(beyond) < settings.steady ? 'fits' : fails(steady) ? 'contradicts' : 'offset'
  return { verdict: verdict as 'contradicts' | 'too_few' | 'offset' | 'fits', steady, places: spots.length, outside: outside(0), own }
}

function compareReadings(readings: Reading[], factors: Factor[], draws: Draw[], power: number, band: Band) {
  const byBand = new Map<Band, Float64Array[]>()
  const judged = readings.map(({ given, at, router, ray }): Judged => {
    const noise = random(hash(`${keyOf(at)} ${keyOf(router)} ${given.band}`))
    const losses = byBand.get(given.band) ?? draws.map((draw) => lossesIn(factors, draw, given.band))
    byBand.set(given.band, losses)
    const { sigma } = ray.hits.length ? office.behind : office.open
    const open = power - openLoss(ray.metres, middle(given.band))
    const clean = Float64Array.from(losses, (own) => open - ray.hits.reduce((sum, h) => sum + own[h.factor], 0))
    const noisy = clean.map((v) => v + noise.normal() * sigma)
    const [low, estimated, high] = [0.05, 0.5, 0.95].map((q) => Math.round(quantile(noisy, q)))
    const residual = round(given.dbm - estimated, 1)
    const behind = ray.hits.map((h) => nameOf(factors[h.factor]))
    return {
      place: at,
      sigma,
      least: quantile(clean, 0),
      most: quantile(clean, 1),
      point: {
        given,
        at: flat(at.at),
        router: flat(router.at),
        estimatedDbm: estimated,
        low,
        high,
        residual,
        inside: given.dbm >= low && given.dbm <= high,
        ...(behind.length ? { behind } : {}),
        say: `${given.synthetic ? 'Made up, not measured:' : 'Measured'} ${given.dbm} dBm at ${flat(at.at).join(', ')}${given.band === band ? '' : ` on ${given.band} GHz`}, estimated ${estimated} (likely ${low} to ${high}): ${residual > 0 ? '+' : ''}${residual} dB.`,
      },
    }
  })
  const points = judged.map((j) => j.point)
  const own = judged.filter((j) => j.point.given.band === band)
  const [real, madeUp] = [false, true].map((synthetic) => judge(own.filter((j) => !!j.point.given.synthetic === synthetic)))
  const others = (Object.keys(bands) as Band[])
    .filter((b) => b !== band)
    .flatMap((b) => [false, true].map((synthetic) => judge(judged.filter((j) => j.point.given.band === b && !!j.point.given.synthetic === synthetic))))
  const against = [real, madeUp, ...others].find((j) => j.verdict === 'contradicts')
  const shifted = [real, madeUp, ...others].find((j) => j.verdict === 'offset')
  const verdict = against
    ? ('contradicts' as const)
    : shifted
      ? ('offset' as const)
      : real.own.length
        ? (real.verdict as 'fits' | 'too_few')
        : !own.length
          ? ('other_band' as const)
          : madeUp.verdict === 'fits'
            ? ('made_up' as const)
            : ('too_few' as const)
  const counted = (some: Judged[]) => {
    const synthetic = some.every((j) => j.point.given.synthetic) ? 'made-up ' : ''
    const own = [...new Set(some.map((j) => j.point.given.band))].sort()
    const on = own.length && own.join() !== band ? ` on ${list(own)} GHz` : ''
    return `${some.length} ${synthetic}reading${some.length === 1 ? '' : 's'}${on}`
  }
  const main = against ?? shifted ?? (real.own.length ? real : madeUp)
  const one = main.own.length === 1
  const worst = main.own.length ? main.own.map((j) => j.point).reduce((a, b) => (Math.abs(b.residual) > Math.abs(a.residual) ? b : a)) : points[0]
  const average = `${Math.abs(main.steady).toFixed(0)} dB ${main.steady < 0 ? 'weaker' : 'stronger'} than estimated`
  const says = {
    too_few: `${counted(main.own)} at ${main.places} place${main.places === 1 ? '' : 's'} cannot confirm or contradict the estimated coverage. Take readings in at least 3 places.`,
    fits: `${counted(main.own)}: ${main.own.length - main.outside} lie inside the estimated range, the middle one ${average}. They fit the estimated coverage at those places and say nothing about others.`,
    made_up: `${counted(main.own)} lie near the estimated coverage. They were made up, so they confirm nothing.`,
    other_band: `No reading is on ${band} GHz, so none can confirm the estimated coverage of these layouts.`,
    offset: `${counted(main.own)} are all about ${average}. The power, the phone or the band is not as assumed, so Kumo does not rank these layouts or say that any is enough.`,
    contradicts: `${counted(main.own)} contradict${one ? 's' : ''} the estimated coverage. The worst is ${Math.abs(worst.residual)} dB ${worst.residual < 0 ? 'weaker' : 'stronger'} than estimated${worst.behind ? `, behind ${list(worst.behind)}` : ''}. Something here is not as assumed, so Kumo does not rank these layouts or say that any is enough.`,
  }
  const elsewhere = judged.filter((j) => j.point.given.band !== band)
  return {
    count: points.length,
    places: main.places,
    synthetic: points.filter((p) => p.given.synthetic).length,
    otherBand: elsewhere.length,
    verdict,
    steadyResidualDb: round(main.steady, 1),
    outside: points.filter((p) => !p.inside).length,
    points,
    say: [
      says[verdict],
      ...(elsewhere.length ? [`${counted(elsewhere)} ${elsewhere.length === 1 ? 'is' : 'are'} on another band than these layouts and ${elsewhere.length === 1 ? 'does' : 'do'} not count as a fit.`] : []),
      ...(real.own.length && madeUp.own.length ? [`${counted(madeUp.own)} ${madeUp.own.length === 1 ? 'does' : 'do'} not count as a fit.`] : []),
    ],
  }
}

function rankByReadings(readings: Reading[], layouts: Layout[], targets: Target[], band: Band, trace: ReturnType<typeof tracer>['trace']) {
  const each = 3
  const measured: { layout: string; measuredDbm: number }[] = []
  for (const { name, routers } of layouts) {
    let weakest = Infinity
    for (const target of orderBy(targets, (t) => t.name)) {
      let best = -Infinity
      for (const router of routers) {
        const own = readings.filter(
          ({ given, at, router: heard }) =>
            given.band === band &&
            isBeside(heard, router.place, trace) &&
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
  const order = [...measured].sort((a, b) => b.measuredDbm - a.measuredDbm || (a.layout < b.layout ? -1 : 1))
  const synthetic = readings.some((r) => r.given.synthetic) ? ' Some of these readings are made up and prove nothing about a real home.' : ''
  return {
    possible: true as const,
    measured,
    say: `In the readings, the weakest target is at ${order.map((m) => `${m.measuredDbm} dBm for "${m.layout}"`).join(" and ")}, at those times, with that phone.${synthetic}`,
  }
}

function rank({
  layouts,
  scores,
  factors,
  draws,
  crossed,
  general,
  band,
  readings,
  unchecked,
  check,
  shifted,
}: {
  layouts: Layout[]
  scores: Float64Array[]
  factors: Factor[]
  draws: Draw[]
  crossed: Set<number>
  general: number[]
  band: Band
  readings: ReturnType<typeof compareReadings> | null
  unchecked: string[]
  check: PlacementCheck | undefined
  shifted: boolean
}) {
  const names = layouts.map((l) => `"${l.name}"`)
  if (layouts.length < 2)
    return { result: 'one_layout' as const, best: null, say: ['Only one layout was given, so there is nothing to rank.'] }
  const winners = draws.map((_, d) => {
    const best = Math.max(...scores.map((s) => s[d]))
    const near = scores.flatMap((s, l) => (best - s[d] < settings.tie ? [l] : []))
    return near.length === 1 ? near[0] : -1
  })
  const sharesIn = (test: (draw: Draw) => boolean) => {
    const own = winners.filter((_, d) => test(draws[d]))
    return layouts.map((_, l) => own.filter((w) => w === l).length / Math.max(1, own.length))
  }
  const all = sharesIn(() => true)
  const front = all.indexOf(Math.max(...all))
  const [together, apart] = [false, true].map((own) => sharesIn((draw) => draw.apart === own)[front])
  const sharesOf = (test: (draw: Draw) => boolean) => sharesIn((draw) => draw.apart === (apart < together) && test(draw))
  const wins = sharesOf(() => true)
  const middles = scores.map((s) => quantile(s, 0.5))
  const ordered = [...layouts.keys()].sort((a, b) => wins[b] - wins[a] || middles[b] - middles[a])
  const [best] = ordered
  const rival = ordered.slice(1).reduce((a, b) => (middles[b] > middles[a] ? b : a))
  const lead = quantile(scores[best].map((v, d) => v - scores[rival][d]), 0.5)
  const tests = factors.flatMap((factor, f) =>
    factor.choices.length > 1 && crossed.has(f)
      ? [{ factor, held: factor.choices.map(({ name }, c) => ({ is: name, wins: sharesOf((draw) => (factor.kind !== 'wall' || !draw.alike) && draw.picked[f] === c) })) }]
      : [],
  )
  const kinds = new Set(tests.map((t) => t.factor.kind))
  const alike = kinds.has('wall') ? unknownWall.map((is) => ({ is, wins: sharesOf((draw) => draw.alike === is) })) : []
  const least = (held: { wins: number[] }[]) => Math.min(...held.map((h) => h.wins[best]))

  const spreadOf = ({ held }: (typeof tests)[number]) => Math.max(...layouts.map((_, l) => Math.max(...held.map((h) => h.wins[l])) - Math.min(...held.map((h) => h.wins[l]))))
  const [top] = tests.sort((a, b) => spreadOf(b) - spreadOf(a) || (a.factor.key < b.factor.key ? -1 : 1))
  const floor = Math.min(1, ...tests.map((t) => least(t.held)), ...(alike.length ? [least(alike)] : []))
  const agrees = general[best] >= Math.max(...general) - 0.5
  const open = kinds.has('wall') || kinds.has('floor') || kinds.has('unseen')
  const close = lead < settings.alike
  const often = wins[best] >= settings.needed && floor >= settings.held
  const against = readings?.verdict === 'contradicts' ? 'readings_contradict' : readings?.verdict === 'offset' ? 'equipment_differs' : null
  const blocked = against ?? (unchecked.length ? 'join_unknown' : check ? 'join_loose' : null)
  const ranked = !blocked && often && !close && (agrees || !open)
  const spread = top ? spreadOf(top) : 0
  const leaderOf = (shares: number[]) => shares.indexOf(Math.max(...shares))
  const leaders = (least: number) => new Set(top?.held.filter((h) => Math.max(...h.wins) >= least).map((h) => leaderOf(h.wins)))
  const flips = spread >= 0.15 && leaders(settings.leans).size > 1
  const matters = spread >= 0.15 && leaders(settings.held).size > 0
  const decides = top && !blocked && (flips || matters) ? top : null
  const reason = ranked
    ? null
    : (blocked ?? (flips ? 'walls_decide' : matters && !often ? 'walls_matter' : close ? 'too_close' : often ? 'methods_differ' : 'not_often_enough'))
  const told = (held: { is: string; wins: number[] }[]) =>
    list(held.map(({ is, wins: own }) => (Math.max(...own) < 0.05 ? `${is}: no clear lead` : `${is}: ${names[leaderOf(own)]} in ${hundred(Math.max(...own))}`)))
  const byName = (own: number[]) => Object.fromEntries(layouts.map((l, n) => [l.name, round(own[n])]))
  const settles = {
    readings_contradict: 'To settle it, check the power, band and place of the router that was read, and what stands between it and the readings that differ most. Then read again.',
    equipment_differs: 'To settle it, find the real power and band of the router that was read, give them as equipment and compare again.',
    join_unknown: `To settle it, let Kumo work out where ${list(unchecked)} ${unchecked.length > 1 ? 'go' : 'goes'} with ./kumo places align PLACE RECORDING --to RECORDING --save, or leave ${unchecked.length > 1 ? 'them' : 'it'} out. Then compare again.`,
    join_loose: check ? `Check the marked part of ${check.wall} between ${check.from.name} and ${check.to.name}. Verify the positions in one recording or fit the recordings more closely, then compare again.` : '',
  }
  const settle = ranked
    ? null
    : blocked
      ? { look: null, measureAt: null, say: settles[blocked as keyof typeof settles] }
      : howToSettle(layouts, decides?.factor ?? null, [best, rival], band)
  const ties = 1 - wins.reduce((sum, w) => sum + w, 0)
  const percent = [...ordered.map((l) => `${names[l]} ${hundred(wins[l])}`), ...(ties >= 0.02 ? [`no difference in ${Math.round(ties * 100)}`] : [])]
  const varied = `trials that vary ${list([
    ...(kinds.has('wall') || kinds.has('unseen') ? ['the walls'] : []),
    ...(kinds.has('floor') ? ['the floor between storeys'] : []),
    ...(kinds.has('door') ? ['the doors'] : []),
    ...(shifted ? ['where the recordings meet'] : []),
    'the error of the method',
  ])}`
  const walled = [...crossed].some((f) => ['wall', 'floor', 'unseen'].includes(factors[f].kind))
  const stays = open
    ? `, and stays ahead whatever any one ${kinds.has('floor') ? (kinds.has('wall') ? 'wall or floor' : 'floor') : 'wall'} is made of`
    : walled
      ? ', with the walls and floors as given'
      : '. No wall stands between the routers and the targets'
  const why = {
    readings_contradict: 'Kumo cannot rank these layouts by estimated coverage, because the readings contradict the estimate.',
    equipment_differs: 'Kumo cannot rank these layouts by estimated coverage, because the readings show that the equipment is not as assumed.',
    join_unknown: `Kumo cannot rank these layouts by estimated coverage, because ${list(unchecked)} ${unchecked.length > 1 ? 'are' : 'is'} joined with an unknown error, so the walls and places all of this rests on may be off by any amount.`,
    join_loose: `Kumo cannot rank these layouts by estimated coverage because the placement error changes which walls a signal crosses. ${check ? crossingNote(check) : ''}`,
    walls_decide: decides ? `It turns on ${nameOf(decides.factor)}. Estimated by what it is: ${told(decides.held)}.` : '',
    walls_matter: decides ? `It depends most on ${nameOf(decides.factor)}. Estimated by what it is: ${told(decides.held)}.` : '',
    methods_differ: `The general office formula of ITU-R P.1238, which does not count walls, puts ${names[general.indexOf(Math.max(...general))]} first by estimated signal.`,
    too_close: `The estimated difference between the best two, about ${Math.max(0, lead).toFixed(0)} dB, is too small for a method that is often 4 to 5 dB out. Treat them as equal in estimated coverage until someone has measured.`,
    not_often_enough: `${names[best]} is estimated about ${lead.toFixed(0)} dB better in the middle trial, but it is ahead too seldom to rely on. Kumo ranks from 90 of 100.`,
  }
  if (blocked)
    return {
      result: 'cannot_rank' as const,
      best: null,
      reason: blocked,
      settle: settle as { look: null; measureAt: null; say: string },
      say: [why[blocked as keyof typeof why], ...(settle ? [settle.say] : [])],
    }
  return {
    result: ranked ? ('ranked' as const) : ('cannot_rank' as const),
    best: ranked ? layouts[best].name : null,
    ...(reason ? { reason } : {}),
    wins: ordered.map((l) => ({ layout: layouts[l].name, share: round(wins[l]) })),
    leadDb: round(lead, 0),
    leastWins: round(floor),
    ...(decides
      ? { decidedBy: { id: decides.factor.id, name: nameOf(decides.factor), kind: decides.factor.kind, changesOrder: flips, estimatedWins: decides.held.map(({ is, wins: own }) => ({ is, wins: byName(own) })) } }
      : {}),
    ...(alike.length ? { everyWall: alike.map(({ is, wins: own }) => ({ is, wins: byName(own) })) } : {}),
    generalFormula: { estimatedDbm: Object.fromEntries(layouts.map((l, n) => [l.name, Math.round(general[n])])), agrees },
    ...(settle ? { settle } : {}),
    say: ranked
      ? [`${names[best]} has the better estimated coverage. It comes out ahead in ${hundred(wins[best])} ${varied}${stays}. Its weakest target is estimated about ${lead.toFixed(0)} dB better.`]
      : [`Kumo cannot rank these layouts by estimated coverage. Ahead in ${varied}: ${list(percent)}.`, why[reason as keyof typeof why], ...(settle ? [settle.say] : [])],
  }
}

const nameOf = (factor: Factor) => (factor.solid ? nameWall(factor.solid) : factor.kind === 'door' ? `the doorway ${factor.id}` : factor.id)

function howToSettle(layouts: Layout[], factor: Factor | null, pair: number[], band: Band) {
  const sides = factor?.solid ? besideWall(factor.solid) : null
  if (factor && sides) {
    const drops = factor.choices.filter((c) => !isAbsent(c)).map((c) => ({ is: c.name, estimatedDropDb: Math.round(c.loss(band, 0.5)) }))
    return {
      look: `Look at ${factor.id} or knock on it: plasterboard sounds hollow, brick and concrete do not. Then compare again with walls.`,
      measureAt: sides.map(flat),
      drops,
      say: `To narrow it down, look at or knock on ${nameOf(factor)}. Or put a router on one side and read the signal at A (${flat(sides[0]).join(', ')}) and B (${flat(sides[1]).join(', ')}), either side of it. Beyond the change with distance, the estimated drop from one to the other is ${list(drops.map((d) => `${d.estimatedDropDb} dB for ${d.is}`))}. One reading can be 5 dB out, so take several.`,
    }
  }
  if (factor?.kind === 'floor')
    return {
      look: 'Look at the ceiling from below, for example at a lamp or a pipe, or ask whoever built it. Then compare again with floors.',
      measureAt: null,
      say: `To narrow it down, find out whether ${factor.id} is timber or concrete, for example where a pipe goes through it.`,
    }
  const places = orderBy(pair, (l) => layouts[l].name).map((l) => `"${layouts[l].name}"`)
  return {
    look: null,
    measureAt: null,
    say: `To settle it, try both: put the routers where ${places.join(' and then where ')} has them, and take 3 or more readings in each target with the same phone.`,
  }
}

function nameWall(solid: Solid) {
  const { grid, room, rooms } = solid.storey
  const [face] = solid.faces
  const beside = (away: number) => {
    const counts = new Map<number, number>()
    for (let at = face.low.at + 0.1; at < face.high.at; at += 0.1) {
      const k = cellAt(grid, [
        face.along[0] * at + face.normal[0] * (face.offset + away),
        face.along[1] * at + face.normal[1] * (face.offset + away),
      ])
      if (k >= 0 && room[k] >= 0) counts.set(room[k], (counts.get(room[k]) ?? 0) + 1)
    }
    const [most] = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])
    return most ? [rooms[most[0]].number] : []
  }
  const [near, far] = [beside(0.3), beside(-0.3 - solid.metres[1])]
  const both = [...near, ...far].sort((a, b) => a - b)
  if (both.length === 2) return both[0] === both[1] ? `a wall inside Room ${both[0]} (${solid.id})` : `the wall between Room ${both[0]} and Room ${both[1]} (${solid.id})`
  return both.length ? `a wall of Room ${both[0]} (${solid.id})` : `the wall ${solid.id}`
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
