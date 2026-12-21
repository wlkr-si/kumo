import { asSource, classes, metadata, photo, type Scan, type XYZ } from '../core/capture.ts'
import { type Cloud, type Surface, type Box, dimensions, glb, ply } from '../core/index.ts'
import { lengthReport, pickPoint } from '../core/measure.ts'
import {
  describeRecording,
  type Opened,
  type OpenedVideo,
  openRecording,
  operationAvailability,
  RecordingError,
  Refusal,
  unavailableFor,
} from '../core/recording.ts'
import { type Selection, selectTime } from '../core/select.ts'
import { cutCloud, cutMesh, pointSelection } from './cut.ts'
import { Scene } from './scene.ts'
import { decodeVideoSample } from './video.ts'
import type { Job } from './worker.ts'

declare const workerText: string
type Issue = RecordingError['issue']
type Failure = { error: Issue } & Record<string, unknown>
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
const value = (id: string) => Number(slider(id).value)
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
const hint = (s: string) => {
  hide('notice', !s)
  set('notice', s)
}
const support = byId('help') as HTMLDialogElement
const player = slider('frame')
const preview = byId('photo') as HTMLImageElement
const still = byId('still-canvas') as HTMLCanvasElement
let scene: Scene
let file: Blob
let filename = 'office.kumo'
let opened: Opened | undefined
let scan: Scan | undefined
let loadError: Issue | null = null
let points: Cloud | undefined
let mesh: Surface | undefined
let mode = 'points'
let currentUrl = '',
  photoTask = 0,
  version = 0,
  cursor = 0
let photoBytes: Uint8Array | undefined
let selected: Selection | null = null
let selectionError: Failure | null = null
let image: ImageState | null = null
let measurement: Record<string, unknown> | null = null
let worker: Worker | undefined
let isPlaying = false
let changing = false
let timer = 0
let mounted = false
let className = ''
let count = 0
let limit = Infinity
let shown = { count: 0, bounds: [0, 0, 0, 0, 0, 0] as Box }
let selectedMesh: Surface | undefined
let selectionTask = 0
let step = 1
const workerUrl = URL.createObjectURL(new Blob([workerText], { type: 'text/javascript' }))

function snapshot() {
  const frame = selected?.sample.index ?? (opened?.frameTimes.length ? cursor : undefined)
  return structuredClone({
    file: opened ? { name: filename, format: opened.format, bytes: file.size } : null,
    description: opened ? describeRecording(opened, frame) : null,
    error: loadError,
    selection: selected,
    selectionError,
    image,
    view: opened?.format === 'KUMO' ? mode : opened ? 'image' : null,
    measurement,
    picked: scene?.measurement ?? [],
    busy: changing,
  })
}
const api = {
  select: (s: number | string) => choose(s),
  measure: (request: { a: number[]; b: number[]; known?: number }) => measureRequest(request),
  pixels: (at: [number, number][]) => readPixels(at),
  open: (blob: Blob, name = 'recording') => load(blob, name).then(snapshot),
  openSample: () => sample().then(snapshot),
}
Object.defineProperty(window, 'kumo', {
  get() {
    return Object.freeze({ ...snapshot(), ...api })
  },
})

function progress(id: string) {
  const el = slider(id)
  el.style.setProperty(
    '--progress',
    `${(100 * (el.valueAsNumber - Number(el.min))) / Math.max(1e-9, Number(el.max) - Number(el.min))}%`,
  )
}
function imageAvailable() {
  return !!opened && opened.frameTimes.length > 0 && operationAvailability(opened, cursor).image.available
}
function state(busy: boolean) {
  window.clearTimeout(selectionTask)
  changing = busy
  const video = opened && opened.format !== 'KUMO'
  button('save').disabled = busy
  button('copy').disabled = busy
  button('measure').disabled = busy
  button('save-frame').disabled = busy || image?.status !== 'ready'
  button('play').disabled =
    busy || mode === 'mesh' || !imageAvailable() || (opened?.frameTimes.length ?? 0) < 2
  player.disabled = video ? busy || !opened?.frameTimes.length : button('play').disabled
  slider('at').disabled = busy || !opened?.frameTimes.length
  slider('cut').disabled = busy
}
function stop() {
  isPlaying = false
  window.clearTimeout(timer)
  button('play').setAttribute('aria-label', 'Play')
  button('play').innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 4v16l13-8Z" fill="currentColor"/></svg>'
}
async function previewFrame(i: number) {
  const s = scan
  const f = s?.frames[i],
    n = ++photoTask
  if (!s || !f) {
    preview.removeAttribute('src')
    return
  }
  image = { status: 'loading' }
  try {
    const data = await photo(s, f)
    if (n !== photoTask) return
    photoBytes = data
    if (currentUrl) URL.revokeObjectURL(currentUrl)
    currentUrl = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'image/jpeg' }))
    preview.src = currentUrl
    set('time', `${f.time.toFixed(2)} s`)
    image = {
      status: 'ready',
      format: 'jpeg',
      width: f.imageWidth,
      height: f.imageHeight,
      rotation: 0,
      transformApplied: false,
      decoder: 'stored',
    }
  } catch (e) {
    if (n !== photoTask) return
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
}

async function videoFrame(o: OpenedVideo, i: number) {
  const n = ++photoTask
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
    return
  }
  image = { status: 'loading' }
  button('save-frame').disabled = true
  const slow = window.setTimeout(() => {
    if (n !== photoTask) return
    figure.dataset.state = 'loading'
    set('still-note', 'Decoding frame…')
  }, 150)
  const result = await decodeVideoSample(file, o.video.movie, i)
  window.clearTimeout(slow)
  if (n !== photoTask) {
    if (result.ok) result.bitmap.close()
    return
  }
  if (!result.ok) {
    image = { status: 'error', error: { kind: 'unsupported', code: result.code, message: result.message } }
    figure.dataset.state = 'error'
    set('still-note', result.message)
    return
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
  if (document.activeElement !== at) at.value = String(requested)
}

async function choose(time: number | string): Promise<ReturnType<typeof snapshot> | Failure> {
  const o = opened
  if (!o) {
    const failure = {
      error: { kind: 'request' as const, code: 'no_recording', message: 'Open a recording first.' },
    }
    return failure
  }
  let selection: Selection
  try {
    selection = selectTime(o.timeline, time)
  } catch (e) {
    if (!(e instanceof RecordingError)) throw e
    selectionError = { error: e.issue, ...(e instanceof Refusal ? e.details : {}) }
    selectionHint(e.issue.message)
    return structuredClone(selectionError)
  }
  selected = selection
  selectionError = null
  if (refusalNotice && byId('notice').textContent === refusalNotice) hint('')
  selectionHint('')
  cursor = selection.sample.index
  setTimeline(selection.requested)
  renderSelection()
  if (o.format === 'KUMO') {
    display()
    await previewFrame(cursor)
  } else await videoFrame(o, cursor)
  state(changing)
  renderSelection()
  return snapshot()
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
function quoted(path: string) {
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`
}
function inputPath() {
  return opened?.format === 'KUMO' && !(file instanceof File) && scan && metadata(scan).source === 'synthetic'
    ? 'dist/office.kumo'
    : quoted(filename)
}
function renderSelection() {
  const o = opened
  const s = selected
  const id = byId('recording-id')
  id.textContent = o ? shortId(o.recordingId) : '—'
  id.title = o?.recordingId ?? ''
  set('sample-index', s ? `#${s.sample.index} of ${cnt(o?.frameTimes.length ?? 0)}` : '—')
  byId('sample-index').title = s?.sampleId ?? ''
  set('requested', s ? seconds(s.requested) : '—')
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
  set(
    'equivalent',
    o && s ? `./kumo describe ${inputPath()} --time ${s.requested}` : './kumo describe dist/office.kumo',
  )
  if (o && o.format !== 'KUMO')
    set(
      'legend',
      s
        ? `#${s.sample.index} · ${seconds(s.actual)}${s.gap ? ` · held until ${s.gap.end.toFixed(3)} s` : ''}`
        : '',
    )
  set('count', o && s ? `${cnt(cursor + 1)} / ${cnt(o.frameTimes.length)}` : '— / —')
  if (o?.format === 'KUMO' && mode === 'mesh') set('count', 'Final mesh')
}

function selection() {
  if (mode === 'mesh' && mesh) {
    selectedMesh = cutMesh(mesh, limit)
    shown = { count: selectedMesh.categories.length, bounds: selectedMesh.bounds }
  } else if (points) {
    shown = pointSelection(points, count, limit)
  }
  set('total', cnt(shown.count))
  set(
    'span',
    shown.count
      ? dimensions(shown.bounds)
          .map((v) => v.toFixed(2))
          .join(' × ')
      : '—',
  )
  button('save').disabled = changing || !shown.count || (mode !== 'mesh' && !!points?.stats.limited)
  button('copy').disabled = changing
  const empty = 'Nothing in this selection. Try another filter.'
  if (!shown.count) hint(empty)
  else if (byId('notice').textContent === empty) hint('')
}

function display(adjusting = false) {
  const shape = mode === 'mesh' ? mesh : points
  const s = scan
  if (!shape || !s) return
  const b = shape.bounds
  const cut = value('cut')
  limit = cut === 100 ? Infinity : b[1] + ((b[4] - b[1]) * cut) / 100
  set('height', cut === 100 ? 'Full' : `${(limit - b[1]).toFixed(2)} m`)
  progress('cut')
  progress('frame')
  count = mode === 'mesh' ? (mesh?.categories.length ?? 0) : (points?.reached[cursor] ?? 0)
  set('entity', mode === 'mesh' ? 'Triangles' : 'Points')
  set('count', mode === 'mesh' ? 'Final mesh' : `${cnt(cursor + 1)} / ${cnt(s.frames.length)}`)
  scene.show(count, limit)
  window.clearTimeout(selectionTask)
  selectedMesh = undefined
  if (adjusting && mode === 'mesh' && count > 30000) {
    set('total', '…')
    set('span', '…')
    button('save').disabled = true
    button('copy').disabled = true
    selectionTask = window.setTimeout(selection, 120)
  } else selection()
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

function render(refit = false) {
  const s = scan
  const o = opened
  if (!s || !o) return
  const showMesh = mode === 'mesh'
  const shape = showMesh ? mesh : points
  if (!shape) return
  state(false)
  hint('')
  const warnings = []
  const partial = o.issues.find((issue) => issue.kind === 'invalid' || issue.code === 'missing_end')
  if (partial)
    warnings.push(partial.kind === 'invalid' ? `Partial recording. ${partial.message}` : partial.message)
  else if (s.end?.reason !== 'Complete') warnings.push('Recording ended early.')
  if (!showMesh && step > 1)
    warnings.push(`Preview sampled every ${step} pixels. Use the CLI for full detail.`)
  if (!showMesh && points?.stats.limited) warnings.push('Point budget reached. Increase voxel size.')

  hide('warning', warnings.length === 0)
  set('warning', warnings.join(' '))
  if (showMesh && mesh) scene.mesh(mesh, slider('wire').checked, refit || !mounted)
  if (!showMesh && points) scene.points(points, mode, refit || !mounted)
  mounted = true
  const stats = points?.stats
  set('quality', stats?.valid ? `${((stats.high / stats.valid) * 100).toFixed(1)}%` : '—')
  set('export', showMesh ? 'Export mesh · GLB' : 'Export points · PLY')
  seek(showMesh ? Math.max(s.frames.length - 1, 0) : cursor)
}

function rebuild(refit = false) {
  const s = scan
  const o = opened
  if (!s || !o) return
  stop()
  if (pressed('measure')) {
    setPressed('measure', false)
    scene.toggle(false)
  }
  const showMesh = mode === 'mesh'
  const operations = operationAvailability(o)
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
    b.disabled =
      b.dataset.mode === 'mesh' ? !operations.meshExport.available : !operations.pointCloud.available
  }
  hide('point-settings', showMesh)
  hide('mesh-settings', !showMesh)
  set(
    'legend',
    mode === 'signal' ? ['Mint high', 'Amber mid', 'Red low'].slice(0, 3 - value('min')).join(' · ') : '',
  )
  worker?.terminate()
  worker = undefined
  if (showMesh ? !!mesh : !!points) {
    render(refit)
    return
  }
  state(true)
  hint(showMesh ? 'Building mesh…' : 'Projecting depth…')
  const index = {
    info: s.info,
    frames: s.frames,
    meshes: s.meshes,
    end: s.end,
    validBytes: s.validBytes,
  }
  const pixels = s.frames.reduce((n, f) => n + f.width * f.height, 0)
  step = Math.max(1, Math.ceil(Math.sqrt(pixels / 8e6)))
  const job: Job = {
    file,
    index,
    mode: showMesh ? 'mesh' : 'points',
    filter: className,
    options: { confidence: value('min'), voxel: value('voxel') / 1000, pixelStep: step, limit: 950000 },
  }
  const runner = new Worker(workerUrl)
  worker = runner
  runner.onmessage = (e) => {
    if (worker !== runner) return
    if (e.data.progress) {
      const [n, total] = e.data.progress
      hint(`Projecting depth · ${cnt(n)} / ${cnt(total)}`)
      return
    }
    runner.terminate()
    worker = undefined
    if (e.data.error) {
      hint(e.data.error)
      return
    }
    if (e.data.cloud) points = e.data.cloud
    if (e.data.mesh) mesh = e.data.mesh
    render(refit)
  }
  runner.onerror = () => {
    if (worker === runner) hint('Geometry worker failed. Try a smaller recording.')
  }
  runner.postMessage(job)
}

function forget() {
  stop()
  if (pressed('measure')) setPressed('measure', false)
  scene.toggle(false)
  scene.reset()
  selected = null
  selectionError = null
  selectionHint('')
  image = null
  measurement = null
  photoBytes = undefined
  photoTask++
  cursor = 0
  mesh = undefined
  points = undefined
  scan = undefined
  mounted = false
  className = ''
  hide('warning', true)
  set('legend', '')
  preview.removeAttribute('src')
  const ctx = still.getContext('2d') as CanvasRenderingContext2D
  ctx.clearRect(0, 0, still.width, still.height)
  byId('still').dataset.state = ''
  set('still-note', '')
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

async function load(blob: Blob, name: string) {
  const ticket = ++version
  stop()
  worker?.terminate()
  worker = undefined
  state(true)
  hint('Reading recording…')
  try {
    const source = asSource(blob)
    const incoming = await openRecording(source, { video: true })
    if (ticket !== version) return
    forget()
    opened = incoming
    loadError = null
    file = blob
    filename = name
    set('size', `${(blob.size / 1e6).toFixed(1)} MB`)
    timeline(incoming)
    if (incoming.format === 'KUMO') await openScan(incoming, blob, name, source)
    else await openVideo(incoming, name)
  } catch (e) {
    if (ticket !== version) return
    if (scan && mounted) render()
    else state(false)
    loadError =
      e instanceof RecordingError
        ? e.issue
        : {
            kind: 'invalid',
            code: 'read_failed',
            message: e instanceof Error ? e.message : 'Could not read recording.',
          }
    hint(loadError.message)
  }
}

function view(video: boolean) {
  byId('stage').classList.toggle('still', video)
  hide('still', !video)
  hide('geometry', video)
  hide('save', video)
  set('frame-export', video ? 'Save frame · PNG' : 'Save frame · JPG')
  set('quality-label', video ? 'Frame size' : 'High confidence')
  set('grid-label', video ? 'Time base' : 'Depth grid')
  set('footnote', video ? 'Arrow keys step one frame' : 'Drag to orbit · Shift to pan · Scroll to zoom')
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
    if (video) {
      b.disabled = true
      b.setAttribute('aria-pressed', 'false')
    }
  }
}

async function openScan(
  o: Extract<Opened, { format: 'KUMO' }>,
  blob: Blob,
  name: string,
  source: ReturnType<typeof asSource>,
) {
  const { index } = o
  const s: Scan = { ...index, source }
  scan = s
  view(false)
  mode = operationAvailability(o).pointCloud.available ? 'points' : 'mesh'
  const meta = metadata(s)
  preview.classList.toggle('portrait', meta.source === 'arkit')
  const synthetic = meta.source === 'synthetic'
  set('source', synthetic ? 'Synthetic' : 'LiDAR')
  set('mobile-name', synthetic ? '' : name.replace(/\.kumo$/i, ''))
  byId('source').classList.toggle('device', !synthetic)
  set('name', synthetic ? 'Reference office' : name.replace(/\.kumo$/i, ''))
  set('duration', `${meta.seconds.toFixed(1)} s`)
  set('grid', meta.depth?.join(' × ') ?? '—')
  set('quality', '—')
  set('total', '—')
  set('command', `./kumo inspect ${synthetic && !(blob instanceof File) ? 'dist/office.kumo' : quoted(name)}`)
  slider('cut').value = '100'
  slider('voxel').value = '20'
  set('spacing', '20 mm')
  progress('voxel')
  select('min').value = '1'
  slider('wire').checked = false
  const selector = select('category')
  selector.replaceChildren(new Option('All classes', ''))
  for (const c of classes) selector.add(new Option(c[0].toUpperCase() + c.slice(1), c))
  cursor = Math.max(0, s.frames.length - 1)
  hide('preview', s.frames.length === 0)
  if (s.frames.length) await choose(o.frameTimes[cursor])
  else renderSelection()
  rebuild(true)
}

async function openVideo(o: OpenedVideo, name: string) {
  view(true)
  mode = 'image'
  const stream = o.streams[0]
  set('source', o.format)
  byId('source').classList.remove('device')
  set('name', name)
  set('mobile-name', name)
  set('duration', o.span ? `${(o.span[1] - o.span[0]).toFixed(1)} s` : '— s')
  set('entity', 'Frames')
  set('total', cnt(o.frameTimes.length))
  set('quality', stream.orientation ? `${stream.orientation.width} × ${stream.orientation.height}` : '—')
  set('grid', stream.timeBase ?? '—')
  set('command', `./kumo describe ${quoted(name)}`)
  hide('preview', true)
  const notes = o.issues
    .filter((i) => i.kind !== 'missing' && i.code !== 'unsupported_codec')
    .map((i) => i.message)
  notes.push('No depth or scale. Measuring needs a scan of the same place or a known length.')
  hide('warning', false)
  set('warning', notes.join(' '))
  set('export', 'Export points · PLY')
  hint('')
  state(false)
  if (o.frameTimes.length) await choose(o.frameTimes[0])
  else renderSelection()
  state(false)
}

async function sample() {
  const raw = atob(byId('fixture').textContent?.trim() ?? '')
  const compressed = Uint8Array.from(raw, (c) => c.charCodeAt(0))
  const file = await new Response(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).blob()
  await load(file, 'office.kumo')
}
let refusalNotice = ''
function refuseMeasure() {
  const o = opened
  if (!o) return null
  const refusal = unavailableFor(o, 'measure')
  measurement = { error: refusal.issue, ...refusal.details }
  refusalNotice = `${refusal.issue.code} · ${refusal.issue.message}`
  hint(refusalNotice)
  return structuredClone(measurement)
}
function measure() {
  if (!opened || changing) return
  if (opened.format !== 'KUMO') {
    refuseMeasure()
    return
  }
  stop()
  setPressed('measure', !pressed('measure'))
  scene.toggle(pressed('measure'))
}
async function measureRequest(request: { a: number[]; b: number[]; known?: number }) {
  const o = opened
  const s = scan
  if (!o) return { error: { kind: 'request', code: 'no_recording', message: 'Open a recording first.' } }
  if (o.format !== 'KUMO' || !s) return refuseMeasure()
  try {
    const known = request.known ?? 0
    const a = await pickPoint(s, request.a)
    const b = await pickPoint(s, request.b)
    if (request.known !== undefined && !(known > 0)) throw new Error('Known length must be positive.')
    measurement = lengthReport(metadata(s).source, a, b, known)
    if (pressed('measure')) setPressed('measure', false)
    scene.toggle(false)
    scene.mark(a.world as XYZ, b.world as XYZ)
    return structuredClone(measurement)
  } catch (e) {
    return {
      error: {
        kind: 'request',
        code: 'invalid_argument',
        message: e instanceof Error ? e.message : 'Could not measure.',
      },
    }
  }
}
async function readPixels(at: [number, number][]) {
  if (image?.status !== 'ready') return null
  let source: CanvasImageSource = still
  let width = still.width,
    height = still.height
  if (opened?.format === 'KUMO') {
    if (!photoBytes) return null
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(photoBytes)], { type: 'image/jpeg' }))
    source = bitmap
    width = bitmap.width
    height = bitmap.height
  }
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D
  ctx.drawImage(source, 0, 0)
  if (source instanceof ImageBitmap) source.close()
  return at.map(([x, y]) =>
    Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height
      ? Array.from(ctx.getImageData(x, y, 1, 1).data)
      : null,
  )
}
function download() {
  const s = scan
  if (!s || changing) return
  const name = filename.replace(/\.kumo$/i, '')
  let data: Uint8Array
  if (mode === 'mesh' && mesh) {
    const cropped = selectedMesh ?? cutMesh(mesh, limit)
    if (!cropped.indices.length) {
      hint('No triangles below this height.')
      return
    }
    data = glb(cropped)
  } else if (points) {
    const cropped = cutCloud(points, count, limit)
    if (!cropped.hits.length) {
      hint('No points below this height.')
      return
    }
    data = ply(cropped)
  } else return
  offer(
    new Blob([new Uint8Array(data)], { type: 'application/octet-stream' }),
    name + (mode === 'mesh' ? `-${className || 'mesh'}.glb` : '-points.ply'),
  )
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
    ;(support.open ? support : document.body).appendChild(field)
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
    const { file: f, description, selection, image: img, measurement: m } = snapshot()
    return { file: f, description, selection, image: img, measurement: m }
  }
  return {
    ...metadata(s),
    coordinates: s.info.coordinates,
    view: mode,
    frame: cursor,
    selection: selected,
    limits: {
      heightY: Number.isFinite(limit) ? limit : null,
      minConfidence: value('min'),
      pixelStep: step,
      voxelMillimetres: value('voxel'),
    },
    geometry:
      mode === 'mesh'
        ? { class: className || 'all', triangles: shown.count, bounds: shown.bounds }
        : { points: shown.count, bounds: shown.bounds, sourceObservations: points?.stats },
    pickedMetres: scene.measurement,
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
function start() {
  scene = new Scene(byId('canvas'))
  scene.onMeasure = hint
  scene.onTop = (active) => setPressed('top', active)
  scene.onScale = (s, n) => {
    set('scale', s)
    byId('scale').style.setProperty('--width', `${n}px`)
  }
  button('open').onclick = () => slider('file').click()
  slider('file').onchange = () => {
    const f = slider('file').files?.[0]
    if (f) void load(f, f.name)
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
    if (f) void load(f, f.name)
  })
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-mode]'))
    b.onclick = () => {
      const prior = mode
      mode = b.dataset.mode ?? 'points'
      slider('cut').value = '100'
      rebuild(!!className && (prior === 'mesh' || mode === 'mesh'))
    }
  slider('voxel').oninput = () => {
    progress('voxel')
    set('spacing', `${value('voxel')} mm`)
  }
  slider('voxel').onchange = select('min').onchange = () => {
    points = undefined
    rebuild()
  }
  slider('cut').oninput = () => {
    if (pressed('measure')) measure()
    display(true)
  }
  select('category').onchange = () => {
    className = select('category').value
    mesh = undefined
    rebuild(true)
  }
  slider('wire').onchange = () => render()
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
  button('home').onclick = () => scene.fit()
  button('top').onclick = () => scene.fit(!pressed('top'))
  button('guide').onclick = () => support.showModal()
  button('close').onclick = () => support.close()
  button('sample').onclick = () => {
    support.close()
    void sample()
  }
  button('save').onclick = download
  button('save-frame').onclick = saveFrame
  button('copy-command').onclick = () => void copy('copy-command', byId('command').textContent ?? '')
  button('copy-equivalent').onclick = () => void copy('copy-equivalent', byId('equivalent').textContent ?? '')
  button('copy').onclick = () => void copy('copy', JSON.stringify(report(), null, 2))
  document.addEventListener('keydown', (e) => {
    if (
      e.altKey ||
      e.metaKey ||
      e.ctrlKey ||
      support.open ||
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLSelectElement
    )
      return
    const video = opened && opened.format !== 'KUMO'
    switch (e.key.toLowerCase()) {
      case 'f':
        if (!video) scene.fit()
        break
      case 't':
        if (!video) scene.fit(!pressed('top'))
        break
      case 'm':
        measure()
        break
      case 'arrowleft':
        if (video) step1(-1)
        break
      case 'arrowright':
        if (video) step1(1)
        break
      case 'escape':
        if (pressed('measure')) measure()
        break
      case '?':
        support.showModal()
        break
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop()
  })
  void sample().catch(() => hint('Could not load the sample. Open a .kumo recording or a video.'))
}
try {
  start()
} catch (e) {
  hint('WebGL 2 is required to view this scan.')
  console.error(e)
}
