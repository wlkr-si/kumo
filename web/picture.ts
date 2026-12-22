import type { RoomPicture } from '../core/view.ts'

export type Mark = { x: number; y: number; name: string }
export type Shown = { url: string; meta: RoomPicture }

const svg = 'http://www.w3.org/2000/svg'
export function shape(name: string, attributes: Record<string, string | number> = {}) {
  const el = document.createElementNS(svg, name)
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value))
  return el
}

function crop({ width, height }: RoomPicture, marks: Mark[]) {
  const xs = marks.map((m) => m.x),
    ys = marks.map((m) => m.y)
  const middle = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]
  const reach = Math.max(
    (Math.max(...xs) - Math.min(...xs)) / width,
    (Math.max(...ys) - Math.min(...ys)) / height,
  )
  const share = Math.min(1, Math.max(0.22, reach * 1.5))
  const w = width * share,
    h = height * share
  const x = Math.min(width - w, Math.max(0, middle[0] - w / 2)),
    y = Math.min(height - h, Math.max(0, middle[1] - h / 2))
  return [x, y, w, h]
}

export async function loadPicture(blob: Blob, meta: RoomPicture): Promise<Shown> {
  const url = URL.createObjectURL(blob)
  const image = new Image()
  image.src = url
  try {
    await image.decode()
  } catch {
    URL.revokeObjectURL(url)
    throw new Error('The stored picture for this frame cannot be decoded.')
  }
  return { url, meta }
}

export function drawPicture({ url, meta }: Shown, marks: Mark[], close: boolean) {
  const { turn, width, height } = meta
  const [w, h] = turn % 180 ? [height, width] : [width, height]
  const [x, y, seenWidth, seenHeight] = close && marks.length ? crop(meta, marks) : [0, 0, width, height]
  const root = shape('svg', { viewBox: `${x} ${y} ${seenWidth} ${seenHeight}`, role: 'img' })
  root.setAttribute('aria-label', `Camera picture, frame ${meta.frame}`)
  const place = {
    0: '',
    90: `translate(${h} 0) rotate(90)`,
    180: `translate(${w} ${h}) rotate(180)`,
    270: `translate(0 ${w}) rotate(270)`,
  }[turn]
  root.append(
    shape('image', { href: url, width: w, height: h, transform: place, preserveAspectRatio: 'none' }),
  )
  const unit = Math.max(seenWidth / 300, seenHeight / 400)
  const [a, b] = marks
  if (b) {
    const line = { x1: a.x, y1: a.y, x2: b.x, y2: b.y }
    root.append(shape('line', { ...line, class: 'casing', 'stroke-width': 4 * unit }))
    root.append(shape('line', { ...line, class: 'ink', 'stroke-width': 1.6 * unit }))
  }
  for (const mark of marks) {
    const at = { cx: mark.x, cy: mark.y, r: 5 * unit }
    root.append(shape('circle', { ...at, class: 'casing', 'stroke-width': 4 * unit }))
    root.append(shape('circle', { ...at, class: 'ink', 'stroke-width': 1.6 * unit }))
    const other = marks.find((m) => m !== mark)
    const away = other && other.x < mark.x ? 1 : -1
    const right = other ? away > 0 : mark.x < x + seenWidth / 2
    const label = shape('text', {
      x: Math.min(x + seenWidth - 14 * unit, Math.max(x + 14 * unit, mark.x + (right ? 14 : -14) * unit)),
      y: Math.min(y + seenHeight - 6 * unit, Math.max(y + 14 * unit, mark.y + 5 * unit)),
      'font-size': 14 * unit,
      'stroke-width': 4 * unit,
    })
    label.textContent = mark.name
    root.append(label)
  }
  return root
}
