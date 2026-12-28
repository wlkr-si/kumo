import * as T from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { XYZ } from '../core/capture.ts'
import type { DetailInfo } from '../core/detailmodel.ts'
import {
  type DetailPick,
  type DetailSurfaces,
  type DetailView,
  detailLens,
  detailPick,
  detailProjection,
  photoKey,
  surfacesFor,
} from '../core/detailview.ts'
import { Refusal } from '../core/select.ts'
import { decode } from './page.ts'

const get = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E
const text = (id: string, value: string) => {
  get(id).textContent = value
}
const area = get('area'),
  canvas = get<HTMLCanvasElement>('model')
const sample = get<HTMLCanvasElement>('sample'),
  original = get<HTMLCanvasElement>('original')
const frameList = get<HTMLSelectElement>('frame-list')
const modes = ['colour', 'shape', 'support', 'photo'] as const
type Look = (typeof modes)[number]
const looks = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-look]'))
const stamp = (time: number) => {
  const tenths = Math.round(time * 10)
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`
}
const fail = (code: string, message: string) => ({ error: { code, message } })
const invalid = () => fail('invalid_argument', 'Choose a model view and a frame listed by kumo.list().')

async function start() {
  const bytes = decode('detail-data')
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer, '')
  const info = gltf.parser.json.extras.kumo as DetailInfo
  const originalFrame = info.anchor.photo
  type Photo = typeof originalFrame & { recordingId?: string }
  const key = (f: { frame: number; recordingId?: string }) => photoKey(info.recordingId, f)
  const recording = (f: Photo) => f.recordingId ?? info.recordingId
  const second = (f: Photo) => recording(f) !== info.recordingId
  const context = 'context' in info ? info.context : null
  const initial = JSON.parse(get('initial').textContent ?? '') as DetailView
  const surroundings = gltf.scene.children.find((node) => node.userData.surfaces === 'surroundings')
  const controls = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-surfaces]'))
  let surfaces = surfacesFor(info, initial.surfaces)
  const choices = [originalFrame, ...info.sources.filter((s) => key(s) !== key(originalFrame))].sort(
    (a, b) => Number(second(a)) - Number(second(b)) || a.frame - b.frame,
  )
  let frame = originalFrame,
    point: DetailPick | null = null,
    look: Look = 'colour',
    prior: Look = 'colour'
  let active = 0
  const scene = new T.Scene()
  const camera = new T.PerspectiveCamera(info.camera.fov, 1, detailLens.near, detailLens.far)
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true })
  const orbit = new OrbitControls(camera, canvas)
  orbit.zoomToCursor = true
  orbit.screenSpacePanning = true
  const geometry = new T.MeshStandardMaterial({ color: 0xc8d1cb, roughness: 1 })
  const support = new T.MeshBasicMaterial({ vertexColors: true })
  const pieces: { mesh: T.Mesh; material: T.Material; source: DetailInfo['sources'][number] | null }[] = []
  const repeated = new T.Color(0x99fbd4),
    few = new T.Color(0xa6b0ad),
    inferred = new T.Color(0x969bff),
    otherOnly = new T.Color(0x75c6ff),
    conflict = new T.Color(0xffb976)
  gltf.scene.traverse((mesh) => {
    if (!(mesh instanceof T.Mesh)) return
    const material = mesh.material as T.Material
    const source =
      info.sources.find(
        (s) => s.frame === material.userData.frame && s.recordingId === material.userData.recordingId,
      ) ?? null
    const g = mesh.geometry
    const views = g.getAttribute('_kumo_views')
    const shifted = g.getAttribute('_kumo_adjusted')
    const other = g.getAttribute('_kumo_other')
    const colours = new Float32Array(3 * views.count)
    for (let i = 0; i < views.count; i++) {
      const n = views.getX(i)
      const colour = views.getY(i)
        ? conflict
        : other?.getX(i) === n
          ? otherOnly
          : shifted?.getX(i) === n
            ? inferred
            : n >= 2
              ? repeated
              : few
      colour.toArray(colours, 3 * i)
    }
    g.setAttribute('color', new T.BufferAttribute(colours, 3))
    g.computeVertexNormals()
    pieces.push({ mesh, material, source })
  })
  const ray = new T.Raycaster()
  const light = new T.DirectionalLight(0xfff9f1, 2.65)
  scene.add(gltf.scene, new T.HemisphereLight(0xfafdf8, 0xbbc8ce, 0.87), light)
  const lift = new T.Vector3(-0.62, 0.88, 0.18)
  const marker = get('mark')
  const firstHit = () =>
    ray.intersectObjects(
      gltf.scene.children.filter((child) => child.visible),
      true,
    )[0]
  function draw() {
    if (look === 'photo') return
    light.position.copy(camera.position).sub(orbit.target).normalize().add(lift)
    renderer.render(scene, camera)
    marker.hidden = true
    const checked = key(frame) === key(info.pixel) ? info.anchor.modelPosition : null
    const position = point?.position ?? checked
    if (!position) return
    marker.classList.toggle('reference', !point)
    const p = new T.Vector3(...position)
    const xy = p.clone().project(camera)
    if (Math.abs(xy.x) > 1 || Math.abs(xy.y) > 1 || Math.abs(xy.z) > 1) return
    ray.setFromCamera(new T.Vector2(xy.x, xy.y), camera)
    const front = firstHit()
    if (!front || front.point.distanceTo(p) > info.surface.cellMetres * 2) return
    marker.hidden = false
    marker.style.left = `${50 * (xy.x + 1)}%`
    marker.style.top = `${50 * (1 - xy.y)}%`
  }
  function cameraState() {
    return { eye: camera.position.toArray(), target: orbit.target.toArray(), fov: camera.fov }
  }
  const snapshot = () => ({
    id: info.id,
    scope: info.scope ?? 'detail',
    ...(context ? { tracking: info.tracking, correction: context.correction?.status ?? null } : {}),
    ...(surfaces ? { surfaces, hiddenTriangles: hiddenCount() } : {}),
    look,
    frame: frame.frame,
    ...(info.companion ? { recordingId: recording(frame) } : {}),
    point: structuredClone(point),
    ...(info.holdOut ? { checkVisible: !get('check').hidden, marked: !marker.hidden } : {}),
    camera: cameraState(),
    width: canvas.clientWidth,
    height: canvas.clientHeight,
    enlarged: get('large').hasAttribute('data-enlarged'),
  })
  function change(view: DetailView) {
    try {
      detailProjection(view)
    } catch (error) {
      if (error instanceof Refusal) return { error: error.issue }
      return fail('invalid_camera', 'Choose a camera with an eye, target and field of view.')
    }
    const eye = new T.Vector3(...view.eye),
      target = new T.Vector3(...view.target)
    const distance = eye.distanceTo(target)
    orbit.minDistance = Math.min(0.03, distance)
    orbit.maxDistance = Math.max(50, distance)
    camera.position.copy(eye)
    orbit.target.copy(target)
    camera.fov = view.fov
    camera.updateProjectionMatrix()
    orbit.update()
    draw()
    return snapshot()
  }
  function home(view: DetailView = initial) {
    const eye = new T.Vector3(...view.eye),
      target = new T.Vector3(...view.target)
    const fit = Math.max(1, 1.16 / camera.aspect)
    return change({ ...view, eye: eye.sub(target).multiplyScalar(fit).add(target).toArray() as XYZ })
  }
  function resize() {
    const { clientWidth: w, clientHeight: h } = area
    if (!w || !h) return
    const before = camera.aspect
    camera.aspect = w / h
    renderer.setPixelRatio(Math.min(2, devicePixelRatio))
    renderer.setSize(w, h, false)
    camera.updateProjectionMatrix()
    if (before < 1 !== camera.aspect < 1) home()
    draw()
  }
  function photoPixel() {
    if (point?.photo && key(point.photo) === key(frame)) return point.photo.pixel
    if (!point && key(frame) === key(info.pixel)) return [info.pixel.x, info.pixel.y]
  }
  function fullSize(on: boolean) {
    get('large').toggleAttribute('data-enlarged', on)
    const pixel = photoPixel() ?? [original.width / 2, original.height / 2]
    const box = get('large')
    box.scrollTop = on ? pixel[1] - box.clientHeight / 2 : 0
    box.scrollLeft = on ? pixel[0] - box.clientWidth / 2 : 0
    return snapshot()
  }
  async function photo() {
    const ticket = ++active
    const { turn, imageWidth: w, imageHeight: h } = frame
    const url = URL.createObjectURL(new Blob([decode(`photo-${key(frame)}`)], { type: 'image/jpeg' }))
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      if (ticket !== active) return
      const portrait = turn % 180 !== 0
      for (const el of [original, sample]) {
        el.width = portrait ? h : w
        el.height = portrait ? w : h
        const ctx = el.getContext('2d')
        if (!ctx) throw new Error('This view needs a 2D canvas.')
        ctx.save()
        ctx.translate(el.width / 2, el.height / 2)
        ctx.rotate((turn * Math.PI) / 180)
        ctx.drawImage(img, -w / 2, -h / 2, w, h)
        ctx.restore()
        const pixel = photoPixel()
        if (el === sample && pixel) {
          const [x, y] = pixel
          const radius = 0.022 * Math.max(w, h)
          ctx.beginPath()
          ctx.arc(x, y, radius, 0, Math.PI * 2)
          ctx.strokeStyle = '#0b1713'
          ctx.lineWidth = radius * 0.42
          ctx.stroke()
          ctx.strokeStyle = '#99fbd4'
          ctx.lineWidth = radius * 0.22
          ctx.stroke()
        }
      }
      fullSize(false)
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  function hiddenCount() {
    return surfaces === 'nearby' && context?.nearby ? info.surface.triangles - context.nearby.triangles : 0
  }
  function update() {
    const hasPhoto = !point || !!point.photo
    const viewing = look === 'photo'
    if (surroundings) {
      surroundings.visible = surfaces === 'all'
      get('layers').hidden = viewing
      for (const b of controls) b.setAttribute('aria-pressed', String(b.dataset.surfaces === surfaces))
      const count = hiddenCount()
      get('omitted').hidden = !count
      if (count)
        text(
          'omitted',
          `Nearby hides ${count.toLocaleString('en-US')} triangles. All surfaces and the saved GLB include them.`,
        )
    }
    for (const b of looks) {
      b.setAttribute('aria-pressed', String(b.dataset.look === look))
      b.disabled = b.dataset.look === 'photo' && !hasPhoto
    }
    get('large').hidden = !viewing
    canvas.style.visibility = viewing ? 'hidden' : 'visible'
    orbit.enabled = !viewing
    if (!viewing) fullSize(false)
    else marker.hidden = true
    get('legend').hidden = look !== 'support'
    get('help').hidden = look === 'support'
    text(
      'help',
      viewing
        ? 'Choose the photo to zoom · Esc to return'
        : 'Drag to orbit · Pinch or scroll to zoom · Choose a point',
    )
    get('point').hidden = !point
    get('clear').hidden = !point
    get('zoom').hidden = !hasPhoto
    get<HTMLButtonElement>('zoom').disabled = !hasPhoto
    get('zoom').setAttribute('aria-label', viewing ? 'Return to the model' : 'Show source photograph')
    text('expand', viewing ? 'Back to model' : 'Expand')
    frameList.hidden = !hasPhoto
    frameList.value = key(frame)
    const initialFrame = !point && key(frame) === key(info.pixel)
    text(
      'evidence',
      !hasPhoto
        ? 'No matching photo'
        : point
          ? 'Selected point'
          : initialFrame
            ? info.holdOut
              ? 'Held-out photo'
              : 'Starting point'
            : 'Source photo',
    )
    get('check').hidden = !initialFrame || !info.holdOut
    get('centre-note').hidden = !initialFrame || !get('centre-note').textContent
    if (point) {
      const { recorded, adjusted, conflicts, primary, companion } = point.observations
      const range = ({ least, most }: { least: number; most: number }) =>
        least === most ? String(least) : `${least}–${most}`
      text('pixel', point.photo?.pixel.join(', ') ?? 'None')
      text('seen', range(point.observations))
      if (primary && companion) {
        text('first-count', range(primary))
        text('second-count', range(companion))
      }
      if (recorded && adjusted) {
        text('recorded-count', range(recorded))
        text('adjusted-count', range(adjusted))
      }
      text('conflict', String(conflicts))
      text('coordinates', `${point.position.map((x) => x.toFixed(3)).join('  ')} m`)
    }
    draw()
  }
  async function select(next: {
    look?: Look
    frame?: number
    recordingId?: string
    enlarged?: boolean
    surfaces?: DetailSurfaces
  }) {
    if (
      !next ||
      typeof next !== 'object' ||
      Array.isArray(next) ||
      (next.recordingId !== undefined && next.frame === undefined) ||
      Object.keys(next).some((k) => !['look', 'frame', 'recordingId', 'enlarged', 'surfaces'].includes(k))
    )
      return invalid()
    const options = choices.filter(
      (f) => f.frame === next.frame && (next.recordingId === undefined || recording(f) === next.recordingId),
    )
    if (options.length > 1) return fail('ambiguous_frame', 'Give recordingId with this frame number.')
    const choice = next.frame === undefined ? frame : options[0]
    const mode = next.look === undefined ? look : next.look
    if (
      !choice ||
      !modes.includes(mode) ||
      (next.enlarged !== undefined && (typeof next.enlarged !== 'boolean' || mode !== 'photo'))
    )
      return invalid()
    if (next.frame === undefined && point && !point.photo && mode === 'photo')
      return fail('unpainted', 'Clear the point or select another frame to see a photo.')
    let layer = surfaces
    if (next.surfaces !== undefined) {
      try {
        layer = surfacesFor(info, next.surfaces)
      } catch (error) {
        if (error instanceof Refusal) return { error: error.issue }
        throw error
      }
    }
    const refresh =
      (layer !== surfaces && !!point) ||
      choice !== frame ||
      !!(next.frame !== undefined && point && !point.photo)
    surfaces = layer
    if (refresh) {
      point = null
      frame = choice
    }
    if (look !== 'photo') prior = look
    look = mode
    if (look !== 'photo')
      for (const { mesh, material } of pieces)
        mesh.material = look === 'shape' ? geometry : look === 'support' ? support : material
    update()
    if (refresh) await photo()
    if (next.enlarged !== undefined) fullSize(next.enlarged)
    return snapshot()
  }
  async function clear() {
    point = null
    update()
    await photo()
    return snapshot()
  }
  async function reset() {
    point = null
    frame = originalFrame
    await select({ look: 'colour', surfaces: initial.surfaces })
    home()
    await photo()
    return snapshot()
  }
  async function fit() {
    if (!context) return fail('not_room', 'Open a room model to fit the room view.')
    await select({ look: look === 'photo' ? 'colour' : look })
    return home(surfaces === 'all' ? context.all : info.camera)
  }
  async function focus() {
    if (!context) return fail('not_room', 'Open a room model to face the starting point.')
    point = null
    frame = originalFrame
    await select({ look: look === 'photo' ? 'colour' : look })
    change(context.focus)
    await photo()
    return snapshot()
  }
  async function pick(x: number, y: number) {
    if (look === 'photo') return fail('photo_view', 'Choose a point in the model, shape or support view.')
    const w = canvas.clientWidth,
      h = canvas.clientHeight
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= w || y >= h)
      return fail('outside_view', 'Choose a point in the canvas using CSS pixels from the top left.')
    ray.setFromCamera(new T.Vector2((2 * x) / w - 1, 1 - (2 * y) / h), camera)
    const hit = firstHit()
    const piece = hit && pieces.find((p) => p.mesh === hit.object)
    if (!hit?.face || !piece) {
      if (point) await clear()
      return { point: null }
    }
    const ids = [hit.face.a, hit.face.b, hit.face.c]
    const counts = piece.mesh.geometry.getAttribute('_kumo_views')
    const adjusted = piece.mesh.geometry.getAttribute('_kumo_adjusted')
    const companion = piece.mesh.geometry.getAttribute('_kumo_other')
    const examples = piece.mesh.geometry.getAttribute('_kumo_examples')
    const selected = detailPick(
      info,
      hit.point.toArray(),
      piece.source,
      ids.map((i) => counts.getX(i)),
      ids.map((i) => counts.getY(i)),
      adjusted
        ? {
            seen: ids.map((i) => adjusted.getX(i)),
            conflicts: ids.map((i) => adjusted.getY(i)),
          }
        : undefined,
      companion && examples
        ? {
            seen: ids.map((i) => companion.getX(i)),
            conflicts: ids.map((i) => companion.getY(i)),
            examples: ids.map((i) => [
              examples.getX(i),
              examples.getY(i),
              examples.getZ(i),
              examples.getW(i),
            ]),
          }
        : undefined,
    )
    point = selected
    frame = piece.source ?? frame
    update()
    if (selected.photo) await photo()
    return { point: structuredClone(selected) }
  }
  function save() {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }))
    link.download = `${info.id}.glb`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    return { filename: link.download, bytes: bytes.byteLength }
  }
  const toggle = () => select({ look: look === 'photo' ? prior : 'photo' })
  for (const b of looks) b.onclick = () => select({ look: b.dataset.look as Look })
  for (const b of controls) b.onclick = () => select({ surfaces: b.dataset.surfaces as DetailSurfaces })
  get('fit').onclick = fit
  get('zoom').onclick = toggle
  get('large').onclick = () => fullSize(!get('large').hasAttribute('data-enlarged'))
  get('reset').onclick = reset
  get('focus').onclick = focus
  get('clear').onclick = clear
  get('download').onclick = save
  get<HTMLButtonElement>('download').disabled = false
  for (const choice of choices) {
    const label = info.companion ? (second(choice) ? 'Second · ' : 'First · ') : ''
    const suffix = 'recordedPose' in choice && !second(choice) ? ' · Adjusted pose' : ''
    frameList.add(new Option(`${label}Frame ${choice.frame} · ${stamp(choice.time)}${suffix}`, key(choice)))
  }
  frameList.onchange = () => {
    const chosen = choices[frameList.selectedIndex]
    if (chosen) void select({ frame: chosen.frame, recordingId: recording(chosen) })
  }
  let click: { id: number; x: number; y: number } | undefined
  canvas.addEventListener('pointerdown', (e) => {
    click = e.button === 0 && e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY } : undefined
  })
  canvas.addEventListener('pointermove', (e) => {
    if (click && Math.hypot(e.clientX - click.x, e.clientY - click.y) > 4) click = undefined
  })
  canvas.addEventListener('pointerup', (e) => {
    if (click?.id !== e.pointerId) return
    click = undefined
    const box = canvas.getBoundingClientRect()
    void pick(e.clientX - box.left, e.clientY - box.top)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && look === 'photo') {
      void toggle()
      return
    }
    if (e.target !== canvas) return
    if (e.key === 'Enter') {
      void pick(canvas.clientWidth / 2, canvas.clientHeight / 2)
      return
    }
    const v = new T.Spherical().setFromVector3(camera.position.clone().sub(orbit.target))
    switch (e.key) {
      case 'ArrowLeft':
        v.theta -= 0.14
        break
      case 'ArrowRight':
        v.theta += 0.14
        break
      case 'ArrowUp':
        v.phi -= 0.14
        break
      case 'ArrowDown':
        v.phi += 0.14
        break
      case '=':
      case '+':
        v.radius *= 0.85
        break
      case '-':
        v.radius /= 0.85
        break
      default:
        return
    }
    e.preventDefault()
    camera.position.setFromSpherical(v.makeSafe()).add(orbit.target)
    orbit.update()
  })
  const { check, edge, weak } = info.anchor
  const caution =
    check.status === 'missing'
      ? 'No surface at this pixel.'
      : check.status !== 'agrees'
        ? `The first surface is ${Math.round(100 * Math.abs(check.differenceMetres))} cm ${check.status} than the depth reading.`
        : edge || weak
          ? 'The starting pixel is near a depth change.'
          : ''
  if (info.anchor.patch) {
    const { counts } = info.anchor.patch
    text('measured', `${info.anchor.depthMetres.toFixed(3)} m`)
    text('rebuilt', check.depthMetres === null ? 'No surface' : `${check.depthMetres.toFixed(3)} m`)
    text('nearby-check', `${counts.within3cm} / ${counts.checked}`)
    text('missed', String(counts.missing))
    text('name', 'Checked detail')
  }
  if (caution) text('centre-note', `${caution} Check the original photo.`)
  text('place', `Frame ${info.pixel.frame} · ${stamp(info.time)}`)
  if (context) {
    document.title = 'Room view · kumo'
    text('name', info.companion ? 'Room · Two walks' : 'Room view')
    text('radius-name', 'Camera radius')
    const correction = context.correction
    if (info.companion) {
      for (const id of ['other-key', 'first-label', 'first-count', 'second-label', 'second-count'])
        get(id).hidden = false
    }
    if (correction?.status === 'applied') {
      get('adjusted-key').hidden = false
      for (const id of ['recorded-label', 'recorded-count', 'adjusted-label', 'adjusted-count'])
        get(id).hidden = false
    }
    const tracking =
      correction?.status === 'applied'
        ? ` Estimated alignment across frames ${correction.from} and ${correction.to}.`
        : correction
          ? ' Stopped at a tracking break.'
          : ''
    text(
      'span',
      `${info.companion ? 'First walk' : 'Partial view'} from ${stamp(context.firstTime)} to ${stamp(context.lastTime)}.${tracking}${info.companion ? ` ${info.companion.frames.length} frames from a second walk aligned locally.` : ''} Gaps do not establish clearance.`,
    )
    get('span').hidden = false
    get('focus').hidden = false
  }
  get('source').hidden = !info.synthetic
  text('radius', `${info.radiusMetres} m`)
  text('frames', String(info.frames.length + (info.companion?.frames.length ?? 0)))
  text('photos', String(info.holdOut ? info.sources.length : choices.length))
  text('triangles', info.surface.triangles.toLocaleString('en-US'))
  get('cutoff').hidden = !info.stoppedAt.length
  orbit.addEventListener('change', draw)
  resize()
  await reset()
  new ResizeObserver(resize).observe(area)
  get('detail-status').hidden = true
  Object.assign(window, {
    kumo: {
      list: () => structuredClone(info),
      snapshot,
      select,
      pick,
      clear,
      reset,
      focus,
      fit,
      setCamera: change,
      save,
    },
  })
}
start().catch((e) => {
  const message = e instanceof Error ? e.message : 'Could not open this model.'
  text('detail-status', message)
  Object.assign(window, { kumo: fail('detail_load', message) })
})
