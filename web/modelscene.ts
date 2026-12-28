import * as T from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import {
  evidenceColour,
  includesLayer,
  type ModelCamera,
  type ModelHit,
  type ModelSelection,
  modelLens,
  modelPoint,
  modelProjection,
} from '../core/modelview.ts'
import type { Model, ModelPatch } from '../core/readmodel.ts'
import { Refusal } from '../core/select.ts'

type Piece = {
  mesh: T.Mesh
  patch: ModelPatch
  part: ModelPatch['sections'][number]
  bounds: T.Box3[]
  photo: T.MeshBasicMaterial
}

const batch = 3 * 256

function boundsFor(p: Float32Array, indices: Uint32Array) {
  const point = new T.Vector3()
  const bounds: T.Box3[] = []
  for (let i = 0; i < indices.length; i += batch) {
    const box = new T.Box3()
    const end = Math.min(i + batch, indices.length)
    for (let j = i; j < end; j++) box.expandByPoint(point.fromArray(p, 3 * indices[j]))
    bounds.push(box.expandByScalar(0.001))
  }
  return bounds
}

export async function sceneFor(
  { info, patches }: Model,
  canvas: HTMLCanvasElement,
  mark: HTMLElement,
  progress: (n: number) => void,
) {
  const scene = new T.Scene()
  const camera = new T.PerspectiveCamera(32, 1, modelLens.near, modelLens.far)
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true })
  const orbit = new OrbitControls(camera, canvas)
  orbit.zoomToCursor = true
  orbit.screenSpacePanning = true
  orbit.minDistance = 0.06
  orbit.maxDistance = 95
  const pieces = new Map<T.Object3D, Piece>()
  const light = new T.DirectionalLight(0xfff9f1, 2.5)
  scene.add(light, new T.HemisphereLight(0xfafdf8, 0xbbc8ce, 0.95))
  const shape = new T.MeshStandardMaterial({ color: 0xbdc6bf, flatShading: true, roughness: 1 })
  const support = new T.MeshBasicMaterial({ vertexColors: true })
  const visible: T.Object3D[] = []
  const tint = new T.Color()
  const queue = patches.entries()
  let loaded = 0
  const touch = canvas.clientWidth < 760
  const density = touch ? Math.min(1, Math.sqrt(27_000_000 / info.surface.texels)) : 1
  async function add() {
    for (const [, patch] of queue) {
      const { texture, positions, views, sections } = patch
      const photo = new T.MeshBasicMaterial({ color: texture ? 0xffffff : 0x7e8484 })
      if (texture) {
        const { width, height } = texture.source.reduced ?? texture.source
        const options =
          density < 1
            ? {
                resizeWidth: Math.max(1, Math.round(width * density)),
                resizeHeight: Math.max(1, Math.round(height * density)),
                resizeQuality: 'high' as const,
              }
            : {}
        const bitmap = await createImageBitmap(
          new Blob([new Uint8Array(texture.jpeg)], { type: 'image/jpeg' }),
          options,
        )
        const map = new T.Texture(bitmap)
        map.flipY = false
        map.colorSpace = T.SRGBColorSpace
        map.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy())
        map.needsUpdate = true
        photo.map = map
        progress(++loaded)
      }
      const points = new T.BufferAttribute(positions, 3)
      const uv = texture ? new T.BufferAttribute(texture.uv, 2) : undefined
      const rgb = new Float32Array(positions.length)
      for (let i = 0; i < positions.length / 3; i++) tint.setHex(evidenceColour(views, i)).toArray(rgb, i * 3)
      const colour = new T.BufferAttribute(rgb, 3)
      for (const part of sections) {
        const geometry = new T.BufferGeometry()
        geometry.setAttribute('position', points)
        if (uv) geometry.setAttribute('uv', uv)
        geometry.setAttribute('color', colour)
        geometry.setIndex(new T.BufferAttribute(part.indices, 1))
        const mesh = new T.Mesh(geometry, photo)
        pieces.set(mesh, { mesh, photo, patch, part, bounds: boundsFor(positions, part.indices) })
        scene.add(mesh)
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, () => add()))
  const ray = new T.Raycaster()
  ray.near = camera.near
  ray.far = camera.far
  let pin: T.Vector3 | undefined
  let framed = false
  const tools = canvas.parentElement?.querySelector('.tools')
  const controls = canvas.parentElement?.querySelector('.controls')
  let adjusting = false
  function keepInFrame() {
    if (!framed || !pin) return
    const stage = canvas.getBoundingClientRect()
    const top = tools?.getBoundingClientRect().bottom ?? stage.top
    const bottom = controls?.getBoundingClientRect().top ?? stage.bottom
    const s = pin.clone().project(camera)
    const y = stage.top + ((1 - s.y) * stage.height) / 2
    if ((1 - Math.abs(s.x)) * stage.width >= 48 && y >= top + 24 && y <= bottom - 24) return
    const reach = camera.position.distanceTo(orbit.target)
    orbit.target.copy(pin).sub(camera.position).setLength(reach).add(camera.position)
    adjusting = true
    orbit.update()
    adjusting = false
    camera.updateMatrixWorld()
  }
  function locatePin(selected = false) {
    mark.hidden = true
    if (!pin) return
    const s = pin.clone().project(camera)
    if (!(Math.abs(s.x) <= 1 && Math.abs(s.y) <= 1 && Math.abs(s.z) <= 1)) return
    if (!selected) {
      ray.setFromCamera(new T.Vector2(s.x, s.y), camera)
      const hit = ray.intersectObjects(visible, false)[0]
      if (!hit || hit.point.distanceTo(pin) >= 0.035) return
    }
    mark.style.left = `${(s.x + 1) * 50}%`
    mark.style.top = `${(1 - s.y) * 50}%`
    mark.hidden = false
  }
  const frustum = new T.Frustum()
  const projection = new T.Matrix4()
  function updateGroups() {
    camera.updateMatrixWorld()
    frustum.setFromProjectionMatrix(
      projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    )
    for (const { mesh, bounds, part } of pieces.values()) {
      if (!mesh.visible) continue
      const g = mesh.geometry
      g.clearGroups()
      let first = -1
      for (let j = 0; j < bounds.length; j++) {
        if (frustum.intersectsBox(bounds[j])) {
          if (first < 0) first = j * batch
        } else if (first >= 0) {
          g.addGroup(first, j * batch - first, 0)
          first = -1
        }
      }
      if (first >= 0) g.addGroup(first, part.indices.length - first, 0)
    }
  }
  function draw() {
    updateGroups()
    light.position
      .copy(camera.position)
      .sub(orbit.target)
      .normalize()
      .add(new T.Vector3(-0.4, 0.75, 0))
    renderer.render(scene, camera)
    locatePin()
  }
  let pending: number | undefined
  function redraw() {
    pending ??= requestAnimationFrame(() => {
      pending = undefined
      draw()
    })
  }
  orbit.addEventListener('change', redraw)
  canvas.addEventListener('webglcontextrestored', redraw)
  let width = 0,
    height = 0
  function resize() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight
    if (!w || !h) return
    const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(4_000_000 / w / h))
    if (width === w && height === h && renderer.getPixelRatio() === ratio) return
    width = w
    height = h
    renderer.setPixelRatio(ratio)
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    keepInFrame()
    redraw()
  }
  function setCamera(view: ModelCamera, point?: ModelHit | null) {
    modelProjection(view)
    camera.position.fromArray(view.eye)
    orbit.target.fromArray(view.target)
    camera.fov = view.fov
    camera.updateProjectionMatrix()
    orbit.update()
    camera.updateMatrixWorld()
    if (point) {
      pin = new T.Vector3(...point.position)
      framed = true
    }
    redraw()
  }
  function select(choice: ModelSelection) {
    visible.length = 0
    for (const { mesh, part, photo } of pieces.values()) {
      mesh.visible = includesLayer(choice, part)
      if (!mesh.visible) continue
      mesh.material = [choice.look === 'shape' ? shape : choice.look === 'support' ? support : photo]
      visible.push(mesh)
    }
    keepInFrame()
    redraw()
  }
  function pick(x: number, y: number) {
    const w = canvas.clientWidth,
      h = canvas.clientHeight
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= w || y >= h)
      throw new Refusal(
        'outside_view',
        'Choose a point on the canvas in CSS pixels from the top left.',
        'request',
      )
    if (pending !== undefined) updateGroups()
    ray.setFromCamera(new T.Vector2((x * 2) / w - 1, 1 - (y * 2) / h), camera)
    const hit = ray.intersectObjects(visible, false)[0]
    const piece = hit && pieces.get(hit.object)
    if (!piece || hit.faceIndex == null) return null
    framed = false
    pin = hit.point
    locatePin(true)
    return modelPoint(info, piece.patch, piece.part, hit.faceIndex, pin.toArray())
  }
  function keyboard(key: string) {
    const offset = camera.position.clone().sub(orbit.target)
    const polar = new T.Spherical().setFromVector3(offset)
    switch (key) {
      case 'ArrowUp':
        polar.phi -= 0.09
        break
      case 'ArrowDown':
        polar.phi += 0.09
        break
      case 'ArrowLeft':
        polar.theta -= 0.09
        break
      case 'ArrowRight':
        polar.theta += 0.09
        break
      case '+':
      case '=':
        polar.radius *= 0.8
        break
      case '-':
        polar.radius *= 1.25
        break
      default:
        return false
    }
    polar.makeSafe()
    camera.position.setFromSpherical(polar).add(orbit.target)
    orbit.update()
    camera.updateMatrixWorld()
    return true
  }
  resize()
  new ResizeObserver(resize).observe(canvas)
  return {
    select,
    setCamera,
    onCameraChange: (changed: () => void) =>
      orbit.addEventListener('change', () => {
        if (adjusting) return
        framed = false
        changed()
      }),
    pick,
    keyboard,
    clear: () => {
      mark.hidden = true
      framed = false
      pin = undefined
    },
    snapshot: () => ({
      eye: camera.position.toArray(),
      target: orbit.target.toArray(),
      fov: camera.fov,
      width: canvas.clientWidth,
      height: canvas.clientHeight,
    }),
    aspect: () => camera.aspect,
    flush: () => {
      if (pending === undefined) return
      cancelAnimationFrame(pending)
      pending = undefined
      draw()
    },
  }
}
