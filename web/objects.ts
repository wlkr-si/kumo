import type { Scan, XYZ } from '../core/capture.ts'
import {
  describeObject,
  listObjects,
  type ObjectPick,
  type ObjectSet,
  pickObject,
  type RoomObject,
} from '../core/object.ts'
import { Refusal } from '../core/recording.ts'
import { owner } from './owner.ts'
import type { Scene } from './scene.ts'

type Described = ReturnType<typeof describeObject>
type Rect = [number, number, number, number]

const element = (tag: string, text: string, className = '') => {
  const made = document.createElement(tag)
  made.textContent = text
  made.className = className
  return made
}
const names = { width: 'Width', depth: 'Depth', height: 'Height', length: 'Length' }
const amount = ({ metres, atLeast, atMost }: Described['sizes'][number]) =>
  `${atLeast ? '≥ ' : atMost ? '≤ ' : ''}${metres.toFixed(2)}`

function short({ sizes, size }: Described) {
  if (!sizes.length) return `${[size[0], size[2], size[1]].map((v) => v.toFixed(2)).join(' × ')} m seen`
  return `${sizes.map(amount).join(' × ')} m`
}

export class Objects {
  private set: Promise<ObjectSet> | null = null
  private chosen: Described | null = null
  private choosing = owner()
  private tag: HTMLElement | null = null

  constructor(
    private page: { card: HTMLElement; tags: HTMLElement },
    private hooks: {
      scene: () => Scene | undefined
      read: () => Promise<ObjectSet>
      changed: () => void
    },
  ) {}

  get selected() {
    return this.chosen
  }

  private load() {
    if (!this.set) {
      const reading = this.hooks.read()
      this.set = reading
      reading.catch(() => {
        if (this.set === reading) this.set = null
      })
    }
    return this.set
  }

  async list() {
    return listObjects(await this.load())
  }

  async choose(scan: Scan, pick: ObjectPick) {
    const current = this.choosing.take()
    const set = await this.load()
    let object: RoomObject
    try {
      object = await pickObject(set, scan, pick)
    } catch (e) {
      const nearest = e instanceof Refusal && e.issue.code === 'ambiguous_point' && e.details.candidates
      if (!nearest) throw e
      object = await pickObject(set, scan, { id: (nearest as { id: string }[])[0].id })
    }
    if (!current()) return false
    this.chosen = describeObject(set, object)
    const corners = new Float32Array(9 * object.triangles.length)
    for (const [n, t] of object.triangles.entries())
      corners.set(set.corners.subarray(9 * t, 9 * t + 9), 9 * n)
    this.hooks.scene()?.highlight(corners)
    this.render()
    return true
  }

  drop() {
    this.choosing.drop()
    this.chosen = null
    this.hooks.scene()?.highlight(null)
    this.render()
  }

  clear() {
    this.set = null
    this.drop()
  }

  private render() {
    const { card, tags } = this.page
    const chosen = this.chosen
    card.hidden = !chosen
    this.tag?.remove()
    this.tag = null
    const list = card.querySelector('dl') as HTMLElement
    list.replaceChildren()
    this.hooks.changed()
    if (!chosen) return
    const row = (term: string, value: string, more = '') => {
      const data = element('dd', value)
      if (more) data.append(element('span', more, 'range'))
      list.append(element('dt', term), data)
    }
    ;(card.querySelector('h2') as HTMLElement).textContent = chosen.id
    for (const size of chosen.sizes)
      row(
        names[size.what],
        `${amount(size)} m`,
        size.atLeast || size.high === null ? '' : `${size.low.toFixed(2)} to ${size.high.toFixed(2)}`,
      )
    row(
      'Seen extent',
      `${[chosen.size[0], chosen.size[2], chosen.size[1]].map((v) => v.toFixed(2)).join(' × ')} m`,
    )
    const { observed, inferred } = chosen.selection
    const area = (metres: number) => `${metres.toFixed(2)} m²`
    row('Seen by a camera', area(observed.squareMetres))
    if (inferred.triangles) row('Inferred', area(inferred.squareMetres))
    if (chosen.sources.frames) row('Seen in', `${chosen.sources.frames.count} frames`)
    const { carries, doubt, leftOut } = chosen
    const notes = [
      doubt.triangles ? `${area(doubt.squareMetres)} of it may belong to something else.` : '',
      leftOut?.mayBelong ? 'Some surfaces inside or against it are not counted as part of it.' : '',
      carries.length
        ? `${carries.join(' and ')} ${carries.length === 1 ? 'stands' : 'stand'} on it and ${carries.length === 1 ? 'is' : 'are'} not included.`
        : '',
    ].filter(Boolean)
    const note = card.querySelector('p') as HTMLElement
    note.textContent = notes.join(' ')
    note.hidden = !notes.length
    this.tag = element('div', '', 'tag object-tag')
    this.tag.setAttribute('aria-hidden', 'true')
    this.tag.append(element('b', chosen.id), element('span', short(chosen)))
    tags.append(this.tag)
    this.hooks.scene()?.invalidate()
  }

  update(scene: Scene, [left, top, right, bottom]: Rect) {
    const { chosen, tag } = this
    if (!chosen || !tag) return
    const { min, max } = chosen.bounds
    const corners = Array.from({ length: 8 }, (_, i): XYZ => {
      const to = (k: number) => (i & (1 << k) ? max : min)[k]
      return [to(0), to(1), to(2)]
    })
    const seen = corners.flatMap((corner) => scene.segment(corner, corner)?.[0] ?? [])
    const span = (values: number[]) => [Math.min(...values), Math.max(...values)]
    const [x0, x1] = span(seen.map((p) => p.x))
    const [y0, y1] = span(seen.map((p) => p.y))
    tag.hidden = seen.length < 8 || x1 < 0 || x0 > right || y1 < 0 || y0 > bottom
    if (tag.hidden) return
    const w = tag.offsetWidth,
      h = tag.offsetHeight
    const x = Math.min(right - w, Math.max(left, (x0 + x1 - w) / 2))
    const below = y1 + 8
    const y = below + h <= bottom ? below : Math.max(top, y0 - h - 8)
    tag.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
  }
}
