import { previewLocation } from '../core/homepoints.ts'
import type { HomePage, HomePoint } from '../core/homeview.ts'
import { toUpright } from '../core/upright.ts'
import { decode } from './page.ts'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

export function pointPanel(page: HomePage, clear: () => void) {
  const panel = get('sample')
  const photo = get<HTMLCanvasElement>('sample-view')
  const copy = get<HTMLButtonElement>('sample-copy')
  const text = get<HTMLTextAreaElement>('sample-text')
  const message = get('sample-status')
  const link = get<HTMLAnchorElement>('room-view')
  const absent = 'Export the home with --previews to include camera views.'
  let shown: HomePoint | null = null
  let next = 0
  let status: 'none' | 'unavailable' | 'loading' | 'ready' | 'error' = 'none'
  get('clear-sample').onclick = clear
  copy.onclick = async () => {
    const current = shown
    if (!current) return
    try {
      await navigator.clipboard.writeText(text.value)
      if (current === shown) copy.textContent = 'Point copied'
    } catch {
      if (current !== shown) return
      text.hidden = false
      text.select()
      copy.textContent = 'Select point data'
    }
  }

  async function preview(point: HomePoint, source: number) {
    const frames = page.sources[source].frames
    const index = frames.findIndex((f) => f.index === point.frame)
    const f = frames[index]
    const { id, x, y, width, height } = previewLocation(source, index, f)
    const image = await createImageBitmap(new Blob([decode(id)], { type: 'image/jpeg' }), x, y, width, height)
    try {
      if (shown !== point) return
      const sideways = f.turn % 180 !== 0
      const scale = 2
      photo.width = scale * (sideways ? height : width)
      photo.height = scale * (sideways ? width : height)
      const ctx = photo.getContext('2d')
      if (!ctx) throw new Error()
      ctx.save()
      ctx.translate(photo.width / 2, photo.height / 2)
      ctx.rotate((f.turn * Math.PI) / 180)
      ctx.drawImage(image, (-scale * width) / 2, (-scale * height) / 2, scale * width, scale * height)
      ctx.restore()
      const [a, b] = toUpright({ imageWidth: width, imageHeight: height }, f.turn, [
        point.pixel[0] / f.step,
        point.pixel[1] / f.step,
      ])
      ctx.beginPath()
      ctx.arc(scale * (a + 0.5), scale * (b + 0.5), 13, 0, Math.PI * 2)
      ctx.lineWidth = 7
      ctx.strokeStyle = '#101211'
      ctx.stroke()
      ctx.lineWidth = 3.5
      ctx.strokeStyle = '#99fbd4'
      ctx.stroke()
      message.hidden = true
      photo.hidden = false
      status = 'ready'
    } finally {
      image.close()
    }
  }

  function show(point: HomePoint | null) {
    const same = point && point.id === shown?.id && (status === 'ready' || status === 'unavailable')
    cancelAnimationFrame(next)
    shown = point
    panel.hidden = !point
    text.hidden = true
    text.value = point ? JSON.stringify(point) : ''
    copy.textContent = 'Copy for agent'
    if (same) return
    message.hidden = photo.hidden = true
    status = 'none'
    if (!point) {
      link.removeAttribute('href')
      return
    }
    link.href = `#point=${encodeURIComponent(point.id)}`
    const source = page.sources.findIndex((s) => s.recordingId === point.recordingId)
    const name = page.sources[source].name
    get('sample-name').textContent = name
    get('point').textContent = `Frame ${point.frame} · ${point.time.toFixed(1)} s`
    get('depth-value').textContent = `${point.depthMetres.toFixed(2)} m`
    get('depth-pixel').textContent = point.pixel.join(', ')
    get('photo-pixel').textContent = point.photo.pixel.join(', ')
    if (!page.previews) {
      status = 'unavailable'
      return
    }
    status = 'loading'
    message.hidden = false
    message.textContent = 'Opening camera view…'
    next = requestAnimationFrame(() => {
      void preview(point, source).catch(() => {
        if (shown !== point) return
        message.textContent = 'This camera preview is unavailable. Export the home again.'
        status = 'error'
      })
    })
  }

  function picture() {
    if (status === 'ready' && shown)
      return {
        ok: true as const,
        id: shown.id,
        photo: shown.photo,
        kind: 'marked-preview',
        data: photo.toDataURL('image/png'),
      }
    if (!shown) return { ok: false as const, code: 'no_sample', message: 'Choose a visible depth point.' }
    return {
      ok: false as const,
      code: status === 'loading' ? 'loading_preview' : 'missing_preview',
      message: status === 'unavailable' ? absent : message.textContent || absent,
    }
  }
  return { show, picture, status: () => status }
}
