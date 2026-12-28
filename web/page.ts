import { readPlaceRecord } from '../core/places.ts'
import { type RoomPage, unpackPoints } from '../core/view.ts'

export function decode(id: string) {
  const text = document.getElementById(id)?.textContent?.trim()
  if (!text) throw new Error('This page is incomplete. Run ./kumo open again.')
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64
  if (native) return native.call(Uint8Array, text)
  const raw = atob(text)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

export async function unzipped(id: string) {
  const stream = new Blob([decode(id)]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(stream).blob()
}

export const hasRoom = () => document.getElementById('room') !== null
export const hasSample = () => document.getElementById('fixture') !== null

export function readPage(): RoomPage {
  const page = JSON.parse(document.getElementById('room')?.textContent ?? '')
  if (page.kind !== 'kumo-room' || page.version !== 1)
    throw new Error('This page is from another version of Kumo.')
  return page
}

export function pagePlaces() {
  const held = JSON.parse(document.getElementById('places')?.textContent || '{}') as {
    mark?: string | null
    records?: unknown[]
  }
  return { mark: held.mark ?? null, records: (held.records ?? []).map(readPlaceRecord) }
}

export async function pagePoints({ points }: RoomPage) {
  const blob = await unzipped('room-points').catch(() => {
    throw new Error('Its points are damaged. Run ./kumo open again.')
  })
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return unpackPoints(bytes, points.count, points.bounds, points.radius)
}

export const pagePicture = (frame: number) => new Blob([decode(`picture-${frame}`)], { type: 'image/jpeg' })
