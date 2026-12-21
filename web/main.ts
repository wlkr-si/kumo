import { asSource, classes, metadata, photo, type Scan } from '../core/capture.ts'
import { type Cloud, type Surface, type Box, dimensions, glb, ply } from '../core/index.ts'
import {
  describeRecording,
  openRecording,
  operationAvailability,
  type Recording,
  RecordingError,
} from '../core/recording.ts'
import { cutCloud, cutMesh, pointSelection } from './cut.ts'
import { Scene } from './scene.ts'
import type { Job } from './worker.ts'

declare const workerText: string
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
const hint = (s: string) => {
  hide('notice', !s)
  set('notice', s)
}
const support = byId('help') as HTMLDialogElement
const player = slider('frame')
const preview = byId('photo') as HTMLImageElement
let scene: Scene
let file: Blob
let filename = 'office.kumo'
let scan: Scan
let recording: Recording
let loadError: RecordingError['issue'] | null = null
let points: Cloud | undefined
let mesh: Surface | undefined
let mode = 'points'
let currentUrl = '',
  photoTask = 0,
  version = 0,
  cursor = 0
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

Object.defineProperty(window, 'kumo', {
  get() {
    const frame = recording?.frameTimes.length ? cursor : undefined
    return structuredClone({
      description: recording ? describeRecording(recording, frame) : null,
      error: loadError,
    })
  },
})

function progress(id: string) {
  const el = slider(id)
  el.style.setProperty(
    '--progress',
    `${(100 * (el.valueAsNumber - Number(el.min))) / Math.max(1, Number(el.max) - Number(el.min))}%`,
  )
}
function state(busy: boolean) {
  window.clearTimeout(selectionTask)
  changing = busy
  button('save').disabled = busy
  button('copy').disabled = busy
  button('measure').disabled = busy
  button('play').disabled =
    busy || mode === 'mesh' || !operationAvailability(recording, cursor).image.available
  player.disabled = button('play').disabled
  slider('cut').disabled = busy
}
function stop() {
  isPlaying = false
  window.clearTimeout(timer)
  button('play').setAttribute('aria-label', 'Play scan')
  button('play').innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 4v16l13-8Z" fill="currentColor"/></svg>'
}
async function previewFrame(i: number) {
  const f = scan.frames[i],
    n = ++photoTask
  if (!f) {
    preview.removeAttribute('src')
    return
  }
  const data = await photo(scan, f)
  if (n !== photoTask) return
  if (currentUrl) URL.revokeObjectURL(currentUrl)
  currentUrl = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'image/jpeg' }))
  preview.src = currentUrl
  set('time', `${f.time.toFixed(2)} s`)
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
  if (!shape || !scan) return
  const b = shape.bounds
  const cut = value('cut')
  limit = cut === 100 ? Infinity : b[1] + ((b[4] - b[1]) * cut) / 100
  set('height', cut === 100 ? 'Full' : `${(limit - b[1]).toFixed(2)} m`)
  progress('cut')
  progress('frame')
  cursor = value('frame')
  count = mode === 'mesh' ? (mesh?.categories.length ?? 0) : (points?.reached[cursor] ?? 0)
  set('entity', mode === 'mesh' ? 'Triangles' : 'Points')
  set('count', mode === 'mesh' ? 'Final mesh' : `${cnt(cursor + 1)} / ${cnt(scan.frames.length)}`)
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
  player.value = String(i)
  void previewFrame(i)
  display()
}

function play() {
  if (isPlaying) {
    stop()
    return
  }
  if (!scan || changing || mode === 'mesh') return
  if (cursor >= scan.frames.length - 1) seek(0)
  if (pressed('measure')) measure()
  isPlaying = true
  button('play').innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" stroke-width="4"/></svg>'
  button('play').setAttribute('aria-label', 'Pause scan')
  function next() {
    const i = cursor
    if (i >= scan.frames.length - 1) {
      stop()
      return
    }
    timer = window.setTimeout(
      () => {
        if (!isPlaying) return
        seek(i + 1)
        next()
      },
      Math.max(40, Math.min(1000, 1000 * (scan.frames[i + 1].time - scan.frames[i].time))),
    )
  }
  next()
}

function render(refit = false) {
  if (!scan) return
  const showMesh = mode === 'mesh'
  const shape = showMesh ? mesh : points
  if (!shape) return
  state(false)
  hint('')
  const warnings = []
  const partial = recording.issues.find((issue) => issue.kind === 'invalid' || issue.code === 'missing_end')
  if (partial)
    warnings.push(partial.kind === 'invalid' ? `Partial recording. ${partial.message}` : partial.message)
  else if (scan.end?.reason !== 'Complete') warnings.push('Recording ended early.')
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
  seek(showMesh ? Math.max(scan.frames.length - 1, 0) : cursor)
}

function rebuild(refit = false) {
  if (!scan) return
  stop()
  if (pressed('measure')) {
    setPressed('measure', false)
    scene.toggle(false)
  }
  const showMesh = mode === 'mesh'
  const operations = operationAvailability(recording)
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
    info: scan.info,
    frames: scan.frames,
    meshes: scan.meshes,
    end: scan.end,
    validBytes: scan.validBytes,
  }
  const pixels = scan.frames.reduce((n, f) => n + f.width * f.height, 0)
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

async function load(blob: Blob, name: string) {
  const ticket = ++version
  stop()
  worker?.terminate()
  worker = undefined
  state(true)
  hint('Reading recording…')
  try {
    const source = asSource(blob)
    const { index, ...incoming } = await openRecording(source)
    if (ticket !== version) return
    recording = incoming
    loadError = null
    scan = { ...index, source }
    file = blob
    filename = name
    mesh = undefined
    points = undefined
    mounted = false
    className = ''
    mode = operationAvailability(recording).pointCloud.available ? 'points' : 'mesh'
    const meta = metadata(scan)
    preview.classList.toggle('portrait', meta.source === 'arkit')
    const sample = meta.source === 'synthetic'
    set('source', sample ? 'Synthetic' : 'LiDAR')
    set('mobile-name', sample ? '' : name.replace(/\.kumo$/i, ''))
    byId('source').classList.toggle('device', !sample)
    set('name', sample ? 'Reference office' : name.replace(/\.kumo$/i, ''))
    set('duration', `${meta.seconds.toFixed(1)} s`)
    set('grid', meta.depth?.join(' × ') ?? '—')
    set('size', `${(blob.size / 1e6).toFixed(1)} MB`)
    set(
      'command',
      `./kumo inspect ${sample && !(blob instanceof File) ? 'dist/office.kumo' : `'${name.replaceAll("'", "'\\''")}'`}`,
    )
    slider('cut').value = '100'
    slider('voxel').value = '20'
    set('spacing', '20 mm')
    progress('voxel')
    select('min').value = '1'
    slider('wire').checked = false
    const selector = select('category')
    selector.replaceChildren(new Option('All classes', ''))
    for (const c of classes) selector.add(new Option(c[0].toUpperCase() + c.slice(1), c))
    cursor = Math.max(0, scan.frames.length - 1)
    player.max = String(cursor)
    player.value = String(cursor)
    hide('preview', scan.frames.length === 0)
    rebuild(true)
  } catch (e) {
    if (ticket !== version) return
    if (scan && mounted) render()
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
async function sample() {
  const raw = atob(byId('fixture').textContent?.trim() ?? '')
  const compressed = Uint8Array.from(raw, (c) => c.charCodeAt(0))
  const file = await new Response(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).blob()
  await load(file, 'office.kumo')
}
function measure() {
  if (!scan || changing) return
  stop()
  setPressed('measure', !pressed('measure'))
  scene.toggle(pressed('measure'))
}
function download() {
  if (!scan || changing) return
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
  const a = document.createElement('a')
  a.download = name + (mode === 'mesh' ? `-${className || 'mesh'}.glb` : '-points.ply')
  a.href = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'application/octet-stream' }))
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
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
      hint('Clipboard unavailable. Run ./kumo inspect to read the scan.')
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
    seek(value('frame'))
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
  button('copy-command').onclick = () => void copy('copy-command', byId('command').textContent ?? '')
  button('copy').onclick = () => {
    const report = {
      ...metadata(scan),
      coordinates: scan.info.coordinates,
      view: mode,
      frame: cursor,
      limits: {
        heightY: Number.isFinite(limit) ? limit : null,
        minConfidence: value('min'),
        pixelStep: step,
        voxelMillimetres: value('voxel'),
      },
      selection:
        mode === 'mesh'
          ? { class: className || 'all', triangles: shown.count, bounds: shown.bounds }
          : { points: shown.count, bounds: shown.bounds, sourceObservations: points?.stats },
      pickedMetres: scene.measurement,
    }
    void copy('copy', JSON.stringify(report, null, 2))
  }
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
    switch (e.key.toLowerCase()) {
      case 'f':
        scene.fit()
        break
      case 't':
        scene.fit(!pressed('top'))
        break
      case 'm':
        measure()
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
  void sample().catch(() => hint('Could not load the sample. Open a .kumo recording.'))
}
try {
  start()
} catch (e) {
  hint('WebGL 2 is required to view this scan.')
  console.error(e)
}
