import { readSizeReference, reopenSize, requireRecording, type SizeReference } from '../core/answer.ts'
import { classes, metadata, photo, type Scan, type XYZ } from '../core/capture.ts'
import { type Box, type Cloud, dimensions, glb, ply, type Surface } from '../core/index.ts'
import type { ObjectPick } from '../core/object.ts'
import { lengthReport, pickPoint } from '../core/measure.ts'
import { type PlaceRecord, readPlaceRecord, recordingMark } from '../core/places.ts'
import {
  describeRecording,
  type Opened,
  type OpenedScan,
  type OpenedVideo,
  openRecording,
  operationAvailability,
  RecordingError,
  Refusal,
  unavailableFor,
} from '../core/recording.ts'
import { type Selection, selectTime } from '../core/select.ts'
import { type RoomCloud, type RoomPage, type RoomPoints, type RoomView, roomPicture } from '../core/view.ts'
import { Answers, imperialText, lengthText } from './answers.ts'
import { cutCloud, cutMesh, pointSelection } from './cut.ts'
import { type Load, newLoad, sourceWithin, within } from './load.ts'
import { Objects } from './objects.ts'
import { owner } from './owner.ts'
import { hasRoom, hasSample, pagePicture, pagePlaces, pagePoints, readPage, unzipped } from './page.ts'
import { drawPicture, loadPicture } from './picture.ts'
import { drawPlacements, placements } from './places.ts'
import { type CameraState, Scene } from './scene.ts'
import { decodeVideoSample } from './video.ts'
import type { Done, Job } from './worker.ts'

declare const workerText: string
type Issue = RecordingError['issue']
type Failure = { error: Issue } & Record<string, unknown>
type Result = ReturnType<typeof state> | Failure
type ImageState =
  | {
      status: 'ready'
      format: 'jpeg' | 'png'
      width: number
      height: number
      rotation: number | null
      transformApplied: boolean
      decoder: 'stored' | 'webcodecs'
    }
  | { status: 'loading' }
  | { status: 'error'; error: Issue }
const byId = (id: string) => document.getElementById(id) as HTMLElement
const button = (id: string) => byId(id) as HTMLButtonElement
const slider = (id: string) => byId(id) as HTMLInputElement
const select = (id: string) => byId(id) as HTMLSelectElement
const pressed = (id: string) => byId(id).getAttribute('aria-pressed') === 'true'
const setPressed = (id: string, v: boolean) => byId(id).setAttribute('aria-pressed', String(v))
const set = (id: string, s: string) => {
  byId(id).textContent = s
}
const hide = (id: string, state: boolean) => {
  byId(id).hidden = state
}
const cnt = (n: number) => n.toLocaleString('en-US')
const seconds = (s: number) => `${Number(s.toFixed(4))} s`
let standing = ''
const hint = (s: string) => {
  const text = s || standing
  hide('notice', !text)
  set('notice', text)
}
const support = byId('help') as HTMLDialogElement
const player = slider('frame')
const still = byId('still-canvas') as HTMLCanvasElement
const modeButtons = document.querySelectorAll<HTMLButtonElement>('[data-mode]')
const building = owner()
const photos = owner()
const selecting = owner()
const measuring = owner()
const exporting = owner()

let scene: Scene | undefined
let sceneError: Issue | null = null
let file: Blob | undefined
let filename = ''
let opened: Opened | undefined
let page: RoomPage | undefined
let scan: Scan | undefined
let loadError: Issue | null = null
let points: (RoomPoints & { count: number }) | undefined
let cloud: RoomCloud | undefined
let mesh: Surface | undefined
let allMesh: Surface | undefined
let roomView: RoomView | undefined
let cut: number | null = null
let cutChosen = false
let mode: 'points' | 'signal' | 'mesh' | 'image' = 'points'
let cursor = 0
let photoBytes: Uint8Array | undefined
let photoBitmap: ImageBitmap | undefined
let photoUrl = ''
let requestText = ''
let selected: Selection | null = null
let selectionError: Failure | null = null
let image: ImageState | null = null
let measurement: Record<string, unknown> | null = null
let isPlaying = false
let changing = false
let timer = 0
let className = ''
let count = 0
let shown = { count: 0, bounds: [0, 0, 0, 0, 0, 0] as Box }
let selectionTask = 0
let progressNow: number | null = null
let showing: Load<Result> = newLoad('')
let pending: Load<Result> | null = null
const jobs = new Map<string, () => void>()
const places = new Map<string, PlaceRecord>()
let openedMark: string | null = null
const workerUrl = URL.createObjectURL(new Blob([workerText], { type: 'text/javascript' }))

const answers = new Answers(
  { lines: document.querySelector('#lines') as SVGElement, tags: byId('tags') },
  byId('answer-list'),
  {
    scene: () => scene,
    from: (frame) => pictureOf(frame)?.from ?? null,
    shot: async (frame) => {
      const meta = pictureOf(frame)
      if (!meta) throw new Error('This page does not hold the picture for that frame.')
      const s = scan
      if (!s) return { blob: pagePicture(frame), meta }
      const bytes = await photo(s, s.frames[frame])
      return { blob: new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }), meta }
    },
    changed: () => {
      hide('answers', answers.count === 0)
      layout()
    },
  },
)

const objects = new Objects(
  { card: byId('object'), tags: byId('tags') },
  {
    scene: () => scene,
    read: async () => {
      const blob = file
      const o = opened
      if (!blob || o?.format !== 'KUMO') throw new Refusal('no_recording', 'Open a scan first.', 'request')
      const done = await runJob('objects', { kind: 'objects', file: blob, index: o.index, opened: o })
      return done.objects as NonNullable<typeof done.objects>
    },
    changed: () => layout(),
  },
)

const noObjects = () => {
  if (page) return needsScan()
  if (changing) return notReady()
  if (!opened) return nothingOpen()
  if (opened.format !== 'KUMO' || !scan)
    return fault(
      'missing_mesh',
      'A video clip has no surfaces, so no object can be picked. Open a Kumo scan.',
      'unavailable',
    )
  return null
}
function objectPick(given: unknown): ObjectPick | null {
  if (typeof given === 'string') return { id: given }
  if (typeof given !== 'object' || !given) return null
  const { id, box, pixel, point, kind, reference } = given as Record<string, unknown>
  if (kind === 'object') return { reference: given }
  if (reference !== undefined) return { reference }
  if (typeof id === 'string') return { id }
  if (Array.isArray(box)) return { box }
  if (triple(point)) return { point: point as XYZ }
  if (triple(pixel)) return { pixel: { frame: pixel[0], x: pixel[1], y: pixel[2] } }
  return null
}
async function onThisScan<T>(work: (scan: Scan) => Promise<T>) {
  const s = scan
  if (!s) return nothingOpen()
  try {
    const done = await work(s)
    return s === scan ? done : replacedAnswer()
  } catch (e) {
    if (s !== scan) return replacedAnswer()
    throw e
  }
}
const chooseObject = (pick: ObjectPick) =>
  onThisScan(async (s) => ((await objects.choose(s, pick)) ? state() : replacedAnswer()))
async function clickObject(point: XYZ | null) {
  if (noObjects()) return
  if (!point) {
    objects.drop()
    return
  }
  const waiting = 'Finding objects…'
  const slow = window.setTimeout(() => hint(waiting), 150)
  const before = scan
  let refused = ''
  try {
    await chooseObject({ point })
  } catch (e) {
    if (before !== scan) return
    const issue = issueOf(e, 'object_failed', 'Could not pick an object.')
    if (issue.code === 'no_object_there') objects.drop()
    else refused = issue.message
  } finally {
    window.clearTimeout(slow)
  }
  if (refused) hint(refused)
  else if (byId('notice').textContent === waiting) hint('')
}

function pictureOf(frame: number) {
  return scan?.frames[frame] ? roomPicture(scan, frame) : page?.pictures.find((p) => p.frame === frame)
}
function currentKind() {
  if (page) return 'room'
  if (!opened) return 'none'
  return opened.format === 'KUMO' ? 'scan' : 'clip'
}
function layout() {
  const kind = currentKind()
  document.body.dataset.kind = kind
  document.body.toggleAttribute('data-flat', !scene)
  document.body.toggleAttribute('data-panel', kind === 'scan' || kind === 'clip' || answers.count > 0)
}
function describe(frame?: number) {
  if (page) return page.description
  return opened ? describeRecording(opened, frame) : null
}

function placed() {
  const id = page?.description.recordingId ?? opened?.recordingId
  return id ? placements(places.values(), id, openedMark, page ? undefined : selected?.actual) : []
}
const renderPlace = () => drawPlacements(byId('place'), byId('placement'), placed())

function state() {
  const frame = selected?.sample.index ?? (opened?.frameTimes.length ? cursor : undefined)
  const view = roomView
  return structuredClone({
    file: page
      ? { name: page.name, format: 'KUMO', bytes: page.bytes, page: true }
      : opened && file
        ? { name: filename, format: opened.format, bytes: file.size, page: false }
        : null,
    description: describe(frame),
    selection: selected,
    requestedTime: selected ? requestText : null,
    selectionError,
    image,
    view: page || opened ? mode : null,
    points: points?.count ?? null,
    camera: scene && view ? scene.state : null,
    height: view
      ? {
          metres: cut === null ? null : cut - view.floor,
          cutY: cut,
          chosen: cutChosen,
          floorY: view.floor,
          topY: view.top,
          ceiling: view.ceiling,
        }
      : null,
    ...answers.snapshot(),
    object: objects.selected,
    places: placed(),
    measurement,
    picked: scene?.measurement ?? [],
    progress: progressNow,
    busy: changing,
  })
}
const fault = (code: string, message: string, kind: Issue['kind'] = 'request'): Failure => ({
  error: { kind, code, message },
})
const issueOf = (e: unknown, code: string, message: string): Issue =>
  e instanceof RecordingError
    ? e.issue
    : { kind: 'invalid', code, message: e instanceof Error && e.message ? e.message : message }
async function guarded(run: () => Promise<unknown>) {
  try {
    return structuredClone(await run())
  } catch (e) {
    if (e instanceof Refusal) return { error: e.issue, ...e.details }
    return { error: issueOf(e, 'internal_error', String(e)) }
  }
}
const supersededOpen = (name: string) => ({
  ...fault('superseded', 'A newer file was opened before this one finished loading.'),
  name,
})
const needsScan = () =>
  fault(
    'recording_needed',
    'This page holds the room and its answers. Open the original scan to use every frame.',
    'unavailable',
  )
const nothingOpen = () => fault('no_recording', 'Open a recording first.')
const notReady = () =>
  fault('not_ready', 'A file is still opening. Try again when kumo.busy is false.', 'unavailable')
const noRoom = () => {
  if (changing) return notReady()
  return opened ? fault('no_room', 'This recording has no room to show in 3D.', 'unavailable') : nothingOpen()
}
const replacedAnswer = () =>
  fault('superseded', 'A newer selection or file replaced this one before it was ready.')
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const api = {
  select: (time: unknown) =>
    guarded(async () => {
      if (typeof time !== 'number' && typeof time !== 'string')
        return fault('invalid_argument', 'Give the time as a number of seconds or a decimal string.')
      if (reading()) return notReady()
      stop()
      return choose(time)
    }),
  measure: (request: unknown) => guarded(async () => (reading() ? notReady() : measureRequest(request))),
  pixels: (at: unknown) => guarded(async () => readPixels(at)),
  open: (blob: unknown, name: unknown = 'recording') =>
    guarded(async () => {
      if (!(blob instanceof Blob)) return fault('invalid_argument', 'Pass a File or Blob to open.')
      if (isJsonFile(String(name))) return openJson(blob)
      return load(blob, String(name))
    }),
  openSample: () =>
    guarded(async () => {
      if (!hasSample())
        return fault('no_sample', 'This page does not hold the synthetic office.', 'unavailable')
      return sample()
    }),
  openPlace: (record: unknown) => guarded(async () => openPlace(record)),
  answer: (given: unknown) =>
    guarded(async () => {
      let reference: SizeReference
      try {
        reference = readSizeReference(given)
      } catch (e) {
        return refuseAnswer(e)
      }
      return openAnswer(reference)
    }),
  selectAnswer: (id: unknown, options: unknown) =>
    guarded(async () => {
      if (reading()) return notReady()
      const { pick, focus, zoom } = (options ?? {}) as Record<string, unknown>
      if (id !== null && !answers.snapshot().answers.some((a) => a.id === id))
        return fault('answer_not_found', 'There is no answer with that id. Read kumo.answers.')
      if (
        pick !== undefined &&
        !(
          typeof id === 'number' &&
          Number.isInteger(pick) &&
          (pick as number) >= 0 &&
          (pick as number) < answers.picks(id)
        )
      )
        return fault('pick_not_found', 'This answer has no such pick. Count from 0 in its picks.')
      const claim = answers.claim()
      const done = await answers.select(id as number | null, {
        pick: pick as number | undefined,
        look: focus ? 'jump' : undefined,
        zoom: typeof zoom === 'boolean' ? zoom : undefined,
        claim,
      })
      return done && claim() ? state() : replacedAnswer()
    }),
  objects: () => guarded(async () => noObjects() ?? onThisScan(() => objects.list())),
  selectObject: (given: unknown) =>
    guarded(async () => {
      const refused = noObjects()
      if (refused) return refused
      if (given === null) {
        objects.drop()
        return state()
      }
      const pick = objectPick(given)
      if (!pick)
        return fault(
          'invalid_argument',
          'Give an object ID, {box: [x0, y0, z0, x1, y1, z1]}, {pixel: [frame, x, y]}, {point: [x, y, z]}, an object reference or null.',
        )
      return chooseObject(pick)
    }),
  setCamera: (next: unknown) =>
    guarded(async () => {
      if (!scene || !roomView || changing) return sceneError ? { error: sceneError } : noRoom()
      if (next === 'room' || next === 'top') {
        scene.home(false, next === 'top')
        return state()
      }
      const { azimuth, elevation, distance, target } = (next ?? {}) as Partial<CameraState>
      const given = [azimuth, elevation, distance].filter((v) => v !== undefined)
      if (
        (!given.length && target === undefined) ||
        !given.every(finite) ||
        (distance !== undefined && distance <= 0) ||
        (target !== undefined && !triple(target))
      )
        return fault(
          'invalid_argument',
          "Give 'room', 'top', or any of azimuth and elevation in degrees, distance in metres and target as [x, y, z].",
        )
      scene.move(
        Object.fromEntries(
          Object.entries({ azimuth, elevation, distance, target }).filter(([, v]) => v !== undefined),
        ),
      )
      return state()
    }),
  setHeight: (metres: unknown) =>
    guarded(async () => {
      if (!roomView || changing) return noRoom()
      if (metres !== null && metres !== 'auto' && !(finite(metres) && metres > 0))
        return fault('invalid_argument', "Give metres above the floor, 'auto', or null for the full height.")
      if (metres === 'auto') setCut(roomView.cut, false)
      else setCut(metres === null ? null : roomView.floor + (metres as number))
      return state()
    }),
}
Object.defineProperty(window, 'kumo', {
  get() {
    return Object.freeze({ ...state(), error: structuredClone(loadError ?? sceneError), ...api })
  },
})

function progress(id: string) {
  const el = slider(id)
  el.style.setProperty(
    '--progress',
    `${(100 * (el.valueAsNumber - Number(el.min))) / Math.max(1e-9, Number(el.max) - Number(el.min))}%`,
  )
}
type Card = { state: 'loading' | 'empty' | 'failed'; title: string; detail?: string }
function card(next: Card | null) {
  hide('status', !next)
  if (!next) return
  byId('status').dataset.state = next.state
  set('status-title', next.title)
  set('status-detail', next.detail ?? '')
  hide('status-bar', next.state !== 'loading')
  hide('status-actions', next.state === 'loading')
}
function advance(fraction: number | null) {
  progressNow = fraction
  const bar = byId('status-bar') as HTMLProgressElement
  if (fraction === null) bar.removeAttribute('value')
  else bar.value = fraction
}
function idle() {
  if (page || opened) card(null)
  else if (loadError) card({ state: 'failed', title: 'This file did not open', detail: loadError.message })
  else card({ state: 'empty', title: 'No room open', detail: 'Drop a .kumo scan here.' })
}

function imageAvailable() {
  return !!opened && opened.frameTimes.length > 0 && operationAvailability(opened, cursor).image.available
}
const reading = () => pending !== null && pending !== showing
let constructing = false
function refresh() {
  changing = reading() || constructing
  const busy = changing
  const clip = currentKind() === 'clip'
  button('save').disabled = busy || !roomView
  button('copy').disabled = busy
  button('measure').disabled = busy || !scene || (!roomView && !clip)
  button('save-frame').disabled = busy || image?.status !== 'ready'
  button('play').disabled =
    busy || mode === 'mesh' || !imageAvailable() || (opened?.frameTimes.length ?? 0) < 2
  player.disabled = clip ? busy || !opened?.frameTimes.length : button('play').disabled
  slider('at').disabled = busy || !opened?.frameTimes.length
  slider('cut').disabled = busy || !roomView
  hide('cutter', !roomView)
  for (const b of modeButtons) b.disabled = busy || !(b.dataset.mode === 'mesh' ? allMesh : cloud)
  for (const id of ['home', 'top']) button(id).disabled = busy || !roomView
}
function stop() {
  isPlaying = false
  window.clearTimeout(timer)
  button('play').setAttribute('aria-label', 'Play')
  button('play').innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 4v16l13-8Z" fill="currentColor"/></svg>'
}

function clearPhoto() {
  photoBitmap?.close()
  photoBitmap = undefined
  photoBytes = undefined
  if (photoUrl) URL.revokeObjectURL(photoUrl)
  photoUrl = ''
  byId('photo').replaceChildren()
}
async function previewFrame(i: number) {
  const s = scan
  const f = s?.frames[i]
  const current = photos.take()
  if (!s || !f) {
    clearPhoto()
    return true
  }
  image = { status: 'loading' }
  try {
    const data = await photo(s, f)
    if (!current()) return false
    const jpeg = new Blob([new Uint8Array(data)], { type: 'image/jpeg' })
    const [bitmap, picture] = await Promise.all([
      createImageBitmap(jpeg).catch(() => undefined),
      loadPicture(jpeg, roomPicture(s, i)).catch(() => undefined),
    ])
    if (!current()) {
      bitmap?.close()
      if (picture) URL.revokeObjectURL(picture.url)
      return false
    }
    clearPhoto()
    photoBitmap = bitmap
    photoBytes = data
    photoUrl = picture?.url ?? ''
    if (picture) byId('photo').append(drawPicture(picture, [], false))
    set('time', `${f.time.toFixed(2)} s`)
    image = bitmap
      ? {
          status: 'ready',
          format: 'jpeg',
          width: f.imageWidth,
          height: f.imageHeight,
          rotation: 0,
          transformApplied: false,
          decoder: 'stored',
        }
      : {
          status: 'error',
          error: {
            kind: 'invalid',
            code: 'image_undecodable',
            message: 'The stored JPEG for this frame cannot be decoded.',
          },
        }
  } catch (e) {
    if (!current()) return false
    image = {
      status: 'error',
      error: {
        kind: 'invalid',
        code: 'image_unreadable',
        message: e instanceof Error ? e.message : 'Could not read the image.',
      },
    }
  }
  button('save-frame').disabled = changing || image.status !== 'ready'
  return true
}

async function videoFrame(o: OpenedVideo, blob: Blob, i: number) {
  const current = photos.take()
  const figure = byId('still')
  const availability = operationAvailability(o, i).image
  if (!availability.available) {
    const issue = o.issues.find((x) => x.code === availability.reason)
    image = {
      status: 'error',
      error: {
        kind: 'unsupported',
        code: availability.reason,
        message: issue?.message ?? `Images in this recording cannot be decoded (${availability.reason}).`,
      },
    }
    figure.dataset.state = 'error'
    set('still-note', image.error.message)
    button('save-frame').disabled = true
    return true
  }
  image = { status: 'loading' }
  button('save-frame').disabled = true
  const slow = window.setTimeout(() => {
    if (!current()) return
    figure.dataset.state = 'loading'
    set('still-note', 'Decoding frame…')
  }, 150)
  const decoding = decodeVideoSample(blob, o.video.movie, i)
  const result = await within(showing.signal, decoding).catch((e) => {
    if (current()) throw e
    return null
  })
  window.clearTimeout(slow)
  if (!result || !current()) {
    void decoding.then((late) => late.ok && late.bitmap.close()).catch(() => {})
    return false
  }
  if (!result.ok) {
    image = { status: 'error', error: { kind: 'unsupported', code: result.code, message: result.message } }
    figure.dataset.state = 'error'
    set('still-note', result.message)
    return true
  }
  const { bitmap, rotation } = result
  const quarter = rotation === 90 || rotation === 270
  still.width = quarter ? bitmap.height : bitmap.width
  still.height = quarter ? bitmap.width : bitmap.height
  const ctx = still.getContext('2d') as CanvasRenderingContext2D
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.translate(still.width / 2, still.height / 2)
  ctx.rotate(((rotation ?? 0) * Math.PI) / 180)
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  bitmap.close()
  image = {
    status: 'ready',
    format: 'png',
    width: still.width,
    height: still.height,
    rotation,
    transformApplied: rotation !== null,
    decoder: 'webcodecs',
  }
  figure.dataset.state = rotation === null ? 'warning' : 'ready'
  set('still-note', rotation === null ? 'Orientation unknown. Shown as stored.' : '')
  button('save-frame').disabled = changing
  return true
}

function selectionHint(message: string) {
  const el = byId('selection-error')
  el.hidden = !message
  el.textContent = message
  slider('at').setAttribute('aria-invalid', String(!!message))
}

function setTimeline(requested: number) {
  if (!opened?.span) return
  player.value = String(Math.min(Number(player.max), Math.max(Number(player.min), requested)))
  progress('frame')
  const at = slider('at')
  if (document.activeElement !== at) at.value = requestText
}

async function choose(time: number | string): Promise<ReturnType<typeof state> | Failure> {
  if (page) return needsScan()
  const o = opened
  const blob = file
  if (!o || !blob) return nothingOpen()
  let selection: Selection
  try {
    selection = selectTime(o.timeline, time)
  } catch (e) {
    if (!(e instanceof RecordingError)) throw e
    selectionError = { error: e.issue, ...(e instanceof Refusal ? e.details : {}) }
    selectionHint(e.issue.message)
    return structuredClone(selectionError)
  }
  const current = selecting.take()
  selected = selection
  requestText = typeof time === 'string' ? time.trim() : String(time)
  selectionError = null
  if (refusalNotice && byId('notice').textContent === refusalNotice) hint('')
  selectionHint('')
  cursor = selection.sample.index
  setTimeline(selection.requested)
  renderSelection()
  if (o.format === 'KUMO') display()
  const drawn = o.format === 'KUMO' ? await previewFrame(cursor) : await videoFrame(o, blob, cursor)
  if (!drawn || !current())
    return {
      ...fault('superseded', 'A newer request or file replaced this selection before its image was ready.'),
      requested: selection.requested,
      sampleId: selection.sampleId,
    }
  refresh()
  renderSelection()
  return state()
}

const operationNames: [string, string][] = [
  ['image', 'Image'],
  ['depthSample', 'Depth'],
  ['pose', 'Pose'],
  ['metricLength', 'Length'],
  ['pointCloud', 'Points'],
  ['meshExport', 'Mesh'],
]
function shortId(id: string) {
  return id.length > 22 ? `${id.slice(0, 14)}…${id.slice(-6)}` : id
}
function renderSelection() {
  renderPlace()
  const o = opened
  const s = selected
  const id = byId('recording-id')
  id.textContent = o ? shortId(o.recordingId) : '—'
  id.title = o?.recordingId ?? ''
  set('sample-index', s ? `#${s.sample.index} of ${cnt(o?.frameTimes.length ?? 0)}` : '—')
  byId('sample-index').title = s?.sampleId ?? ''
  set('requested', s ? `${requestText} s` : '—')
  set('actual', s ? seconds(s.actual) : '—')
  const gap = byId('gap')
  gap.textContent = s?.gap ? `${s.gap.start.toFixed(3)}–${s.gap.end.toFixed(3)} s` : 'None'
  gap.classList.toggle('held', !!s?.gap)
  gap.title = s?.gap ? `Held ${s.gap.distance} s after the sample` : ''
  const list = byId('operations')
  list.replaceChildren()
  if (o?.frameTimes.length) {
    const ops = operationAvailability(o, cursor) as Record<string, { available: boolean; reason?: string }>
    for (const [key, label] of operationNames) {
      const op = ops[key]
      const dt = document.createElement('dt')
      dt.textContent = label
      const dd = document.createElement('dd')
      dd.textContent = op.available ? 'available' : (op.reason ?? 'unavailable')
      dd.className = op.available ? 'yes' : 'no'
      list.append(dt, dd)
    }
  }
  const clip = o && o.format !== 'KUMO'
  set(
    'legend',
    clip && s
      ? `#${s.sample.index} · ${seconds(s.actual)}${s.gap ? ` · held until ${s.gap.end.toFixed(3)} s` : ''}`
      : '',
  )
  set('count', o && s ? `#${cursor} of ${cnt(o.frameTimes.length)}` : '—')
  if (o?.format === 'KUMO' && mode === 'mesh') set('count', 'Final mesh')
}

const limit = () => cut ?? Infinity
const exportLimit = () => (cutChosen ? limit() : Infinity)
function renderCut() {
  const view = roomView
  if (!view) return
  const el = slider('cut')
  const tall = view.top - view.floor
  el.min = '0.05'
  el.max = tall.toFixed(2)
  el.step = '0.01'
  el.value = String(cut === null ? tall : cut - view.floor)
  const label = cut === null ? 'Full' : `${(cut - view.floor).toFixed(2)} m`
  set('height', label)
  el.setAttribute('aria-valuetext', cut === null ? 'Full height' : `${label} above the floor`)
  progress('cut')
  const below = exportLimit() === Infinity ? '' : ` below ${label}`
  set('export', `Export ${mode === 'mesh' ? 'mesh' : 'points'}${below} · ${mode === 'mesh' ? 'GLB' : 'PLY'}`)
}
function setCut(y: number | null, chosen = true) {
  const view = roomView
  if (!view) return
  cut = y === null || y >= view.top - 0.005 ? null : Math.max(view.floor + 0.05, y)
  cutChosen = chosen && cut !== null
  display(true)
}

function selection() {
  if (mode === 'mesh' && mesh) {
    const seen = cutMesh(mesh, limit())
    shown = { count: seen.categories.length, bounds: seen.bounds }
  } else if (points) shown = pointSelection(points, count, limit())
  set('total', cnt(shown.count))
  set(
    'span',
    shown.count
      ? dimensions(shown.bounds)
          .map((v) => v.toFixed(2))
          .join(' × ')
      : '—',
  )
}

function display(adjusting = false) {
  const shape = mode === 'mesh' ? mesh : points
  if (!shape) return
  renderCut()
  progress('frame')
  count = mode === 'mesh' ? (mesh?.categories.length ?? 0) : (cloud?.reached[cursor] ?? points?.count ?? 0)
  set('entity', mode === 'mesh' ? 'Triangles' : 'Points')
  scene?.show(count, limit())
  if (page) return
  window.clearTimeout(selectionTask)
  if (adjusting) selectionTask = window.setTimeout(selection, 120)
  else selection()
}

function seek(i: number) {
  const t = opened?.frameTimes[i]
  if (t !== undefined) void choose(t)
}

function play() {
  if (isPlaying) {
    stop()
    return
  }
  const o = opened
  if (!o || changing || mode === 'mesh' || o.frameTimes.length < 2) return
  const times = o.frameTimes
  if (cursor >= times.length - 1) seek(0)
  if (pressed('measure')) measure()
  isPlaying = true
  button('play').innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" stroke-width="4"/></svg>'
  button('play').setAttribute('aria-label', 'Pause')
  function next() {
    const i = cursor
    if (i >= times.length - 1) {
      stop()
      return
    }
    timer = window.setTimeout(
      () => {
        if (!isPlaying) return
        seek(i + 1)
        next()
      },
      Math.max(40, Math.min(1000, 1000 * (times[i + 1] - times[i]))),
    )
  }
  next()
}

function runJob(kind: string, job: Job, onProgress: (fraction: number) => void = () => {}) {
  jobs.get(kind)?.()
  return new Promise<Done>((resolve, reject) => {
    const worker = new Worker(workerUrl)
    const settle = () => {
      worker.terminate()
      if (jobs.get(kind) === cancel) jobs.delete(kind)
    }
    const cancel = () => {
      settle()
      reject(new Error('A newer request replaced this one.'))
    }
    jobs.set(kind, cancel)
    worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) {
        onProgress(data.progress)
        return
      }
      settle()
      if (data.done) resolve(data.done)
      else if (data.issue) reject(new RecordingError(data.issue.code, data.issue.message, data.issue.kind))
      else reject(new Error(data.error))
    }
    worker.onerror = () => {
      settle()
      reject(new Error('Reading the scan failed. Close other tabs and try again.'))
    }
    worker.postMessage(job)
  })
}
function endJobs() {
  for (const cancel of [...jobs.values()]) cancel()
}

function draw() {
  if (mode === 'mesh' && mesh) scene?.mesh(mesh, slider('wire').checked)
  else if (points) scene?.points(points, mode === 'signal' ? cloud?.confidence : undefined)
  for (const b of modeButtons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
  hide('mesh-settings', mode !== 'mesh')
  refresh()
  display()
  renderSelection()
}

async function setMode(next: 'points' | 'signal' | 'mesh') {
  if (changing || mode === next) return
  stop()
  if (pressed('measure')) measure()
  hint('')
  mode = next
  draw()
}

async function setClass(name: string) {
  const blob = file
  const o = opened
  if (!blob || o?.format !== 'KUMO') return
  className = name
  const current = building.take()
  constructing = true
  refresh()
  try {
    const done = name
      ? await runJob('build', { kind: 'mesh', file: blob, index: o.index, filter: name })
      : { mesh: allMesh }
    if (!current()) return
    mesh = done.mesh ?? undefined
    hint(mesh?.indices.length ? '' : 'Nothing in this scan has that class.')
  } catch (e) {
    if (!current()) return
    hint((e as Error).message)
  }
  constructing = false
  draw()
}

function show(view: RoomView, from: XYZ | null = null) {
  roomView = view
  cut = view.cut
  cutChosen = false
  let azimuth = view.azimuth
  if (from) {
    const [x, z] = [(view.box[0] + view.box[3]) / 2, (view.box[2] + view.box[5]) / 2]
    if (Math.hypot(from[0] - x, from[2] - z) > 0.3)
      azimuth = (Math.atan2(from[0] - x, from[2] - z) * 180) / Math.PI
  }
  scene?.frameRoom(view.box, azimuth, points?.positions ?? mesh?.positions ?? new Float32Array())
}

async function build(o: OpenedScan, blob: Blob) {
  const current = building.take()
  constructing = true
  refresh()
  card({ state: 'loading', title: 'Building the room' })
  advance(0)
  try {
    const done = await runJob('build', { kind: 'room', file: blob, index: o.index }, (fraction) => {
      if (current()) advance(fraction)
    })
    if (!current()) return false
    cloud = done.room?.radii.length ? done.room : undefined
    points = cloud && { ...cloud, count: cloud.radii.length }
    allMesh = done.mesh?.categories.length ? done.mesh : undefined
    for (const note of done.notes ?? []) warn(note)
    mesh = allMesh
    mode = points || !mesh ? 'points' : 'mesh'
    constructing = false
    advance(null)
    if (!done.view) {
      card({
        state: 'failed',
        title: 'Nothing to show in 3D',
        detail: 'This scan has no usable depth. Its pictures are still here.',
      })
      loadError = { kind: 'missing', code: 'missing_depth', message: 'This scan has no usable depth.' }
      refresh()
      return true
    }
    show(done.view)
    draw()
    card(null)
    if (cloud) {
      const { high, valid, minConfidence } = cloud.stats
      set('quality', valid ? `${((100 * high) / valid).toFixed(1)}%` : '—')
      if (!minConfidence) warn('Only low confidence depth in this scan.')
    }
    noScene()
    return true
  } catch (e) {
    if (!current()) return false
    constructing = false
    advance(null)
    loadError = issueOf(e, 'build_failed', 'Could not build the room.')
    card({ state: 'failed', title: 'The room could not be built', detail: loadError.message })
    refresh()
    return true
  }
}
function noScene() {
  if (sceneError) card({ state: 'failed', title: 'No 3D in this browser', detail: sceneError.message })
}
function warn(text: string) {
  const el = byId('warning')
  el.textContent = [el.hidden ? '' : el.textContent, text].filter(Boolean).join(' ')
  el.hidden = false
}

function take(load: Load<Result>) {
  showing.abort()
  showing = load
  forget()
}
function forget() {
  stop()
  for (const each of [building, photos, selecting, measuring, exporting]) each.drop()
  objects.clear()
  endJobs()
  window.clearTimeout(selectionTask)
  delete button('save').dataset.working
  constructing = false
  setPressed('measure', false)
  scene?.measure(false)
  scene?.reset()
  answers.clear()
  page = undefined
  standing = ''
  opened = undefined
  openedMark = null
  file = undefined
  selected = null
  selectionError = null
  selectionHint('')
  image = null
  measurement = null
  clearPhoto()
  requestText = ''
  cursor = 0
  cloud = undefined
  points = undefined
  mesh = undefined
  allMesh = undefined
  scan = undefined
  roomView = undefined
  cut = null
  cutChosen = false
  className = ''
  hide('warning', true)
  set('warning', '')
  set('legend', '')
  const ctx = still.getContext('2d') as CanvasRenderingContext2D
  ctx.clearRect(0, 0, still.width, still.height)
  byId('still').dataset.state = ''
  set('still-note', '')
  renderPlace()
}

function timeline(o: Opened) {
  const times = o.frameTimes
  player.min = String(times[0] ?? 0)
  player.max = String(times.at(-1) ?? 0)
  player.step = 'any'
  const at = slider('at')
  if (o.span) {
    at.min = String(o.span[0])
    at.max = String(o.span[1])
  }
}

function title(name: string, source: string, device: boolean) {
  const plain = name.replace(/\.kumo$/i, '')
  set('name', plain)
  byId('name').title = plain
  document.title = `${plain} · kumo`
  set('source', source)
  hide('source', !source)
  byId('source').classList.toggle('device', device)
}

function begin(name: string, work: (load: Load<Result>) => Promise<void>) {
  const load = newLoad<Result>(name)
  const before = pending
  pending = load
  if (before) {
    before.settle(supersededOpen(before.name))
    if (before !== showing) before.abort()
  }
  stop()
  refresh()
  const finish = () => {
    if (pending !== load) return
    pending = null
    refresh()
    load.settle(loadError ? { ...state(), error: loadError } : state())
  }
  void work(load).then(finish, finish)
  return load.done
}

const isJsonFile = (name: string) => /\.json$/i.test(name)
async function answerIn(value: unknown) {
  if (value === undefined)
    throw new Refusal('invalid_reference', 'This is not a size answer or a place record.', 'request')
  return readSizeReference(value)
}
async function openJson(blob: Blob) {
  const target = pending ?? showing
  const value = await blob
    .text()
    .then(JSON.parse)
    .catch(() => undefined)
  return value?.kind === 'kumo-place' ? openPlace(value) : openAnswer(answerIn(value), target)
}
let placeNotice = ''
function openPlace(value: unknown) {
  let record: PlaceRecord
  try {
    record = readPlaceRecord(value)
  } catch (e) {
    return refuseAnswer(e)
  }
  places.set(record.id, record)
  renderPlace()
  if (placeNotice && byId('notice').textContent === placeNotice) hint('')
  const held = placed().some((p) => p.id === record.id)
  const open = !!(page || opened)
  placeNotice = held
    ? ''
    : open
      ? `This recording is not in ${record.name}.`
      : `Open a recording of ${record.name}.`
  if (placeNotice) hint(placeNotice)
  return state()
}
function openFile(f: File) {
  if (isJsonFile(f.name)) void openJson(f)
  else void load(f, f.name)
}

const load = (from: Blob | Promise<Blob>, name: string) =>
  begin(name, (mine) => read(mine, Promise.resolve(from)))
async function read(mine: Load<Result>, from: Promise<Blob>) {
  hint(readingNotice)
  try {
    const blob = await within(mine.signal, from)
    const source = sourceWithin(mine.signal, blob)
    const incoming = await openRecording(source, { video: true })
    const mark = await recordingMark(incoming, source).catch(() => null)
    if (mine.signal.aborted) return
    take(mine)
    opened = incoming
    openedMark = mark
    loadError = null
    file = blob
    filename = mine.name
    set('size', `${(blob.size / 1e6).toFixed(1)} MB`)
    timeline(incoming)
    hint('')
    if (incoming.format === 'KUMO') await openScan(incoming, blob, mine.name, source)
    else await openVideo(incoming, mine.name)
  } catch (e) {
    if (pending !== mine) return
    loadError = issueOf(e, 'read_failed', 'Could not read recording.')
    if (page || opened) hint(loadError.message)
    else {
      hint('')
      idle()
    }
  }
}
const readingNotice = 'Reading recording…'

function view(clip: boolean) {
  layout()
  byId('stage').classList.toggle('still', clip)
  hide('still', !clip)
  hide('mesh-settings', true)
  set('frame-export', clip ? 'Save frame · PNG' : 'Save frame · JPG')
  set('quality-label', clip ? 'Frame size' : 'High confidence')
  set('grid-label', clip ? 'Time base' : 'Depth grid')
}

async function openScan(o: OpenedScan, blob: Blob, name: string, source: Scan['source']) {
  const s: Scan = { ...o.index, source }
  scan = s
  view(false)
  const meta = metadata(s)
  const synthetic = meta.source === 'synthetic'
  title(name, synthetic ? 'Synthetic' : 'LiDAR', !synthetic)
  set('duration', `${meta.seconds.toFixed(1)} s`)
  set('grid', meta.depth?.join(' × ') ?? '—')
  set('quality', '—')
  set('total', '—')
  slider('wire').checked = false
  const selector = select('category')
  selector.replaceChildren(new Option('All classes', ''))
  for (const c of classes) selector.add(new Option(c[0].toUpperCase() + c.slice(1), c))
  const partial = o.issues.find((issue) => issue.kind === 'invalid' || issue.code === 'missing_end')
  if (partial) warn(partial.kind === 'invalid' ? `Partial recording. ${partial.message}` : partial.message)
  else if (s.end?.reason !== 'Complete') warn('Recording ended early.')
  cursor = Math.max(0, s.frames.length - 1)
  hide('preview', s.frames.length === 0)
  const built = build(o, blob)
  if (s.frames.length) await choose(o.frameTimes[cursor])
  else renderSelection()
  await built
}

async function openVideo(o: OpenedVideo, name: string) {
  mode = 'image'
  view(true)
  card(null)
  const stream = o.streams[0]
  title(name, o.format, false)
  set('duration', o.span ? `${(o.span[1] - o.span[0]).toFixed(1)} s` : '— s')
  set('entity', 'Frames')
  set('total', cnt(o.frameTimes.length))
  set('quality', stream.orientation ? `${stream.orientation.width} × ${stream.orientation.height}` : '—')
  set('grid', stream.timeBase ?? '—')
  hide('preview', true)
  const notes = o.issues
    .filter((i) => i.kind !== 'missing' && i.code !== 'unsupported_codec')
    .map((i) => i.message)
  notes.push('No depth or scale. Measuring needs a scan of the same place or a known length.')
  warn(notes.join(' '))
  refresh()
  if (o.frameTimes.length) await choose(o.frameTimes[0])
  else renderSelection()
}

async function openPage(mine: Load<Result>) {
  const claim = answers.claim()
  card({ state: 'loading', title: 'Opening the room' })
  try {
    const incoming = readPage()
    title(incoming.name, incoming.source === 'synthetic' ? 'Synthetic' : 'LiDAR', incoming.source === 'arkit')
    const cloudPoints = await within(mine.signal, pagePoints(incoming))
    if (mine.signal.aborted) return
    take(mine)
    page = incoming
    loadError = null
    points = { ...cloudPoints, count: cloudPoints.radii.length }
    mode = 'points'
    view(false)
    for (const answer of incoming.answers) answers.add(answer)
    const held = pagePlaces()
    openedMark = held.mark
    for (const record of held.records) places.set(record.id, record)
    const first = incoming.answers[0]?.picks[0].a.frame
    show(incoming.view, incoming.pictures.find((p) => p.frame === first)?.from ?? null)
    draw()
    card(null)
    noScene()
    standing = incoming.notes?.join(' ') ?? ''
    hint('')
    if (answers.count) await answers.select(1, { claim })
  } catch (e) {
    if (pending !== mine) return
    loadError = issueOf(e, 'page_damaged', 'This page is damaged.')
    card({ state: 'failed', title: 'This room did not open', detail: loadError.message })
  }
}

const sample = () => load(unzipped('fixture'), 'Reference office.kumo')

async function openAnswer(
  given: SizeReference | Promise<SizeReference>,
  place = pending ?? showing,
): Promise<Result> {
  const claim = answers.claim()
  let still = scene?.hold()
  const saved = Promise.resolve(given)
  saved.catch(() => {})
  if (place === pending) {
    const result = await place.done
    if ('error' in result)
      return result.error.code === 'superseded' ? replacedAnswer() : { error: result.error }
    still = scene?.hold()
  }
  try {
    const id = await answerId(await within(place.signal, saved), place.signal)
    if (id === null || !claim()) return replacedAnswer()
    if (answerNotice && byId('notice').textContent === answerNotice) hint('')
    const done = await answers.select(id, { look: still?.() ? 'fly' : undefined, claim })
    return done && claim() ? state() : replacedAnswer()
  } catch (e) {
    return place.signal.aborted || !claim() ? replacedAnswer() : refuseAnswer(e)
  }
}
async function answerId(reference: SizeReference, signal: AbortSignal) {
  if (page) {
    requireRecording(reference, page.description.recordingId)
    const known = answers.find(reference)
    if (known === undefined) throw new Refusal('recording_needed', needsScan().error.message, 'unavailable')
    return known
  }
  if (!opened) throw new Refusal('no_recording', nothingOpen().error.message, 'request')
  if (opened.format !== 'KUMO' || !scan) throw unavailableFor(opened, 'measure')
  const result = await reopenSize(opened, scan, reference)
  return signal.aborted ? null : answers.add(result)
}
let answerNotice = ''
function refuseAnswer(e: unknown): Failure {
  const issue = issueOf(e, 'answer_failed', 'Could not open this answer.')
  answerNotice = issue.message
  hint(answerNotice)
  return { error: issue, ...(e instanceof Refusal ? e.details : {}) }
}

let refusalNotice = ''
function renderMeasured(ends: XYZ[], missed: boolean) {
  if (ends.length === 2) {
    const d = Math.hypot(...ends[0].map((v, k) => v - ends[1][k]))
    hint(`${lengthText(d)} · ${imperialText(d)}`)
  } else if (pressed('measure'))
    hint(missed ? 'Pick a visible point' : ends.length ? 'Pick the second point' : 'Pick the first point')
}
function drawRuler(stage: Scene) {
  const ends = stage.measurement
  const segment = ends.length ? stage.segment(ends[0], ends[1] ?? ends[0]) : null
  const ruler = document.querySelector('#ruler') as SVGElement
  ruler.toggleAttribute('hidden', !segment)
  if (!segment) return
  for (const line of ruler.querySelectorAll('line'))
    for (const [name, v] of Object.entries({
      x1: segment[0].x,
      y1: segment[0].y,
      x2: segment[1].x,
      y2: segment[1].y,
    }))
      line.setAttribute(name, v.toFixed(1))
  for (const [i, dot] of [...ruler.querySelectorAll('circle')].entries()) {
    dot.setAttribute('cx', segment[i].x.toFixed(1))
    dot.setAttribute('cy', segment[i].y.toFixed(1))
  }
}
function clearMarks() {
  setPressed('measure', false)
  scene?.measure(false)
  hint('')
}
function refuse(issue: Issue, details: Record<string, unknown> = {}) {
  measurement = { error: issue, ...details }
  clearMarks()
  refusalNotice = `${issue.code} · ${issue.message}`
  hint(refusalNotice)
  return structuredClone(measurement)
}
function refuseMeasure() {
  if (!opened) return nothingOpen()
  const refusal = unavailableFor(opened, 'measure')
  return refuse(refusal.issue, refusal.details)
}
function measure() {
  if ((!opened && !page) || changing) return
  measuring.drop()
  if (opened && opened.format !== 'KUMO') {
    refuseMeasure()
    return
  }
  stop()
  measurement = null
  if (pressed('measure')) {
    clearMarks()
    return
  }
  setPressed('measure', true)
  scene?.measure(true)
  renderMeasured([], false)
}
const triple = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(finite)
async function measureRequest(request: unknown) {
  if (page) return needsScan()
  const o = opened
  const s = scan
  const current = measuring.take()
  if (!o) return nothingOpen()
  if (o.format !== 'KUMO' || !s) return refuseMeasure()
  const r = (typeof request === 'object' && request ? request : {}) as Record<string, unknown>
  if (!triple(r.a) || !triple(r.b) || (r.known !== undefined && typeof r.known !== 'number'))
    return refuse(fault('invalid_argument', 'Give a and b as [frame, x, y] and known in metres.').error)
  const superseded = () =>
    fault('superseded', 'A newer request or file replaced this measurement before it finished.')
  try {
    const a = await pickPoint(s, r.a)
    if (!current()) return superseded()
    const b = await pickPoint(s, r.b)
    if (!current()) return superseded()
    const known = r.known as number | undefined
    if (known !== undefined && !(known > 0))
      throw new RecordingError('invalid_argument', 'Known length must be positive.', 'request')
    measurement = lengthReport(metadata(s).source, a, b, known)
    clearMarks()
    const ends = [a.world as XYZ, b.world as XYZ]
    scene?.mark(ends)
    renderMeasured(ends, false)
    return structuredClone(measurement)
  } catch (e) {
    if (!current()) return superseded()
    return refuse(issueOf(e, 'measure_failed', 'Could not measure.'))
  }
}
function readPixels(at: unknown) {
  if (
    !Array.isArray(at) ||
    !at.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isInteger(n)))
  )
    return fault('invalid_argument', 'Give pixel positions as [[x, y], …] with whole numbers.')
  if (image?.status === 'error') return { error: image.error }
  if (image?.status !== 'ready')
    return fault('image_not_ready', 'The image for this selection is not ready yet.', 'unavailable')
  const source: CanvasImageSource | undefined = opened?.format === 'KUMO' ? photoBitmap : still
  if (!source)
    return fault('image_not_ready', 'The image for this selection is not ready yet.', 'unavailable')
  const width = source.width,
    height = source.height
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D
  ctx.drawImage(source, 0, 0)
  return (at as [number, number][]).map(([x, y]) =>
    Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height
      ? Array.from(ctx.getImageData(x, y, 1, 1).data)
      : null,
  )
}

async function download() {
  const blob = file
  const o = opened
  if (!blob || o?.format !== 'KUMO' || changing) return
  const name = filename.replace(/\.kumo$/i, '')
  const height = exportLimit()
  const nothing =
    height === Infinity ? 'There is nothing to export.' : 'There is nothing below this height to export.'
  if (mode === 'mesh' && mesh) {
    const cropped = cutMesh(mesh, height)
    if (!cropped.indices.length) hint(nothing)
    else
      offer(
        new Blob([new Uint8Array(glb(cropped))], { type: 'application/octet-stream' }),
        `${name}-${className || 'mesh'}.glb`,
      )
    return
  }
  const current = exporting.take()
  const confidence = cloud?.stats.minConfidence ?? 1
  const save = button('save')
  save.dataset.working = ''
  try {
    const job: Job = { kind: 'export', file: blob, index: o.index, confidence }
    const { cloud: exact } = await runJob('export', job, (n) => {
      if (current()) set('export', `Preparing ${Math.round(100 * n)}%`)
    })
    if (!current() || !exact) return
    if (exact.stats.limited) {
      hint('Too many points for one file here. Use ./kumo points with a larger --voxel.')
      return
    }
    const cropped = cutCloud(exact as Cloud, exact.hits.length, height)
    if (!cropped.hits.length) {
      hint(nothing)
      return
    }
    offer(
      new Blob([new Uint8Array(ply(cropped))], { type: 'application/octet-stream' }),
      `${name}-points.ply`,
    )
    if (!confidence) hint('Exported low confidence points. This scan has no better depth.')
  } catch (e) {
    if (current()) hint((e as Error).message)
  } finally {
    if (current()) {
      delete save.dataset.working
      renderCut()
    }
  }
}
function offer(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.download = name
  a.href = URL.createObjectURL(blob)
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}
function saveFrame() {
  if (!opened || !selected || image?.status !== 'ready' || changing) return
  const base = `${filename.replace(/\.[^.]+$/, '')}-${selected.sample.index}`
  if (opened.format === 'KUMO') {
    if (photoBytes) offer(new Blob([new Uint8Array(photoBytes)], { type: 'image/jpeg' }), `${base}.jpg`)
    return
  }
  still.toBlob((blob) => {
    if (blob) offer(blob, `${base}.png`)
  }, 'image/png')
}

async function copy(id: string, text: string) {
  const old = byId(id).textContent ?? 'Copy'
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    field.value = text
    document.body.appendChild(field)
    field.select()
    const ok = document.execCommand('copy')
    field.remove()
    if (!ok) {
      hint('Clipboard unavailable. Run ./kumo describe to read the recording.')
      return
    }
  }
  set(id, 'Copied')
  button(id).disabled = true
  setTimeout(() => {
    set(id, old)
    button(id).disabled = changing
  }, 1200)
}
function report() {
  const s = scan
  if (!s) {
    const { file: f, description, selection, image: img, measurement: m, places: p } = state()
    return { file: f, description, selection, image: img, places: p, measurement: m }
  }
  return {
    ...metadata(s),
    coordinates: s.info.coordinates,
    view: mode,
    frame: cursor,
    selection: selected,
    limits: { heightY: cut, floorY: roomView?.floor ?? null },
    geometry:
      mode === 'mesh'
        ? { class: className || 'all', triangles: shown.count, bounds: shown.bounds }
        : { points: shown.count, bounds: shown.bounds, sampling: cloud?.stats },
    pickedMetres: scene?.measurement ?? [],
    answers: answers.snapshot().answers,
    object: objects.selected,
    places: placed(),
  }
}
function step1(delta: number) {
  const o = opened
  if (!o?.frameTimes.length) return
  const i = Math.min(o.frameTimes.length - 1, Math.max(0, cursor + delta))
  stop()
  if (pressed('measure')) measure()
  void choose(o.frameTimes[i])
}
function overlay(stage: Scene) {
  const box = byId('canvas')
  const w = box.clientWidth,
    h = box.clientHeight
  const small = w < 560
  const room: [number, number, number, number] = [
    small ? 48 : 84,
    64,
    w - 12,
    h - (currentKind() === 'scan' ? 76 : 14),
  ]
  answers.update(stage, room)
  objects.update(stage, room)
  drawRuler(stage)
  setPressed('top', stage.state.elevation > 89)
}
function startScene() {
  try {
    const stage = new Scene(byId('canvas'))
    scene = stage
    stage.onMeasure = (ends, missed) => {
      measuring.drop()
      renderMeasured(ends, missed)
    }
    stage.onFrame = () => overlay(stage)
    stage.onChoose = (point) => void clickObject(point)
    stage.onLost = (lost) => {
      sceneError = lost
        ? {
            kind: 'unavailable',
            code: 'graphics_lost',
            message: 'The browser stopped the 3D view. Reload the page.',
          }
        : null
      if (lost) noScene()
      else idle()
    }
  } catch {
    sceneError = {
      kind: 'unavailable',
      code: 'no_webgl',
      message: 'Turn on graphics acceleration in the browser settings, or open this page in another browser.',
    }
  }
}
function start() {
  startScene()
  layout()
  hide('sample', !hasSample())
  hide('status-sample', !hasSample())
  for (const id of ['open', 'status-open']) button(id).onclick = () => slider('file').click()
  slider('file').onchange = () => {
    const f = slider('file').files?.[0]
    if (f) openFile(f)
    slider('file').value = ''
  }
  document.addEventListener('dragover', (e) => {
    e.preventDefault()
    byId('stage').classList.add('drag')
  })
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) byId('stage').classList.remove('drag')
  })
  document.addEventListener('drop', (e) => {
    e.preventDefault()
    byId('stage').classList.remove('drag')
    const f = e.dataTransfer?.files[0]
    if (f) openFile(f)
  })
  for (const b of modeButtons) b.onclick = () => void setMode(b.dataset.mode as 'points' | 'signal' | 'mesh')
  slider('cut').oninput = () => {
    const view = roomView
    if (view) setCut(view.floor + slider('cut').valueAsNumber)
  }
  select('category').onchange = () => void setClass(select('category').value)
  slider('wire').onchange = draw
  player.oninput = () => {
    stop()
    if (pressed('measure')) measure()
    void choose(Math.round(player.valueAsNumber * 1000) / 1000)
  }
  player.onkeydown = (e) => {
    const moves: Record<string, number> = {
      ArrowLeft: -1,
      ArrowDown: -1,
      ArrowRight: 1,
      ArrowUp: 1,
      PageDown: -10,
      PageUp: 10,
      Home: -Infinity,
      End: Infinity,
    }
    const delta = moves[e.key]
    if (delta === undefined) return
    e.preventDefault()
    step1(Number.isFinite(delta) ? delta : delta < 0 ? -cursor : Number.MAX_SAFE_INTEGER)
  }
  const at = slider('at')
  at.onchange = () => {
    if (at.value.trim() === '') return
    stop()
    if (pressed('measure')) measure()
    void choose(at.value)
  }
  at.onkeydown = (e) => {
    if (e.key === 'Enter') at.dispatchEvent(new Event('change'))
  }
  button('play').onclick = play
  button('measure').onclick = measure
  button('home').onclick = () => scene?.home()
  button('top').onclick = () => scene?.home(true, !pressed('top'))
  button('guide').onclick = () => support.showModal()
  button('close').onclick = () => support.close()
  for (const id of ['sample', 'status-sample'])
    button(id).onclick = () => {
      support.close()
      void sample()
    }
  button('save').onclick = () => void download()
  button('save-frame').onclick = saveFrame
  button('copy').onclick = () => void copy('copy', JSON.stringify(report(), null, 2))
  button('object-close').onclick = () => objects.drop()
  button('object-copy').onclick = () => void copy('object-copy', JSON.stringify(objects.selected?.reference))
  document.addEventListener('keydown', (e) => {
    if (
      e.altKey ||
      e.metaKey ||
      e.ctrlKey ||
      support.open ||
      (e.target instanceof HTMLInputElement && e.target.type !== 'range') ||
      e.target instanceof HTMLSelectElement
    )
      return
    const clip = currentKind() === 'clip'
    const range = e.target instanceof HTMLInputElement
    switch (e.key.toLowerCase()) {
      case 'f':
        if (!clip) scene?.home(false)
        break
      case 't':
        if (!clip) scene?.home(false, !pressed('top'))
        break
      case 'm':
        measure()
        break
      case 'arrowleft':
        if (clip && !range) step1(-1)
        break
      case 'arrowright':
        if (clip && !range) step1(1)
        break
      case 'escape':
        if (pressed('measure')) measure()
        else if (objects.selected) objects.drop()
        else if (answers.selected !== null) void answers.select(null)
        break
      case '?':
        support.showModal()
        break
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop()
  })
  if (hasRoom()) void begin('', openPage)
  else void sample()
}
start()
