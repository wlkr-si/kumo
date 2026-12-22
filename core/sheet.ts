import type { Frame } from './capture.ts'
import type { PicturePanel, PictureSpec } from './picture.ts'
import { type OpenedScan, sampleReference } from './recording.ts'
import { Refusal, span as recordingSpan } from './select.ts'
import { type Pixel, uprightSize, uprightTurn } from './upright.ts'

export type SheetOptions = {
  from?: string | number
  to?: string | number
  count?: string
  page?: string
}

const defaultCount = 40
const maxCount = 60
const targetWidth = 1560
const maxHeight = 1560

function invalid(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function parseSeconds(text: string | number, flag: string): number {
  const value = Number(text)
  if (value < 0 || (typeof text === 'string' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text.trim())))
    invalid(`Give ${flag} as non-negative decimal seconds, not "${text}".`)
  if (!Number.isFinite(value)) invalid(`Give ${flag} as a finite number of seconds, not "${text}".`)
  return value
}

function parseCount(text: string | undefined): number {
  if (text === undefined) return defaultCount
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) invalid(`Give --count as a whole number from 2 to ${maxCount}.`)
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 2 || value > maxCount)
    invalid(`Give --count as a whole number from 2 to ${maxCount}.`)
  return value
}

function pickFrames(candidates: { index: number; frame: Frame }[], count: number) {
  if (candidates.length <= count) return candidates
  const chosen = new Set<number>([0, candidates.length - 1])
  const start = candidates[0].frame.time
  const end = candidates[candidates.length - 1].frame.time
  for (let slot = 1; slot < count - 1; slot++) {
    const target = start + ((end - start) * slot) / (count - 1)
    let best = -1
    let bestGap = Number.POSITIVE_INFINITY
    for (let i = 1; i < candidates.length - 1; i++) {
      if (chosen.has(i)) continue
      const gap = Math.abs(candidates[i].frame.time - target)
      if (gap < bestGap) {
        best = i
        bestGap = gap
      }
    }
    if (best !== -1) chosen.add(best)
  }
  return [...chosen].sort((a, b) => a - b).map((i) => candidates[i])
}

function layout(sizes: Pixel[]) {
  let columns = sizes.length
  for (let cols = 1; cols <= sizes.length; cols++) {
    const panelWidth = Math.floor(targetWidth / cols)
    let totalHeight = 0
    for (let start = 0; start < sizes.length; start += cols) {
      let rowHeight = 0
      for (let i = start; i < Math.min(start + cols, sizes.length); i++) {
        const [w, h] = sizes[i]
        rowHeight = Math.max(rowHeight, Math.max(1, Math.round((h * panelWidth) / w)))
      }
      totalHeight += rowHeight
    }
    if (totalHeight <= maxHeight) {
      columns = cols
      break
    }
  }
  return { columns, panelWidth: Math.floor(targetWidth / columns) }
}

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000

export function planSheet(opened: OpenedScan, options: SheetOptions) {
  const spanned = recordingSpan(opened.timeline)
  if (!spanned || !opened.index.frames.length)
    throw new Refusal('sample_out_of_range', 'This scan has no image samples to show.', 'unavailable')
  const available = spanned.map(round)
  const count = parseCount(options.count)
  const from = options.from === undefined ? available[0] : parseSeconds(options.from, '--from')
  const to = options.to === undefined ? available[1] : parseSeconds(options.to, '--to')
  if (from > to)
    throw new Refusal(
      'invalid_argument',
      `The span is reversed (${from} s to ${to} s). Make --from less than or equal to --to.`,
      'request',
      { from, to },
    )
  if (from < available[0] || from > available[1] || to < available[0] || to > available[1])
    throw new Refusal(
      'out_of_range',
      `Choose --from and --to within ${available[0]} s to ${available[1]} s.`,
      'request',
      { from, to, available },
    )
  const inSpan = opened.index.frames
    .map((frame, index) => ({ index, frame }))
    .filter(({ frame }) => round(frame.time) >= from && round(frame.time) <= to)
  if (!inSpan.length)
    throw new Refusal(
      'out_of_range',
      `No image frames fall within ${from} s to ${to} s. Widen the span.`,
      'request',
      { from, to, available },
    )
  const candidates = inSpan.filter(({ frame }) => frame.jpegBytes > 0)
  if (!candidates.length)
    throw new Refusal(
      'missing_image',
      'No frames in this span have stored images. Choose another span.',
      'unavailable',
    )
  const pages = Math.ceil(candidates.length / count)
  const page = options.page === undefined ? undefined : Number(options.page)
  if (page !== undefined && (!/^\d+$/.test(options.page?.trim() ?? '') || page < 1 || page > pages))
    invalid(`Choose --page from 1 to ${pages} for this span and count.`)
  const chosen =
    page === undefined ? pickFrames(candidates, count) : candidates.slice((page - 1) * count, page * count)
  const panels: PicturePanel[] = []
  const sizes: Pixel[] = []
  const frames = chosen.map(({ index, frame }) => {
    const turn = uprightTurn(opened.index, index)
    sizes.push(uprightSize(frame, turn))
    panels.push({
      offset: frame.offset + frame.width * frame.height * 9,
      bytes: frame.jpegBytes,
      turn,
      label: `${index} · ${frame.time.toFixed(2)} s`,
    })
    const { sampleId } = sampleReference(opened, 'image', index)
    return { index, sampleId, time: round(frame.time) }
  })
  const { columns, panelWidth } = layout(sizes)
  let largestStepSeconds: number | null = null
  for (let i = 1; i < chosen.length; i++) {
    const step = chosen[i].frame.time - chosen[i - 1].frame.time
    if (largestStepSeconds === null || step > largestStepSeconds) largestStepSeconds = step
  }
  const spec: Omit<PictureSpec, 'input' | 'out'> = { columns, panelWidth, panels }
  return {
    spec,
    result: {
      recordingId: opened.recordingId,
      span: { from: round(from), to: round(to) },
      columns,
      panelWidth,
      totalInSpan: inSpan.length,
      missingImages: inSpan.length - candidates.length,
      pages,
      page: page ?? null,
      notShown: candidates.length - chosen.length,
      largestStepSeconds: largestStepSeconds === null ? null : round(largestStepSeconds),
      frames,
    },
  }
}
