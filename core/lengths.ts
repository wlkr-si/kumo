export const units = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048 } as const
export type Unit = keyof typeof units
export type Token = {
  kind: 'length' | 'number' | 'other' | 'unclear'
  value: number
  unit: Unit | null
  to?: number
  at: number
  end: number
}

const fractions: Record<string, string> = {
  '½': '1/2',
  '⅓': '1/3',
  '⅔': '2/3',
  '¼': '1/4',
  '¾': '3/4',
  '⅕': '1/5',
  '⅖': '2/5',
  '⅗': '3/5',
  '⅘': '4/5',
  '⅙': '1/6',
  '⅚': '5/6',
  '⅛': '1/8',
  '⅜': '3/8',
  '⅝': '5/8',
  '⅞': '7/8',
}
const small = '⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉'
const denominators = [2, 3, 4, 5, 6, 8, 10, 12, 16, 32, 64]

export function legible(words: string) {
  return words
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '')
    .replace(/[\s\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, ' ')
    .replace(/[\uff10-\uff19]/g, (c) => String(c.charCodeAt(0) - 0xff10))
    .replace(/[²³](?![⁄/])/g, (c) => (c === '²' ? '^2' : '^3'))
    .replace(/(\d?) ?([½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞])/g, (_, before, c) => `${before} ${fractions[c]}`)
    .replace(/(\d?)([⁰¹²³⁴⁵⁶⁷⁸⁹]+)[⁄/∕]([₀-₉\d]+)/g, (_, before, over, under) => {
      const digits = (text: string) =>
        [...text].map((c) => (small.includes(c) ? small.indexOf(c) % 10 : c)).join('')
      return `${before} ${digits(over)}/${digits(under)}`
    })
    .replace(/[⁄∕]/g, '/')
    .replace(/[\u2032\u2018\u2019\u201b\u02b9\u02bc\u00b4\u0060\uff07]/g, "'")
    .replace(/[\u2033\u201c\u201d\u201e\u201f\u02ba\uff02]|''/g, '"')
    .replace(/[\u2010\u2011\u2212\ufe63\uff0d]/g, '-')
    .replace(/[\u2012-\u2015]/g, '–')
    .trim()
}

const unitAt =
  /^ ?-?(millimet(?:er|re)s?|mms?|centimet(?:er|re)s?|cms?|met(?:er|re)s?|mtrs?|m|inch(?:es)?|ins?|foot|feet|ft)(?![\p{L}^])\.?|^ ?(["'])/iu
const unitOf = (word: string): Unit =>
  /^(mm|milli)/i.test(word)
    ? 'mm'
    : /^(cm|centi)/i.test(word)
      ? 'cm'
      : /^(in|")/i.test(word)
        ? 'in'
        : /^(f|')/i.test(word)
          ? 'ft'
          : 'm'
const strange =
  /^ ?(?:kgs?|g|grams?|lbs?|pounds?|oz|w|watts?|v|volts?|l|lit(?:er|re)s?|ml|hz|lm|lumens?|k|a|mah|years?|%|°|\$|€|£)(?![\p{L}])/iu
const digits =
  /^(?:(\d{1,3})((?:([ ,.])\d{3})(?:\3\d{3})*)(?!\d)(?:([.,])(\d+))?|(\d+)(?:([.,])(\d+))?|([.,])(\d+))/
const swiss = /^(\d{1,3})((?:'\d{3})+)(?= ?(?:mm|cm|m)(?!\p{L}))/iu

type Read = { values: number[]; long: number; clear: boolean }

function numberAt(text: string): Read | null {
  const grouped = swiss.exec(text)
  if (grouped)
    return {
      values: [Number(grouped[1] + grouped[2].replaceAll("'", ''))],
      long: grouped[0].length,
      clear: true,
    }
  const m = digits.exec(text)
  if (!m) return null
  let values: number[]
  if (m[1] !== undefined) {
    const [first, rest, mark, decimal, after] = [m[1], m[2], m[3], m[4], m[5]]
    const whole = Number(first + rest.replaceAll(mark, ''))
    if (decimal === mark) return { values: [], long: m[0].length, clear: false }
    if (decimal) values = [Number(`${whole}.${after}`)]
    else if (mark === ' ') values = first === '0' ? [] : [whole]
    else if (rest.length > 4) values = [whole]
    else
      values = first === '0' ? [Number(`0.${rest.slice(1)}`)] : [whole, Number(`${first}.${rest.slice(1)}`)]
  } else values = [Number(`${m[6] ?? '0'}.${m[8] ?? m[10] ?? '0'}`)]
  let long = m[0].length
  const plain = /^\d+$/.test(m[0])
  const over = /^( |-| -)?(\d+)\/(\d+)(?![\d/])/.exec(text.slice(long))
  const alone = plain ? /^\/(\d+)(?![\d/])/.exec(text.slice(long)) : null
  const proper = (a: number, b: number) => a < b && denominators.includes(b)
  if (plain && over?.[1] && proper(Number(over[2]), Number(over[3]))) {
    values = [values[0] + Number(over[2]) / Number(over[3])]
    long += over[0].length
  } else if (alone && proper(values[0], Number(alone[1]))) {
    values = [values[0] / Number(alone[1])]
    long += alone[0].length
  }
  return { values, long, clear: values.length > 0 && !/^[.,]\d/.test(text.slice(long)) }
}

const limits = [0.003, 10]
function chosen(values: number[], unit: Unit | null) {
  if (values.length < 2) return values
  if (!unit) return values
  if (unit === 'mm') return [values[0]]
  const likely = values.filter((v) => v * units[unit] >= limits[0] && v * units[unit] <= limits[1])
  return likely.length ? likely : values
}

const dimension = /(?:^|[^\p{L}])(?:w|d|h|l|b|t|ø|width|depth|height|length|wide|deep|high|x)$/iu
const between =
  /^ ?(?:\(?(?:w|d|h|l|b|t|wide|deep|high|long|width|depth|height|length)\b\)?\.? ?)?(?:x|×|\*|by|\/|–|-|to)(?= ?[\p{L}ø. ]{0,8}\d)/iu

type Raw = Token & { values: number[]; negative: boolean; range: boolean }

export function readLengths(words: string): { text: string; tokens: Token[] } {
  const text = legible(words)
  const raw: Raw[] = []
  for (let at = 0; at < text.length; ) {
    const start = /[\d.,]/.test(text[at]) && /^[.,]?\d/.test(text.slice(at))
    if (!start || (/[.,]/.test(text[at]) && /\d/.test(text[at - 1] ?? ''))) {
      at++
      continue
    }
    const read = numberAt(text.slice(at)) as Read
    const before = text.slice(0, at)
    const rest = text.slice(at + read.long)
    const unit = unitAt.exec(rest)
    const area = /^ ?(?:mm|cm|m|in|ft)(?:\^[23]|[23](?![\da-z]))/i.test(rest)
    const attached = /\p{L}$/u.test(before) && !dimension.test(before)
    const follows = /^\p{L}/u.test(rest) && !unit && !/^(?:w|d|h|l|b|t|x|by)(?!\p{L})/iu.test(rest)
    const other =
      area || strange.test(rest) || (attached && !raw.at(-1)?.unit) || (follows && /^[a-z]/i.test(rest))
    const known = !other && unit ? unitOf(unit[1] ?? unit[2]) : null
    const values = chosen(read.values, known)
    const tolerance = /(?:±|\+\/-|\+-) ?$/.test(before)
    raw.push({
      kind:
        other || tolerance
          ? 'other'
          : !read.clear || (known && values.length > 1)
            ? 'unclear'
            : known
              ? 'length'
              : 'number',
      values,
      value: values[0] ?? Number.NaN,
      unit: known,
      negative: /(?:^|[ (:=])-$/.test(before),
      range: false,
      at,
      end: at + read.long + (known && unit ? unit[0].length : 0),
    })
    at = (raw.at(-1) as Raw).end
  }
  const joined: Raw[] = []
  for (const one of raw) {
    const last = joined.at(-1)
    const gap = last ? text.slice(last.end, one.at) : ''
    const plain = one.kind === 'length' || one.kind === 'number'
    if (last && plain && last.kind === 'length' && /^(?: |, ?| ?- ?| and )?$/.test(gap)) {
      const feet = last.unit === 'ft' && (one.unit === 'in' || (!one.unit && one.value < 12))
      const metric =
        last.unit === 'm' && (one.unit === 'cm' || (!one.unit && !gap && one.value >= 10 && one.value < 100))
      if (feet || metric) {
        const value = feet ? last.value * 12 + one.value : last.value * 100 + one.value
        joined[joined.length - 1] = {
          ...last,
          value,
          values: [value],
          unit: feet ? 'in' : 'cm',
          end: one.end,
        }
        continue
      }
    }
    joined.push({ ...one })
  }
  for (let i = joined.length - 2; i >= 0; i--) {
    const [one, next] = [joined[i], joined[i + 1]]
    const gap = text.slice(one.end, next.at)
    if (!between.test(text.slice(one.end)) || gap.length > 14) continue
    if (one.kind === 'number' && next.unit) {
      one.values = chosen(one.values, next.unit)
      one.value = one.values[0]
      one.unit = next.unit
      one.kind = one.values.length > 1 ? 'unclear' : 'length'
    }
    if (/^ ?(?:–|-|to) ?$/i.test(gap) && one.unit === next.unit && next.value > one.value) one.range = true
  }
  return {
    text,
    tokens: joined.map(({ values, negative, range, ...one }, i) => ({
      ...one,
      kind: one.kind === 'number' && values.length > 1 ? 'unclear' : one.kind,
      value: negative && !joined[i - 1]?.range ? -one.value : one.value,
      ...(range ? { to: joined[i + 1].value } : {}),
    })),
  }
}

export type Match = 'same' | 'in range' | 'different' | 'unreadable'

export function wordsSay(words: string, value: number, unit: Unit): Match {
  const { text, tokens } = readLengths(words)
  const metres = value * units[unit]
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 + 1e-9 * Math.abs(b)
  const header =
    /[([](mm|cm|m|in|inch|inches|ft|feet|")[)\]]|\b(?:in|all) (mm|cm|inches|feet|millimet(?:er|re)s|centimet(?:er|re)s)\b/i.exec(
      text,
    )
  const stated = header ? unitOf(header[1] ?? header[2]) : null
  const inMetres = (one: Token) => one.value * units[one.unit ?? stated ?? unit]
  const usable = tokens.filter((one) => one.kind === 'length' || one.kind === 'number')
  const same = usable.filter((one) => near(inMetres(one), metres))
  if (same.some((one) => one.unit) || (same.length && !usable.some((one) => one.unit))) return 'same'
  if (same.length) return 'unreadable'
  if (
    usable.some(
      (one) =>
        one.to !== undefined && inMetres(one) < metres && one.to * units[one.unit ?? stated ?? unit] > metres,
    )
  )
    return 'in range'
  return tokens.length && !tokens.some((one) => one.kind === 'unclear') ? 'different' : 'unreadable'
}
