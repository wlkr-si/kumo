import type { XYZ } from './capture.ts'
import { Refusal } from './select.ts'

export const productLimits = {
  leastMetres: 0.003,
  mostMetres: 10,
  parts: 40,
  legMetres: 0.05,
  insideMetres: 0.005,
} as const

const units = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048 } as const
type Unit = keyof typeof units
export type From = 'product' | 'stated' | 'assumed'
export type Length = { metres: number; given: string; from: From; words?: string }
export type Part = {
  name: string
  at: XYZ
  size: XYZ
  from: From | 'worked out'
  words?: string
  colour?: string
}
export type ProductSource = { url?: string; title?: string; read: string }
export const sides = ['width', 'depth', 'height'] as const
export type SideName = (typeof sides)[number]
export type Product = {
  name: string
  kind: string
  invented?: true
  source?: ProductSource
  size: Record<SideName, Length>
  parts: Part[]
  clearUnder?: { height?: Length; width?: Length }
  inUse?: { front: Length }
  seated?: true
  colour?: string
  material?: string
  light?: { colour: string }
}
export type Specification = Omit<Product, 'size'> & { size: Partial<Record<SideName, Length>> }
export type Where = {
  instead?: string
  wall?: string
  near?: [number, number]
  along?: number
  above?: string
  under?: string
  at?: [number, number]
  yawDegrees?: number
  flush?: 'left' | 'right'
  gap?: number
  height?: number
  shift?: { right?: number; front?: number; up?: number }
}

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new Refusal(code, message, 'request', details)
const invalid = (message: string) => refuse('invalid_product', message)
const tidy = (v: number) => Math.round(v * 1e6) / 1e6 + 0
const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function fields(value: unknown, where: string, keys: string[]) {
  if (!plain(value)) throw invalid(`${where} must be an object with ${keys.join(', ')}.`)
  const extra = Object.keys(value).find((key) => !keys.includes(key))
  if (extra !== undefined) throw invalid(`${where} has an unknown field "${extra}". Use ${keys.join(', ')}.`)
  return value
}

function text(value: unknown, where: string, most = 80) {
  const words = typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : ''
  if (!words || [...words].length > most || /\p{C}/u.test(words))
    throw invalid(`Give ${where} as text of 1 to ${most} characters.`)
  return words
}

function colourOf(value: unknown, where: string) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))
    throw invalid(`Give ${where} as a colour such as #c08a5a.`)
  return value.toLowerCase()
}

const amount = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?(?:[ -]\d+/\d+)?|\d+/\d+`
const unitWords = `mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|m|met(?:er|re)s?|in|inch|inches|ft|foot|feet|"|”|″|'|’|′`
const measures = () => new RegExp(`(${amount})\\s*(${unitWords})?(?![\\p{L}\\d])`, 'giu')

function unitOf(word: string | undefined): Unit | null {
  const w = word?.toLowerCase()
  if (!w) return null
  if (/^(mm|milli)/.test(w)) return 'mm'
  if (/^(cm|centi)/.test(w)) return 'cm'
  if (/^(in|"|”|″)/.test(w)) return 'in'
  if (/^(f|'|’|′)/.test(w)) return 'ft'
  return 'm'
}

function numberOf(written: string) {
  const [whole, fraction] = written.includes('/')
    ? (/^(?:(.*)[ -])?(\d+\/\d+)$/.exec(written)?.slice(1) ?? [])
    : [written]
  const base = whole ? Number(whole.replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(',', '.')) : 0
  if (!fraction) return base
  const [over, under] = fraction.split('/').map(Number)
  return base + over / under
}

function measuresIn(words: string) {
  const found = [...words.matchAll(measures())].map((m) => ({
    value: numberOf(m[1]),
    unit: unitOf(m[2]),
    at: m.index,
    end: m.index + m[0].length,
  }))
  const joined: { value: number; unit: Unit | null }[] = [...found]
  for (const [i, a] of found.entries()) {
    const b = found[i + 1]
    if (a.unit === 'ft' && b && (b.unit === 'in' || !b.unit) && !words.slice(a.end, b.at).trim())
      joined.push({ value: a.value * 12 + b.value, unit: 'in' })
  }
  return joined
}

function lengthOf(value: unknown, usual: Unit | null, where: string, sourced: boolean): Length {
  const given = plain(value) ? fields(value, where, ['value', 'unit', 'words', 'assumed']) : { value }
  const own = given.unit === undefined ? usual : (given.unit as Unit)
  if (own !== null && !Object.hasOwn(units, own))
    throw refuse('unknown_unit', `${where}: give the unit as ${Object.keys(units).join(', ')}.`)
  let measured: { value: number; unit: Unit | null }
  if (typeof given.value === 'number') measured = { value: given.value, unit: own }
  else if (typeof given.value === 'string') {
    const all = measuresIn(given.value)
    const [only] = all.slice(-1)
    if (!only || (all.length > 1 && !(all.length === 3 && only.unit === 'in')))
      throw invalid(`${where}: "${given.value}" is not one length. Give one, such as 160 cm or 62 1/2 in.`)
    measured = { value: only.value, unit: only.unit ?? own }
  } else
    throw invalid(
      `${where} needs a number with a unit, or text such as "160 cm". Leave it out if the source does not say.`,
    )
  const { value: number, unit } = measured
  if (!unit)
    throw refuse(
      'missing_unit',
      `${where} is ${number} without a unit. Read the unit in the source and give it, or set unit for the whole product. Do not guess it.`,
    )
  const metres = tidy(number * units[unit])
  if (!(metres >= productLimits.leastMetres && metres <= productLimits.mostMetres))
    throw refuse(
      'unlikely_size',
      `${where} comes to ${metres} m, which is not between ${productLimits.leastMetres} and ${productLimits.mostMetres} m. Check the number and its unit in the source.`,
    )
  const said = `${number} ${unit}`
  if (given.assumed !== undefined && typeof given.assumed !== 'boolean')
    throw invalid(`${where}: give assumed as true or leave it out.`)
  if (given.assumed) return { metres, given: said, from: 'assumed' }
  if (given.words === undefined) return { metres, given: said, from: 'stated' }
  const words = text(given.words, `the words of ${where}`, 300)
  const same = measuresIn(words).filter((m) => Math.abs(m.value - number) < 1e-6)
  if (!same.length)
    throw refuse(
      'words_do_not_match',
      `${where} is given as ${said}, but its words "${words}" do not say ${number}. Give the number and unit exactly as printed, and Kumo converts it.`,
    )
  if (!same.some((m) => !m.unit || m.unit === unit))
    throw refuse(
      'words_do_not_match',
      `${where} is given in ${unit}, but its words "${words}" say ${same[0].unit}. Give the unit as printed.`,
    )
  return { metres, given: said, from: sourced ? 'product' : 'stated', words }
}

function sourceOf(value: unknown): ProductSource {
  const s = fields(value, 'The product source', ['url', 'title', 'read'])
  if (s.url === undefined && s.title === undefined)
    throw invalid('The product source needs a url or a title, so the numbers can be checked again.')
  if (
    s.url !== undefined &&
    !(typeof s.url === 'string' && /^https?:\/\/\S+$/.test(s.url) && s.url.length <= 2000)
  )
    throw invalid('Give the product source url as a full http or https link.')
  if (typeof s.read !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.read) || Number.isNaN(Date.parse(s.read)))
    throw invalid('Give read as the date the source was read, such as 2026-12-24.')
  return {
    ...(s.url === undefined ? {} : { url: s.url as string }),
    ...(s.title === undefined ? {} : { title: text(s.title, 'the source title', 200) }),
    read: s.read,
  }
}

const three = (value: unknown): value is unknown[] => Array.isArray(value) && value.length === 3

export function readSpecification(value: unknown): Specification {
  const p = fields(value, 'A product', [
    'name',
    'kind',
    'invented',
    'source',
    'unit',
    'size',
    'parts',
    'clearUnder',
    'inUse',
    'seated',
    'colour',
    'material',
    'light',
  ])
  const name = text(p.name, 'the name of the product')
  const of = (what: string) => `The ${what} of "${name}"`
  const source = p.source === undefined ? undefined : sourceOf(p.source)
  const unit = p.unit === undefined ? null : (p.unit as Unit)
  if (unit !== null && !Object.hasOwn(units, unit))
    throw refuse('unknown_unit', `${of('unit')} must be one of ${Object.keys(units).join(', ')}.`)
  const length = (v: unknown, what: string) =>
    v === undefined || v === null ? undefined : lengthOf(v, unit, of(what), !!source)
  const raw = fields(p.size ?? {}, of('size'), [...sides])
  const size: Specification['size'] = {}
  for (const side of sides) {
    const found = length(raw[side], side)
    if (found) size[side] = found
  }
  const under = p.clearUnder === undefined ? {} : fields(p.clearUnder, of('clearUnder'), ['height', 'width'])
  const clearUnder = {
    height: length(under.height, 'clear height under it'),
    width: length(under.width, 'clear width under it'),
  }
  if (clearUnder.height && size.height && clearUnder.height.metres >= size.height.metres)
    throw refuse(
      'sizes_disagree',
      `${of('clear height under it')} is ${clearUnder.height.given}, which is not less than its whole height of ${size.height.given}. Read both again.`,
    )
  const front =
    p.inUse === undefined
      ? undefined
      : length(fields(p.inUse, of('inUse'), ['front']).front, 'space in front when used')
  if (
    p.parts !== undefined &&
    !(Array.isArray(p.parts) && p.parts.length && p.parts.length <= productLimits.parts)
  )
    throw invalid(`${of('parts')} must be a list of 1 to ${productLimits.parts} boxes.`)
  const parts = ((p.parts as unknown[]) ?? []).map((entry, i): Part => {
    const where = `part ${i + 1}`
    const e = fields(entry, of(where), ['name', 'at', 'size', 'words', 'assumed', 'colour'])
    if (!three(e.at) || !three(e.size))
      throw invalid(
        `${of(where)} needs at as [right, up, front] from the left bottom back corner of the product, and size as [width, height, depth], in the unit of the product.`,
      )
    const lengths = e.size.map(
      (v, k) => lengthOf(v, unit, of(`${where} ${['width', 'height', 'depth'][k]}`), !!source).metres,
    )
    const at = e.at.map((v, k) =>
      v === 0 ? 0 : lengthOf(v, unit, of(`${where} ${['right', 'up', 'front'][k]}`), !!source).metres,
    )
    return {
      name: text(e.name, of(`${where} name`)),
      at: at as XYZ,
      size: lengths as XYZ,
      from: e.assumed ? 'assumed' : e.words === undefined ? 'stated' : source ? 'product' : 'stated',
      ...(e.words === undefined ? {} : { words: text(e.words, of(`${where} words`), 300) }),
      ...(e.colour === undefined ? {} : { colour: colourOf(e.colour, of(`${where} colour`)) }),
    }
  })
  for (const flag of ['seated', 'invented'] as const)
    if (p[flag] !== undefined && typeof p[flag] !== 'boolean')
      throw invalid(`${of(flag)} must be true or false.`)
  const light = p.light === undefined ? undefined : fields(p.light, of('light'), ['colour'])
  return {
    name,
    kind: text(p.kind, of('kind')),
    ...(p.invented ? { invented: true as const } : {}),
    ...(source ? { source } : {}),
    size,
    parts,
    ...(clearUnder.height || clearUnder.width
      ? {
          clearUnder: {
            ...(clearUnder.height ? { height: clearUnder.height } : {}),
            ...(clearUnder.width ? { width: clearUnder.width } : {}),
          },
        }
      : {}),
    ...(front ? { inUse: { front } } : {}),
    ...(p.seated ? { seated: true as const } : {}),
    ...(p.colour === undefined ? {} : { colour: colourOf(p.colour, of('colour')) }),
    ...(p.material === undefined ? {} : { material: text(p.material, of('material')) }),
    ...(light ? { light: { colour: colourOf(light.colour, of('light colour')) } } : {}),
  }
}

export const missingSides = ({ size }: Specification) => sides.filter((side) => !size[side])

export function complete(spec: Specification): Product {
  const [missing] = missingSides(spec)
  if (missing) throw invalid(`The ${missing} of "${spec.name}" is missing.`)
  const product = { ...spec, size: spec.size as Product['size'] }
  const whole = [product.size.width, product.size.height, product.size.depth].map((l) => l.metres)
  for (const part of product.parts)
    for (let k = 0; k < 3; k++)
      if (
        part.at[k] < -productLimits.insideMetres ||
        part.at[k] + part.size[k] > whole[k] + productLimits.insideMetres
      )
        throw refuse(
          'sizes_disagree',
          `Part "${part.name}" of "${product.name}" reaches ${tidy(part.at[k] + part.size[k])} m ${['across', 'up', 'forward'][k]}, past the whole ${['width', 'height', 'depth'][k]} of ${whole[k]} m. Read the sizes again.`,
        )
  return product
}

export function partsOf({ size, parts, clearUnder, light }: Product): Part[] {
  if (parts.length) return parts
  const [w, h, d] = [size.width.metres, size.height.metres, size.depth.metres]
  const under = clearUnder?.height?.metres
  if (!under) return [{ name: light ? 'light' : 'whole', at: [0, 0, 0], size: [w, h, d], from: 'worked out' }]
  const leg = Math.min(productLimits.legMetres, w / 4, d / 4)
  return [
    { name: 'top', at: [0, under, 0], size: [w, tidy(h - under), d], from: 'worked out' },
    ...[
      [0, 0],
      [w - leg, 0],
      [0, d - leg],
      [w - leg, d - leg],
    ].map(
      ([x, z], i): Part => ({
        name: `leg ${i + 1}`,
        at: [tidy(x), 0, tidy(z)],
        size: [leg, under, leg],
        from: 'assumed',
      }),
    ),
  ]
}

export function dimensionsFrom({ size }: Product) {
  const all = sides.map((side) => size[side].from)
  return all.includes('assumed') ? 'assumed' : all.every((from) => from === 'product') ? 'product' : 'stated'
}

const isLength = (value: unknown): value is Length =>
  plain(value) &&
  typeof value.metres === 'number' &&
  value.metres >= productLimits.leastMetres &&
  value.metres <= productLimits.mostMetres &&
  typeof value.given === 'string' &&
  ['product', 'stated', 'assumed'].includes(value.from as string) &&
  (value.words === undefined || typeof value.words === 'string')

export function storedProduct(value: unknown, where: string): Product {
  const p = value as Partial<Product>
  const optional = (v: unknown) => v === undefined || isLength(v)
  const sound =
    plain(value) &&
    typeof p.name === 'string' &&
    typeof p.kind === 'string' &&
    plain(p.size) &&
    sides.every((side) => isLength(p.size?.[side])) &&
    Array.isArray(p.parts) &&
    p.parts.length <= productLimits.parts &&
    p.parts.every(
      (part) =>
        plain(part) &&
        typeof part.name === 'string' &&
        [part.at, part.size].every((v) => three(v) && v.every(Number.isFinite)) &&
        (part.size as XYZ).every((v) => v > 0),
    ) &&
    (p.clearUnder === undefined || (optional(p.clearUnder?.height) && optional(p.clearUnder?.width))) &&
    (p.inUse === undefined || isLength(p.inUse?.front)) &&
    [p.colour, p.light?.colour, ...p.parts.map((part) => part.colour)].every(
      (c) => c === undefined || /^#[0-9a-f]{6}$/.test(c as string),
    )
  if (!sound)
    throw invalid(
      `${where} has a product Kumo did not write. Give a specification to ./kumo fit place or place_products, which reads and checks it.`,
    )
  return complete(value as Product)
}

const whereKeys = [
  'instead',
  'wall',
  'near',
  'along',
  'above',
  'under',
  'at',
  'yawDegrees',
  'flush',
  'gap',
  'height',
  'shift',
]

export function readWhere(value: unknown, where: string): Where {
  const w = fields(value, where, whereKeys)
  const number = (v: unknown, what: string, least: number, most: number) => {
    if (typeof v !== 'number' || !(v >= least && v <= most))
      throw invalid(`${where}: give ${what} as metres from ${least} to ${most}.`)
    return tidy(v)
  }
  const starts = ['instead', 'wall', 'above', 'under', 'at'].filter((key) => w[key] !== undefined)
  if (starts.length !== 1)
    throw invalid(
      `${where} needs exactly one of instead (the ID of a thing it replaces), wall (a wall ID, with near or along), above or under (the ID of something placed before it), or at ([x, z] in the scan).`,
    )
  const place = (v: unknown, what: string) => {
    if (
      !Array.isArray(v) ||
      v.length !== 2 ||
      !v.every((n) => Number.isFinite(n) && Math.abs(n as number) <= 1000)
    )
      throw invalid(`${where}: give ${what} as [x, z] in metres in the scan.`)
    return v.map(tidy) as [number, number]
  }
  const id = (key: string) => {
    if (w[key] === undefined) return {}
    if (typeof w[key] !== 'string' || !w[key]) throw invalid(`${where}: give ${key} as an ID.`)
    return { [key]: w[key] as string }
  }
  if (w.wall !== undefined && (w.near === undefined) === (w.along === undefined) && w.flush === undefined)
    throw invalid(
      `${where}: with wall, give near as [x, z], or along as metres from the start of the wall to the middle of the item.`,
    )
  if (w.flush !== undefined && !(w.flush === 'left' || w.flush === 'right'))
    throw invalid(
      `${where}: give flush as left or right, the end of the item that touches the corner of the wall.`,
    )
  if (w.yawDegrees !== undefined && !(typeof w.yawDegrees === 'number' && Number.isFinite(w.yawDegrees)))
    throw invalid(`${where}: give yawDegrees as a number.`)
  const shift =
    w.shift === undefined ? undefined : fields(w.shift, `${where} shift`, ['right', 'front', 'up'])
  return {
    ...id('instead'),
    ...id('wall'),
    ...id('above'),
    ...id('under'),
    ...(w.at === undefined ? {} : { at: place(w.at, 'at') }),
    ...(w.near === undefined ? {} : { near: place(w.near, 'near') }),
    ...(w.along === undefined ? {} : { along: number(w.along, 'along', 0, 100) }),
    ...(w.yawDegrees === undefined ? {} : { yawDegrees: tidy(w.yawDegrees as number) }),
    ...(w.flush === undefined ? {} : { flush: w.flush as 'left' | 'right' }),
    ...(w.gap === undefined ? {} : { gap: number(w.gap, 'gap', 0, 5) }),
    ...(w.height === undefined ? {} : { height: number(w.height, 'height', 0, 10) }),
    ...(shift
      ? {
          shift: Object.fromEntries(
            Object.entries(shift).map(([key, v]) => [key, number(v, `shift ${key}`, -10, 10)]),
          ),
        }
      : {}),
  }
}
