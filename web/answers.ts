import { type SizeAnswer, sameSizeReference } from '../core/answer.ts'
import type { XYZ } from '../core/capture.ts'
import { drawnPick, type RoomPicture } from '../core/view.ts'
import { owner } from './owner.ts'
import { drawPicture, loadPicture, type Mark, shape, type Shown } from './picture.ts'
import type { Scene, Screen } from './scene.ts'

export type Shot = { blob: Blob; meta: RoomPicture }
type Item = {
  id: number
  result: SizeAnswer
  pick: number
  lines: { a: XYZ; b: XYZ; role: 'span' | 'measured' | 'guide'; el: Element[] }[]
  rings: { at: XYZ; toward: XYZ; el: Element; text: Element }[]
  leader: Element
  group: Element
  tag: HTMLButtonElement
  place: number
}
type Loaded = { shown: Shown; marks: Mark[] }
type Evidence =
  | { status: 'loading'; pick: number }
  | { status: 'ready'; pick: number; pictures: Loaded[] }
  | { status: 'error'; pick: number; message: string }

export function lengthText(metres: number) {
  if (metres < 0.01) return `${(metres * 1000).toFixed(1)} mm`
  return `${metres.toFixed(metres < 10 ? 3 : 2)} m`
}
export function imperialText(metres: number) {
  const inches = metres / 0.0254
  if (inches < 120) return `${inches.toFixed(inches < 1 ? 2 : 1)} in`
  const tenths = Math.round(inches * 10)
  return `${Math.floor(tenths / 120)} ft ${((tenths % 120) / 10).toFixed(1)} in`
}
export function rangeText({ range }: SizeAnswer) {
  const { low, high, plusMinus } = range as SizeAnswer['range'] & { plusMinus?: number }
  const lopsided = plusMinus === undefined ? ', lopsided' : ''
  if (high < 0.01) return `${(low * 1000).toFixed(1)} to ${(high * 1000).toFixed(1)} mm${lopsided}`
  const digits = high < 10 ? 3 : 2
  return `${low.toFixed(digits)} to ${high.toFixed(digits)} m${lopsided}`
}
const verdicts = { yes: 'fits', no: 'does not fit', too_close: 'is too close to call' }
const kinds = { line: 'Length', up: 'Height', level: 'Level' }
export function verdictText({ fit }: SizeAnswer) {
  return fit
    ? `${lengthText(fit.metres).replace(/\.?0+ m$/, ' m')} ${verdicts[fit.answer as keyof typeof verdicts]}`
    : ''
}
export function reasonText({ reasons, picks }: SizeAnswer) {
  return reasons
    .map((reason) => reason.replace(/\.$/, ''))
    .join('. ')
    .replaceAll(/\bPair (\d+)/g, 'Pick $1')
    .replaceAll(/--([ab]) (\d+)/g, (_, end, n) =>
      picks.length > 1 ? `${end.toUpperCase()} in pick ${n}` : end.toUpperCase(),
    )
}

const element = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = '') => {
  const el = document.createElement(name)
  el.className = className
  el.textContent = text
  return el
}

type Rect = [number, number, number, number]
const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
function crossing([a, b]: [Screen, Screen], [x0, y0, x1, y1]: Rect) {
  let from = 0,
    to = 1
  for (const [start, delta, low, high] of [
    [a.x, b.x - a.x, x0, x1],
    [a.y, b.y - a.y, y0, y1],
  ]) {
    if (Math.abs(delta) < 1e-6) {
      if (start < low || start > high) return 0
      continue
    }
    const t = [(low - start) / delta, (high - start) / delta].sort((p, q) => p - q)
    from = Math.max(from, t[0])
    to = Math.min(to, t[1])
  }
  return Math.max(0, to - from) * Math.hypot(b.x - a.x, b.y - a.y)
}

function longer([a, b]: [Screen, Screen], extra: number): [Screen, Screen] {
  const size = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const x = ((b.x - a.x) * extra) / size,
    y = ((b.y - a.y) * extra) / size
  return [
    { x: a.x - x, y: a.y - y },
    { x: b.x + x, y: b.y + y },
  ]
}

export class Answers {
  private items: Item[] = []
  private chosen: Item | null = null
  private evidence: Evidence | null = null
  private selecting = owner()
  private close = false
  private next = 1

  constructor(
    private stage: { lines: SVGElement; tags: HTMLElement },
    private list: HTMLElement,
    private hooks: {
      scene: () => Scene | undefined
      shot: (frame: number) => Promise<Shot>
      from: (frame: number) => XYZ | null
      changed: () => void
    },
  ) {}

  get count() {
    return this.items.length
  }
  get selected() {
    return this.chosen?.id ?? null
  }

  claim() {
    return this.selecting.take()
  }

  find(reference: SizeAnswer['reference']) {
    return this.items.find((item) => sameSizeReference(item.result.reference, reference))?.id
  }

  add(result: SizeAnswer) {
    const known = this.find(result.reference)
    if (known !== undefined) return known
    const item = this.build(this.next++, result)
    this.items.push(item)
    this.render()
    return item.id
  }

  clear() {
    this.items = []
    this.chosen = null
    this.next = 1
    this.keep(null)
    this.stage.lines.replaceChildren()
    this.stage.tags.replaceChildren()
    this.render()
  }

  private keep(next: Evidence | null) {
    if (this.evidence?.status === 'ready')
      for (const { shown } of this.evidence.pictures) URL.revokeObjectURL(shown.url)
    this.evidence = next
  }

  private build(id: number, result: SizeAnswer): Item {
    const group = shape('g')
    const tag = element('button', 'tag')
    tag.type = 'button'
    tag.tabIndex = -1
    tag.setAttribute('aria-hidden', 'true')
    tag.append(element('b', '', lengthText(result.metres)), element('span', 'tag-range', rangeText(result)))
    if (result.fit) tag.append(element('span', 'tag-fit', verdictText(result)))
    if (result.confidence === 'low') tag.append(element('span', 'tag-low', 'Low confidence'))
    tag.onclick = () => {
      void this.select(this.chosen?.id === id ? null : id, { look: 'fly' })
      this.list.querySelector('[data-selected]')?.scrollIntoView({ block: 'start' })
    }
    for (const el of [group, tag]) el.setAttribute('data-confidence', result.confidence)
    this.stage.lines.append(group)
    this.stage.tags.append(tag)
    const item: Item = {
      id,
      result,
      pick: 0,
      lines: [],
      rings: [],
      leader: group,
      group,
      tag,
      place: -1,
    }
    this.trace(item, drawnPick(result))
    return item
  }

  private trace(item: Item, pick: number) {
    const { result, group } = item
    const { a, b } = result.picks[pick]
    const A = a.world as XYZ,
      B = b.world as XYZ
    const lines: { a: XYZ; b: XYZ; role: Item['lines'][number]['role'] }[] = []
    const bent = Math.abs(result.picks[pick].line - result.metres) > Math.max(0.01, result.metres * 0.015)
    if (result.along !== 'line' && bent) {
      const [low, high] = A[1] < B[1] ? [A, B] : [B, A]
      const corner: XYZ = result.along === 'up' ? [low[0], high[1], low[2]] : [high[0], low[1], high[2]]
      lines.push(
        { a: A, b: B, role: 'span' },
        { a: high, b: corner, role: 'guide' },
        { a: low, b: corner, role: 'measured' },
      )
    } else lines.push({ a: A, b: B, role: 'measured' })
    group.replaceChildren()
    const leader = shape('line', { class: 'leader' })
    group.append(leader)
    const drawn = lines.map((line) => {
      const el = [
        shape('line', { class: `casing ${line.role}` }),
        shape('line', { class: `ink ${line.role}` }),
      ]
      group.append(...el)
      return { ...line, el }
    })
    const rings = (
      [
        [A, B, 'A'],
        [B, A, 'B'],
      ] as [XYZ, XYZ, string][]
    ).map(([at, toward, name]) => {
      const el = shape('g')
      el.append(shape('circle', { r: 5, class: 'casing' }), shape('circle', { r: 5, class: 'ink' }))
      const text = shape('text')
      text.textContent = name
      group.append(el, text)
      return { at, toward, el, text }
    })
    Object.assign(item, { pick, lines: drawn, rings, leader })
  }

  async select(
    id: number | null,
    {
      pick,
      look,
      zoom,
      claim = this.claim(),
    }: { pick?: number; look?: 'fly' | 'jump'; zoom?: boolean; claim?: () => boolean } = {},
  ) {
    if (!claim()) return false
    const item = this.items.find((entry) => entry.id === id) ?? null
    this.close = zoom ?? (item === this.chosen && this.close)
    this.chosen = item
    if (!item) {
      this.keep(null)
      this.render()
      return true
    }
    const wanted = pick ?? drawnPick(item.result)
    const { a, b } = item.result.picks[wanted]
    const mine: Evidence = { status: 'loading', pick: wanted }
    this.trace(item, wanted)
    this.keep(mine)
    this.render()
    if (look)
      this.hooks.scene()?.focus([a.world as XYZ, b.world as XYZ], this.hooks.from(a.frame), look === 'fly')
    const pictures: Loaded[] = []
    let failure = ''
    try {
      for (const frame of new Set([a.frame, b.frame])) {
        const { blob, meta } = await this.hooks.shot(frame)
        if (this.evidence !== mine) break
        const shown = await loadPicture(blob, meta)
        const marks = [
          { ...a, name: 'A' },
          { ...b, name: 'B' },
        ].filter((m) => m.frame === frame)
        pictures.push({ shown, marks: marks.map(({ x, y, name }) => ({ x, y, name })) })
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : 'Could not read the picture.'
    }
    const showing = this.evidence === mine
    if (failure || !showing) for (const { shown } of pictures) URL.revokeObjectURL(shown.url)
    if (!showing) return false
    this.keep(
      failure
        ? { status: 'error', pick: wanted, message: failure }
        : { status: 'ready', pick: wanted, pictures },
    )
    this.render()
    return claim()
  }

  picks(id: number) {
    return this.items.find((entry) => entry.id === id)?.result.picks.length ?? 0
  }

  snapshot() {
    const evidence = this.evidence
    return {
      answers: this.items.map(({ id, result, pick }) => ({
        id,
        selected: id === this.selected,
        metres: result.metres,
        inches: result.inches,
        along: result.along,
        range: result.range,
        confidence: result.confidence,
        reasons: result.reasons,
        fit: result.fit ?? null,
        views: result.views,
        drawn: { pick, a: result.picks[pick].a.world, b: result.picks[pick].b.world },
        label: {
          length: lengthText(result.metres),
          range: rangeText(result),
          fit: verdictText(result) || null,
        },
        picks: result.picks,
        reference: result.reference,
      })),
      selectedAnswer: this.selected,
      answerPictures:
        evidence?.status === 'ready'
          ? {
              status: evidence.status,
              pick: evidence.pick,
              zoomed: this.close,
              pictures: evidence.pictures.map(({ shown, marks }) => ({ ...shown.meta, marks })),
            }
          : evidence,
    }
  }

  zoom(close: boolean) {
    this.close = close
    this.render()
  }

  private render() {
    const focused = document.activeElement?.closest<HTMLElement>('[data-control]')?.dataset.control
    this.list.replaceChildren(...this.items.map((item) => this.card(item)))
    if (focused)
      this.list.querySelector<HTMLElement>(`[data-control="${focused}"]`)?.focus({ preventScroll: true })
    for (const item of this.items) {
      const on = item === this.chosen
      for (const el of [item.group, item.tag]) el.toggleAttribute('data-selected', on)
      if (on) this.stage.lines.append(item.group)
    }
    this.hooks.changed()
    this.hooks.scene()?.invalidate()
  }

  private card(item: Item) {
    const { id, result } = item
    const on = item === this.chosen
    const card = element('li', 'answer')
    card.toggleAttribute('data-selected', on)
    card.dataset.confidence = result.confidence
    const head = element('button', 'answer-head')
    head.type = 'button'
    head.dataset.control = `answer-${id}`
    head.setAttribute('aria-expanded', String(on))
    head.append(
      element('b', '', lengthText(result.metres)),
      element('span', 'alt', imperialText(result.metres)),
      element('span', 'kind', kinds[result.along]),
      element('span', 'range', `Likely ${rangeText(result)}`),
    )
    if (result.fit) {
      const fit = element('span', 'fit', verdictText(result))
      fit.dataset.fit = result.fit.answer
      head.append(fit)
    }
    if (result.confidence === 'low')
      head.append(element('span', 'low', `Low confidence: ${reasonText(result)}`))
    head.onclick = () => void this.select(on ? null : id, { look: 'fly' })
    card.append(head)
    if (on) card.append(this.figure(item))
    return card
  }

  private figure(item: Item) {
    const figure = element('figure', 'evidence')
    const evidence = this.evidence
    const strip = element('div', 'pictures')
    if (evidence?.status === 'ready')
      for (const { shown, marks } of evidence.pictures) {
        const { width, height, frame, time } = shown.meta
        const cell = element('div')
        const open = element('button', 'picture')
        open.type = 'button'
        open.dataset.control = `picture-${frame}`
        open.style.aspectRatio = `${width} / ${height}`
        open.setAttribute('aria-label', this.close ? 'Show the whole picture' : 'Zoom to the marks')
        open.append(drawPicture(shown, marks, this.close))
        open.onclick = () => this.zoom(!this.close)
        cell.append(open, element('span', 'when', `Frame ${frame} · ${time.toFixed(2)} s`))
        strip.append(cell)
      }
    else strip.append(element('div', 'waiting', evidence?.status === 'error' ? evidence.message : ''))
    figure.append(strip)
    const { picks } = item.result
    if (picks.length > 1) {
      const choices = element('figcaption')
      for (const i of picks.keys()) {
        const b = element('button', '', `Pick ${i + 1}`)
        b.type = 'button'
        b.dataset.control = `pick-${i}`
        b.setAttribute('aria-pressed', String(i === item.pick))
        b.onclick = () => void this.select(item.id, { pick: i })
        choices.append(b)
      }
      figure.append(choices)
    }
    return figure
  }

  update(scene: Scene, bounds: Rect) {
    const items = [...this.items].sort((p, q) => Number(q === this.chosen) - Number(p === this.chosen))
    const seen = items.map((item) => item.lines.map((line) => scene.segment(line.a, line.b)))
    const segments = seen.flat().flatMap((s) => (s ? [longer(s, 26)] : []))
    const placed: Rect[] = []
    for (const [index, item] of items.entries()) {
      for (const [i, { el }] of item.lines.entries()) {
        const s = seen[index][i]
        for (const line of el) {
          line.toggleAttribute('hidden', !s)
          if (!s) continue
          for (const [name, v] of Object.entries({ x1: s[0].x, y1: s[0].y, x2: s[1].x, y2: s[1].y }))
            line.setAttribute(name, v.toFixed(1))
        }
      }
      for (const { at, toward, el, text } of item.rings) {
        const s = scene.segment(at, at)
        el.toggleAttribute('hidden', !s)
        text.toggleAttribute('hidden', !s)
        const along = scene.segment(at, toward)
        if (!s || !along) continue
        el.setAttribute('transform', `translate(${s[0].x.toFixed(1)} ${s[0].y.toFixed(1)})`)
        const dx = along[0].x - along[1].x,
          dy = along[0].y - along[1].y
        const size = Math.hypot(dx, dy) || 1
        text.setAttribute('x', (s[0].x + (17 * dx) / size).toFixed(1))
        text.setAttribute('y', (s[0].y + (17 * dy) / size + 5).toFixed(1))
      }
      const main = seen[index][item.lines.findIndex((l) => l.role === 'measured')]
      const middle = main && { x: (main[0].x + main[1].x) / 2, y: (main[0].y + main[1].y) / 2 }
      const near =
        middle && middle.x > 0 && middle.y > 0 && middle.x < bounds[2] + 12 && middle.y < bounds[3] + 14
      const visible = main && (near || (item === this.chosen && crossing(main, bounds) > 0))
      item.tag.toggleAttribute('hidden', !visible)
      item.leader.toggleAttribute('hidden', !visible)
      if (main && visible) placed.push(this.settle(item, main, segments, placed, bounds))
    }
  }

  private settle(
    item: Item,
    [a, b]: [Screen, Screen],
    segments: [Screen, Screen][],
    placed: Rect[],
    bounds: Rect,
  ): Rect {
    const w = item.tag.offsetWidth,
      h = item.tag.offsetHeight
    const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    const size = Math.hypot(b.x - a.x, b.y - a.y)
    const slope = size > 4 ? Math.atan2(b.y - a.y, b.x - a.x) : 0
    let best = { cost: Infinity, x: 0, y: 0, place: 0 }
    for (let place = 0; place < 24; place++) {
      const angle = slope - Math.PI / 2 + ((place % 8) * Math.PI) / 4
      const gap = [24, 60, 110][place >> 3]
      const dx = Math.cos(angle),
        dy = Math.sin(angle)
      const out = gap + Math.min(w / 2 / Math.max(1e-6, Math.abs(dx)), h / 2 / Math.max(1e-6, Math.abs(dy)))
      const x = Math.min(bounds[2] - w / 2, Math.max(bounds[0] + w / 2, middle.x + dx * out)),
        y = Math.min(bounds[3] - h / 2, Math.max(bounds[1] + h / 2, middle.y + dy * out))
      const rect: Rect = [x - w / 2 - 6, y - h / 2 - 6, x + w / 2 + 6, y + h / 2 + 6]
      let cost =
        gap * 0.4 + (item.result.along !== 'up' && dy < 0 ? 14 : 0) + (place === item.place ? -45 : 0)
      for (const other of placed) cost += overlap(rect, other) * 2
      for (const segment of segments) cost += crossing(segment, rect) * 6
      if (cost < best.cost) best = { cost, x, y, place }
    }
    item.place = best.place
    item.tag.style.transform = `translate(${Math.round(best.x - w / 2)}px, ${Math.round(best.y - h / 2)}px)`
    const near = {
      x: Math.min(best.x + w / 2, Math.max(best.x - w / 2, middle.x)),
      y: Math.min(best.y + h / 2, Math.max(best.y - h / 2, middle.y)),
    }
    for (const [name, v] of Object.entries({ x1: middle.x, y1: middle.y, x2: near.x, y2: near.y }))
      item.leader.setAttribute(name, v.toFixed(1))
    return [best.x - w / 2 - 6, best.y - h / 2 - 6, best.x + w / 2 + 6, best.y + h / 2 + 6]
  }
}
