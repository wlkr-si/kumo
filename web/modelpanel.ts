import { previewLocation } from '../core/homepoints.ts'
import type { ModelInfo } from '../core/modelasset.ts'
import type { ModelFrame, ModelHit, viewpoints } from '../core/modelview.ts'
import { Refusal } from '../core/select.ts'
import { type Pixel, toStored } from '../core/upright.ts'
import { decode } from './page.ts'

export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
export const text = (id: string, s: string) => {
  el(id).textContent = s
}
export const pressed = (node: HTMLElement, selected: boolean) =>
  node.setAttribute('aria-pressed', String(selected))
export const stamp = (time: number) =>
  `${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, '0')}`

type Focus = (at: ModelFrame) => void
type Kind = 'supporting' | 'conflicting' | 'texture'
const same = (a: ModelFrame, b: ModelFrame) => a.recordingId === b.recordingId && a.frame === b.frame

export function panel(info: ModelInfo, previews: boolean, tour: ReturnType<typeof viewpoints>, visit: Focus) {
  const sources = info.sources.map((s) => info.cameras.filter((c) => c.recordingId === s.recordingId))
  const source = (at: ModelFrame) => info.sources.findIndex((s) => s.recordingId === at.recordingId)
  async function preview(at: ModelFrame, canvas: HTMLCanvasElement, pixel?: Pixel) {
    const s = source(at)
    const j = sources[s].findIndex((f) => same(at, f))
    if (j < 0) return false
    const f = sources[s][j]
    const { id, x, y, width, height } = previewLocation(s, j, {
      width: f.depthWidth,
      height: f.depthHeight,
      step: f.stride,
    })
    const image = await createImageBitmap(new Blob([decode(id)], { type: 'image/jpeg' }), x, y, width, height)
    try {
      canvas.width = f.turn % 180 ? height : width
      canvas.height = f.turn % 180 ? width : height
      const ctx = canvas.getContext('2d')
      if (!ctx) return false
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.rotate((f.turn * Math.PI) / 180)
      ctx.drawImage(image, -width / 2, -height / 2)
      if (pixel) {
        const [u, v] = toStored(f, f.turn, pixel)
        ctx.beginPath()
        ctx.arc(
          ((u + 0.5) * width) / f.imageWidth - width / 2,
          ((v + 0.5) * height) / f.imageHeight - height / 2,
          7,
          0,
          Math.PI * 2,
        )
        ctx.lineWidth = 4
        ctx.strokeStyle = '#101211'
        ctx.stroke()
        ctx.lineWidth = 2
        ctx.strokeStyle = '#99fbd4'
        ctx.stroke()
      }
      return true
    } finally {
      image.close()
    }
  }
  let chosen: ModelHit | null = null
  let active: Kind = 'supporting'
  let generation = 0
  let listed: number | null | undefined
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-show]'))
  const stops = new Map<HTMLButtonElement, ModelFrame>()
  function list(floor: number | null, current?: ModelFrame) {
    if (listed !== floor) {
      listed = floor
      const stopList = el('stops')
      stopList.replaceChildren()
      stops.clear()
      text('level', floor === null ? 'All floors' : `Floor ${floor}`)
      for (const f of tour.filter((t) => floor === null || t.floor === floor)) {
        const b = document.createElement('button')
        b.type = 'button'
        b.onclick = () => visit(f)
        const from = `Walk ${source(f) + 1} · ${stamp(f.time)}`
        b.title = from
        b.setAttribute('aria-label', f.label ? `${f.label}, ${from}` : from)
        if (previews) {
          const canvas = document.createElement('canvas')
          b.append(canvas)
          preview(f, canvas).catch(() => canvas.remove())
        }
        const label = document.createElement('span')
        label.textContent = f.label ?? from
        if (f.label) label.className = 'named'
        b.append(label)
        stopList.append(b)
        stops.set(b, f)
      }
      text('inside-title', stops.size ? 'Step inside' : 'Inspect a point')
    }
    for (const [button, f] of stops) pressed(button, !!current && same(f, current))
  }
  function reference(kind: Kind) {
    const entry = chosen?.[kind]
    if (!entry?.recordingId) return null
    return {
      recordingId: entry.recordingId,
      frame: entry.frame,
      time: entry.time,
      pixel: entry.pixel,
      photo: 'photo' in entry ? entry.photo.pixel : entry.pixel,
    }
  }
  async function show(kind: Kind) {
    const frame = reference(kind)
    if (!frame)
      throw new Refusal('missing_observation', 'Choose an available depth or colour example.', 'request')
    active = kind
    const request = ++generation
    for (const b of buttons) {
      const which = b.dataset.show as Kind
      b.disabled = !reference(which)
      pressed(b, kind === which)
    }
    text('walk-name', `Walk ${source(frame) + 1} · ${stamp(frame.time)}`)
    text('frame', String(frame.frame))
    text('pixel', frame.pixel.join(', '))
    text('grid', kind === 'texture' ? 'Photo pixel' : 'Depth pixel')
    for (const n of document.querySelectorAll<HTMLElement>('.reading')) n.hidden = kind === 'texture'
    if (kind !== 'texture') text('metres', `${chosen?.[kind]?.depthMetres.toFixed(3)} m`)
    const caption =
      kind === 'texture'
        ? chosen?.texture?.supplemental
          ? 'Extra photo for colour'
          : 'Photo used for colour'
        : kind === 'conflicting'
          ? 'View that saw farther'
          : chosen?.foreground
            ? 'Corner of a depth patch'
            : 'Depth at a nearby vertex'
    text('picture-kind', caption)
    const current = el('photo')
    current.hidden = true
    if (previews) {
      const canvas = document.createElement('canvas')
      canvas.id = 'photo'
      canvas.setAttribute('aria-label', caption)
      const ready = await preview(frame, canvas, frame.photo).catch(() => false)
      if (request !== generation) return
      if (ready) {
        current.replaceWith(canvas)
        text('picture-kind', `${caption} · preview`)
      } else text('picture-kind', 'Preview unavailable')
    }
  }
  function clear() {
    generation++
    chosen = null
    el('inside').hidden = false
    el('probe').hidden = true
    el('copy-text').hidden = true
  }
  async function select(point: ModelHit) {
    chosen = point
    el('inside').hidden = true
    el('probe').hidden = false
    text('copy', 'Copy point')
    el('copy-text').hidden = true
    text('coordinates', `${point.position.map((v) => v.toFixed(2)).join(', ')} m`)
    const { least, most, conflicts } = point.observations
    text('seen', least === most ? String(least) : `${least}–${most}`)
    text('conflicts', String(conflicts))
    el('caution').hidden = !conflicts
    await show('supporting')
  }
  el('visit').onclick = () => {
    const f = reference(active)
    if (f) visit(f)
  }
  for (const b of buttons) b.onclick = () => void show(b.dataset.show as Kind)
  el('copy').onclick = async () => {
    if (!chosen) return
    const data = JSON.stringify(chosen, null, 2)
    try {
      await navigator.clipboard.writeText(data)
      text('copy', 'Copied')
    } catch {
      const field = el<HTMLTextAreaElement>('copy-text')
      field.value = data
      field.hidden = false
      field.select()
    }
  }
  return { list, show, select, clear, current: () => chosen, kind: () => (chosen ? active : null) }
}
