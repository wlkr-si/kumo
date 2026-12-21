import * as T from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Cloud, Surface, Box } from '../core/geometry.ts'

const signal = [0xfa674a, 0xffbb55, 0x81f9cd].map((n) => new T.Color(n))
const materialColors = [0xe1dacc, 0x8faba4, 0xb8a188, 0xc9cfca, 0xe19857, 0x5cbdac, 0x8fcbdf, 0xae8c70].map(
  (n) => new T.Color(n),
)
const vector = (coords: ArrayLike<number>, index: number) =>
  new T.Vector3(coords[index], coords[index + 1], coords[index + 2])

export class Scene {
  private renderer = new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
  private world = new T.Scene()
  private camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.001, 1000)
  private orbit: OrbitControls
  private object?: T.Points | T.Mesh
  private floor?: T.GridHelper
  private marker = new T.Group()
  private selected: T.Vector3[] = []
  private measuring = false
  private down?: { x: number; y: number }
  private frame = 0
  private box: Box = [-1, -1, -1, 1, 1, 1]
  private span = 4
  private top = false
  private clip = new T.Plane(new T.Vector3(0, -1, 0), 1e6)
  private count = 0
  onMeasure: (hint: string) => void = () => {}
  onTop: (active: boolean) => void = () => {}
  onScale: (label: string, px: number) => void = () => {}

  constructor(private container: HTMLElement) {
    const { renderer, world, camera } = this
    const canvas = renderer.domElement
    container.appendChild(canvas)
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
    renderer.localClippingEnabled = true
    renderer.outputColorSpace = T.SRGBColorSpace
    this.orbit = new OrbitControls(camera, canvas)
    this.orbit.enableDamping = false
    this.orbit.maxZoom = 75
    this.orbit.minZoom = 0.16
    this.orbit.zoomToCursor = true
    this.orbit.addEventListener('change', () => this.invalidate())
    this.orbit.addEventListener('start', () => {
      if (this.top) {
        this.top = false
        this.onTop(false)
      }
    })
    world.add(new T.HemisphereLight(0xfff9df, 0x8b9eaa, 1.7))
    const sun = new T.DirectionalLight(0xfffaf1, 2.0)
    sun.position.set(3, 6, 4)
    world.add(sun, this.marker)
    new ResizeObserver(() => this.size()).observe(container)
    canvas.addEventListener('pointerdown', (e) => {
      this.down = { x: e.clientX, y: e.clientY }
    })
    canvas.addEventListener('pointerup', (e) => {
      if (this.measuring && this.down && Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) < 5)
        this.pick(e)
      this.down = undefined
    })
    this.size()
  }
  private size() {
    const w = this.container.clientWidth,
      h = this.container.clientHeight
    if (!w || !h) return
    const camera = this.camera
    this.renderer.setSize(w, h)
    const half = this.span / 2
    camera.top = half * Math.max(1, h / w)
    camera.bottom = -camera.top
    camera.right = half * Math.max(1, w / h)
    camera.left = -camera.right
    camera.updateProjectionMatrix()
    this.invalidate()
  }
  private invalidate() {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      const pixels = (this.container.clientWidth * this.camera.zoom) / (this.camera.right - this.camera.left)
      const step =
        [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100]
          .reverse()
          .find((v) => v * pixels <= 88) ?? 0.001
      this.onScale(step < 1 ? `${Math.round(step * 1000)} mm` : `${step} m`, step * pixels)
      this.renderer.render(this.world, this.camera)
    })
  }
  private remove(o: T.Object3D) {
    o.removeFromParent()
    if (o instanceof T.Mesh || o instanceof T.Points || o instanceof T.Line) {
      o.geometry.dispose()
      const ms = Array.isArray(o.material) ? o.material : [o.material]
      for (const m of ms) m.dispose()
    }
  }
  private swap(next: T.Points | T.Mesh, b: Box, refit: boolean) {
    this.clear()
    if (this.object) this.remove(this.object)
    this.object = next
    this.world.add(next)
    const previous = this.box
    if (b[0] !== b[3] || b[1] !== b[4] || b[2] !== b[5]) this.box = b
    if (refit || !this.floor || b.some((x, i) => Math.abs(previous[i] - x) > this.span * 0.18)) {
      this.fit()
    }
    this.invalidate()
  }
  fit(top = false) {
    this.top = top
    this.onTop(top)
    const b = this.box
    const center = vector(b, 0).lerp(vector(b, 3), 0.5)
    const span = Math.max(0.1, b[3] - b[0], b[4] - b[1], b[5] - b[2])
    this.span = span * (top ? 1.35 : 1.43)
    this.camera.up.set(0, 1, 0)
    const offset = (top ? new T.Vector3(0, 1, 0.00001) : new T.Vector3(0.57, 0.56, 1)).normalize()
    this.camera.position.copy(center).addScaledVector(offset, span * 3.3)
    this.camera.zoom = 1
    this.camera.far = Math.max(100, span * 20)
    this.orbit.target.copy(center)
    this.orbit.update()
    if (this.floor) this.remove(this.floor)
    const unit = span > 10 ? 1 : span > 2 ? 0.5 : 0.1
    const divisions = Math.min(160, Math.ceil((span * 2) / unit) * 2)
    const grid = new T.GridHelper(divisions * unit, divisions, 0x394641, 0x29332e)
    grid.position.set(center.x, b[1] - 0.014, center.z)
    grid.material.transparent = true
    grid.material.opacity = 0.52
    grid.material.depthWrite = false
    this.world.add(grid)
    this.floor = grid
    this.size()
  }
  points(cloud: Cloud, mode: string, refit: boolean) {
    const g = new T.BufferGeometry()
    g.setAttribute('position', new T.BufferAttribute(cloud.positions, 3))
    const colors = new Float32Array(cloud.positions.length)
    const color = new T.Color()
    for (let i = 0; i < cloud.hits.length; i++) {
      const j = i * 3
      const c =
        mode === 'signal'
          ? color.copy(signal[cloud.confidence[i]]).multiplyScalar(0.28 + (0.72 * cloud.colors[j + 1]) / 255)
          : color.setRGB(
              cloud.colors[j] / 255,
              cloud.colors[j + 1] / 255,
              cloud.colors[j + 2] / 255,
              T.SRGBColorSpace,
            )
      c.toArray(colors, j)
    }
    g.setAttribute('color', new T.BufferAttribute(colors, 3))
    const m = new T.PointsMaterial({
      size: 2.15,
      sizeAttenuation: false,
      vertexColors: true,
      clippingPlanes: [this.clip],
    })
    this.count = cloud.hits.length
    this.swap(new T.Points(g, m), cloud.bounds, refit)
  }
  mesh(model: Surface, wireframe: boolean, refit: boolean) {
    const g = new T.BufferGeometry()
    const p = new Float32Array(model.indices.length * 3),
      color = new Float32Array(p.length)
    for (let i = 0; i < model.indices.length; i++) {
      const j = 3 * model.indices[i]
      p[i * 3] = model.positions[j]
      p[i * 3 + 1] = model.positions[j + 1]
      p[i * 3 + 2] = model.positions[j + 2]
      const c = materialColors[model.categories[Math.floor(i / 3)]] ?? materialColors[0]
      c.toArray(color, i * 3)
    }
    g.setAttribute('position', new T.BufferAttribute(p, 3))
    g.setAttribute('color', new T.BufferAttribute(color, 3))
    g.computeVertexNormals()
    const m = new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: 1,
      wireframe,
      side: T.DoubleSide,
      clippingPlanes: [this.clip],
    })
    this.swap(new T.Mesh(g, m), model.bounds, refit)
  }
  show(count: number, cut: number) {
    this.clip.constant = Number.isFinite(cut) ? cut : 1e6
    if (this.object instanceof T.Points) {
      this.object.geometry.setDrawRange(0, count)
      this.count = count
    }
    this.invalidate()
  }
  private clear() {
    for (const o of this.marker.children.slice()) this.remove(o)
    this.selected = []
    if (this.measuring) this.onMeasure('Pick the first point')
    this.invalidate()
  }
  reset() {
    this.clear()
    if (this.object) this.remove(this.object)
    this.object = undefined
    this.count = 0
    this.invalidate()
  }
  mark(a: T.Vector3Tuple, b: T.Vector3Tuple) {
    this.clear()
    this.add(new T.Vector3(...a))
    this.add(new T.Vector3(...b))
  }
  toggle(active: boolean) {
    this.measuring = active
    this.container.classList.toggle('measure', active)
    this.clear()
    if (!active) this.onMeasure('')
  }
  get measurement() {
    return this.selected.map((p) => p.toArray())
  }
  private pick(e: PointerEvent) {
    if (!this.object) return
    const rect = this.container.getBoundingClientRect()
    const x = (2 * (e.clientX - rect.left)) / rect.width - 1,
      y = 1 - (2 * (e.clientY - rect.top)) / rect.height
    const ray = new T.Raycaster()
    const unit = (this.camera.right - this.camera.left) / rect.width / this.camera.zoom
    ray.params.Points.threshold = unit * 5
    ray.setFromCamera(new T.Vector2(x, y), this.camera)
    const hit = ray
      .intersectObject(this.object, false)
      .find((h) =>
        h.object instanceof T.Points
          ? h.index !== undefined &&
            h.index < this.count &&
            h.object.geometry.getAttribute('position').getY(h.index) <= this.clip.constant
          : h.point.y <= this.clip.constant,
      )
    if (!hit) {
      this.onMeasure('Pick a visible point')
      return
    }
    const p =
      hit.object instanceof T.Points && hit.index !== undefined
        ? new T.Vector3().fromBufferAttribute(hit.object.geometry.getAttribute('position'), hit.index)
        : hit.point
    this.add(p)
  }
  private add(p: T.Vector3) {
    const unit =
      (this.camera.right - this.camera.left) / Math.max(1, this.container.clientWidth) / this.camera.zoom
    if (this.selected.length === 2) this.clear()
    this.selected.push(p)
    const dot = new T.Mesh(
      new T.SphereGeometry(unit * 5, 16, 12),
      new T.MeshBasicMaterial({ color: 0xffae60, depthTest: false }),
    )
    dot.position.copy(p)
    dot.renderOrder = 5
    this.marker.add(dot)
    if (this.selected.length === 1) this.onMeasure('Pick the second point')
    else {
      const line = new T.Line(
        new T.BufferGeometry().setFromPoints(this.selected),
        new T.LineBasicMaterial({ color: 0xffc17e, depthTest: false }),
      )
      line.renderOrder = 4
      this.marker.add(line)
      const d = p.distanceTo(this.selected[0])
      this.onMeasure(`${d.toFixed(3)} m  /  ${(d / 0.0254).toFixed(2)} in`)
    }
    this.invalidate()
  }
}
