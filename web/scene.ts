import * as T from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { XYZ } from '../core/capture.ts'
import type { Box, Surface } from '../core/geometry.ts'
import type { RoomPoints } from '../core/view.ts'

const signal = [
  [250, 103, 74],
  [255, 187, 85],
  [129, 249, 205],
]
const materialColors = [0xe1dacc, 0x8faba4, 0xb8a188, 0xc9cfca, 0xe19857, 0x5cbdac, 0x8fcbdf, 0xae8c70].map(
  (n) => new T.Color(n),
)
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const radians = Math.PI / 180
const field = 32
const hiddenFacing = 0.15
const minNormal = 0.3
const minRadius = 0.8
const depthBias = 0.5

const liftedShader = `
varying float vHeight;
void main() {
  vHeight = position.y;
  vec4 seen = viewMatrix * vec4(position, 1.0);
  seen.xyz *= 1.0 - 0.012 / max(length(seen.xyz), 0.1);
  gl_Position = projectionMatrix * seen;
}`
const tintShader = `
uniform float cut;
varying float vHeight;
void main() {
  if (vHeight > cut) discard;
  gl_FragColor = vec4(0.6, 0.984, 0.83, 0.38);
}`
const vertexShader = `
uniform float scale, cut;
attribute vec3 tint;
attribute float radius;
varying vec3 vTint, vNormal;
varying float vRadius, vDistance;
void main() {
  vec3 facing = normalize(normal);
  if (position.y > cut || dot(facing, normalize(cameraPosition - position)) < ${hiddenFacing}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 1.0;
    return;
  }
  vec4 seen = viewMatrix * vec4(position, 1.0);
  vec3 turned = normalize(mat3(viewMatrix) * facing);
  vNormal = normalize(vec3(turned.xy, max(turned.z, ${minNormal})));
  vTint = tint;
  vDistance = -seen.z;
  vRadius = max(radius, ${minRadius} * vDistance / scale);
  gl_Position = projectionMatrix * seen;
  gl_PointSize = 2.0 * vRadius * scale / vDistance;
}`
const fragmentShader = `
uniform mat4 projectionMatrix;
#ifdef POINT_WINDOW
uniform vec4 opening;
#endif
varying vec3 vTint, vNormal;
varying float vRadius, vDistance;
void main() {
  vec2 offset = vec2(gl_PointCoord.x - 0.5, 0.5 - gl_PointCoord.y) * 2.0 * vRadius;
  float rise = -dot(vNormal.xy, offset) / vNormal.z;
  float spread = dot(offset, offset) + rise * rise;
  if (spread > vRadius * vRadius) discard;
  float depth = vDistance - rise + ${depthBias} * spread / vRadius;
#ifdef POINT_WINDOW
  if (depth < opening.w && distance(gl_FragCoord.xy, opening.xy) < opening.z) discard;
#endif
  vec4 clip = projectionMatrix * vec4(0.0, 0.0, -depth, 1.0);
  gl_FragDepth = 0.5 * clip.z / clip.w + 0.5;
  gl_FragColor = vec4(vTint, 1.0);
}`

export type CameraState = { azimuth: number; elevation: number; distance: number; target: XYZ }
export type Screen = { x: number; y: number }

export class Scene {
  private renderer = new T.WebGLRenderer({ antialias: true, alpha: true })
  private world = new T.Scene()
  private camera = new T.PerspectiveCamera(field, 1, 0.02, 400)
  private orbit: OrbitControls
  private object?: T.Points | T.Mesh
  private cloud?: RoomPoints
  private material?: T.ShaderMaterial
  private clip = new T.Plane(new T.Vector3(0, -1, 0), 1e6)
  private count = 0
  private readonly surfacePick: boolean
  private readonly lowest: number
  private openingTarget?: { point: XYZ; margin: number; radius: number }
  private opening = new T.Vector4(0, 0, 0, 0)
  private frame = 0
  private flight = 0
  private box: Box = [-1, 0, -1, 1, 2, 1]
  private outline: T.Vector3[] = []
  private azimuth = 30
  private angles?: { top: number; elevation: number }
  private untouched = true
  private picked: XYZ[] = []
  private measuring = false
  private down?: Screen
  private tint?: T.Mesh<T.BufferGeometry, T.ShaderMaterial>
  onMeasure: (points: XYZ[], missed: boolean) => void = () => {}
  onChoose: (point: XYZ | null, index: number | null) => void = () => {}
  onFrame: () => void = () => {}
  onLost: (lost: boolean) => void = () => {}

  constructor(
    private container: HTMLElement,
    options: { surfacePick?: boolean; lookUp?: boolean } = {},
  ) {
    this.surfacePick = !!options.surfacePick
    this.lowest = options.lookUp ? -89.9 : 0
    const canvas = this.renderer.domElement
    canvas.tabIndex = 0
    canvas.setAttribute('role', 'img')
    canvas.setAttribute('aria-label', 'The room in 3D. Arrow keys turn it, plus and minus zoom.')
    container.appendChild(canvas)
    this.renderer.outputColorSpace = T.SRGBColorSpace
    this.renderer.localClippingEnabled = true
    this.orbit = new OrbitControls(this.camera, canvas)
    this.orbit.enableDamping = !reduced.matches
    this.orbit.dampingFactor = 0.14
    this.orbit.zoomToCursor = true
    this.orbit.maxPolarAngle = Math.PI / 2 - this.lowest * radians
    reduced.addEventListener('change', () => {
      this.orbit.enableDamping = !reduced.matches
    })
    this.orbit.addEventListener('change', () => this.invalidate())
    this.orbit.addEventListener('start', () => {
      this.flight++
      this.untouched = false
    })
    this.world.add(new T.HemisphereLight(0xfff9df, 0x8b9eaa, 1.7))
    const sun = new T.DirectionalLight(0xfffaf1, 2)
    sun.position.set(3, 6, 4)
    this.world.add(sun)
    new ResizeObserver(() => this.size()).observe(container)
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      this.onLost(true)
    })
    canvas.addEventListener('webglcontextrestored', () => {
      this.onLost(false)
      this.invalidate()
    })
    canvas.addEventListener('pointerdown', (e) => {
      this.down = e.isPrimary ? { x: e.clientX, y: e.clientY } : undefined
    })
    canvas.addEventListener('pointerup', (e) => {
      if (this.down && Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) < 6) {
        if (this.measuring) this.pick(e)
        else if (e.button === 0) {
          const { point, index } = this.under(e)
          this.onChoose(point, index)
        }
      }
      this.down = undefined
    })
    canvas.addEventListener('keydown', (e) => {
      const step: Record<string, [number, number, number]> = {
        ArrowLeft: [-10, 0, 1],
        ArrowRight: [10, 0, 1],
        ArrowUp: [0, 8, 1],
        ArrowDown: [0, -8, 1],
        '+': [0, 0, 0.85],
        '=': [0, 0, 0.85],
        '-': [0, 0, 1.18],
      }
      const move = step[e.key]
      if (!move || e.metaKey || e.ctrlKey || e.altKey) return
      e.preventDefault()
      e.stopPropagation()
      const { azimuth, elevation, distance } = this.state
      this.move({
        azimuth: azimuth + move[0],
        elevation: elevation + move[1],
        distance: distance * move[2],
      })
    })
    this.size()
  }
  private size() {
    const w = this.container.clientWidth,
      h = this.container.clientHeight
    if (!w || !h) return
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
    this.renderer.setSize(w, h)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    if (this.untouched) this.place(this.framed(this.azimuth))
    this.invalidate()
  }
  invalidate() {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.orbit.update()
      if (this.material) {
        if (this.openingTarget) this.positionOpening(this.openingTarget)
        const pixels = this.renderer.domElement.height
        this.material.uniforms.scale.value = pixels / (2 * Math.tan((field / 2) * radians))
      }
      this.renderer.render(this.world, this.camera)
      this.onFrame()
    })
  }
  private drop() {
    if (!this.object) return
    this.object.removeFromParent()
    this.object.geometry.dispose()
    for (const m of [this.object.material].flat()) m.dispose()
    this.openingTarget = undefined
    this.opening.setScalar(0)
    this.object = undefined
    this.material = undefined
    this.cloud = undefined
  }
  points(cloud: RoomPoints, confidence?: Uint8Array) {
    this.drop()
    const g = new T.BufferGeometry()
    const tint = confidence ? new Uint8Array(cloud.colors.length) : cloud.colors
    if (confidence)
      for (let i = 0; i < confidence.length; i++) {
        const light = 0.28 + (0.72 * cloud.colors[3 * i + 1]) / 255
        for (let k = 0; k < 3; k++) tint[3 * i + k] = signal[confidence[i]][k] * light
      }
    g.setAttribute('position', new T.BufferAttribute(cloud.positions, 3))
    g.setAttribute('normal', new T.BufferAttribute(cloud.normals, 3, true))
    g.setAttribute('tint', new T.BufferAttribute(tint, 3, true))
    g.setAttribute('radius', new T.BufferAttribute(cloud.radii, 1))
    this.material = new T.ShaderMaterial({
      defines: this.surfacePick ? { POINT_WINDOW: 1 } : {},
      uniforms: { scale: { value: 1 }, cut: { value: this.clip.constant }, opening: { value: this.opening } },
      vertexShader,
      fragmentShader,
    })
    this.cloud = cloud
    this.count = cloud.radii.length
    this.object = new T.Points(g, this.material)
    this.object.frustumCulled = false
    this.world.add(this.object)
    this.invalidate()
  }
  mesh(model: Surface, wireframe: boolean) {
    this.drop()
    const g = new T.BufferGeometry()
    const p = new Float32Array(model.indices.length * 3),
      color = new Float32Array(p.length)
    for (let i = 0; i < model.indices.length; i++) {
      const j = 3 * model.indices[i]
      p.set(model.positions.subarray(j, j + 3), i * 3)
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
    this.object = new T.Mesh(g, m)
    this.world.add(this.object)
    this.invalidate()
  }
  highlight(corners: Float32Array | null) {
    this.tint?.removeFromParent()
    this.tint?.geometry.dispose()
    this.tint?.material.dispose()
    this.tint = undefined
    if (corners) {
      const g = new T.BufferGeometry()
      g.setAttribute('position', new T.BufferAttribute(corners, 3))
      const m = new T.ShaderMaterial({
        uniforms: { cut: { value: this.clip.constant } },
        vertexShader: liftedShader,
        fragmentShader: tintShader,
        transparent: true,
        depthWrite: false,
        side: T.DoubleSide,
      })
      this.tint = new T.Mesh(g, m)
      this.tint.frustumCulled = false
      this.world.add(this.tint)
    }
    this.invalidate()
  }
  show(count: number, cut: number) {
    this.clip.constant = Number.isFinite(cut) ? cut : 1e6
    if (this.tint) this.tint.material.uniforms.cut.value = this.clip.constant
    if (this.material) this.material.uniforms.cut.value = this.clip.constant
    if (this.object instanceof T.Points) {
      this.object.geometry.setDrawRange(0, count)
      this.count = count
    }
    this.invalidate()
  }
  reset() {
    this.drop()
    this.highlight(null)
    this.picked = []
    this.invalidate()
  }
  frameRoom(box: Box, azimuth: number, positions: Float32Array, angles?: { top: number; elevation: number }) {
    this.angles = angles
    this.box = box
    this.outline = this.sample(positions)
    this.azimuth = azimuth
    this.home(false)
  }
  home(animate = true, top = false) {
    this.untouched = !top
    this.fly(this.framed(top ? (this.angles?.top ?? 0) : this.azimuth, top ? 89.9 : this.slope()), animate)
  }
  private sample(positions: Float32Array) {
    const [x0, y0, z0, x1, y1, z1] = this.box
    const every = 3 * Math.max(1, Math.floor(positions.length / 3 / 6000))
    const inside: T.Vector3[] = []
    for (let i = 0; i < positions.length; i += every) {
      const [x, y, z] = [positions[i], positions[i + 1], positions[i + 2]]
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1) inside.push(new T.Vector3(x, y, z))
    }
    return inside
  }
  private slope() {
    return this.angles?.elevation ?? (this.camera.aspect < 0.8 ? 52 : 42)
  }
  private framed(azimuth: number, elevation = this.slope(), box = this.box, padding = 1.12): CameraState {
    const target = new T.Vector3((box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2)
    const back = this.toward(azimuth, elevation)
    const right = new T.Vector3(Math.cos(azimuth * radians), 0, -Math.sin(azimuth * radians))
    const up = back.clone().cross(right)
    const tall = Math.tan((field / 2) * radians) / padding,
      wide = tall * this.camera.aspect
    const edges = Array.from(
      { length: 8 },
      (_, i) => new T.Vector3(box[i & 1 ? 3 : 0], box[i & 2 ? 4 : 1], box[i & 4 ? 5 : 2]),
    )
    const corners = box === this.box && this.outline.length > 50 ? this.outline : edges
    let distance = 0.1
    for (let round = 0; round < 4; round++) {
      const seen = corners.map((c) => {
        const d = c.clone().sub(target)
        return { x: d.dot(right), y: d.dot(up), z: d.dot(back) }
      })
      distance = Math.max(0.1, ...seen.map((c) => c.z + Math.max(Math.abs(c.x) / wide, Math.abs(c.y) / tall)))
      const xs = seen.map((c) => c.x / (distance - c.z)),
        ys = seen.map((c) => c.y / (distance - c.z))
      target.addScaledVector(right, (distance * (Math.min(...xs) + Math.max(...xs))) / 2)
      target.addScaledVector(up, (distance * (Math.min(...ys) + Math.max(...ys))) / 2)
    }
    return { azimuth, elevation, distance, target: target.toArray() }
  }
  focus(points: XYZ[], from: XYZ | null, animate = true) {
    const centre = [0, 1, 2].map((k) => points.reduce((n, p) => n + p[k], 0) / points.length) as XYZ
    const azimuth = from ? Math.atan2(from[0] - centre[0], from[2] - centre[2]) / radians : this.state.azimuth
    const margin = Math.max(
      0.15,
      0.45 * Math.max(...points.map((p) => Math.hypot(...p.map((v, k) => v - centre[k])))),
    )
    const box: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (const p of points)
      for (let k = 0; k < 3; k++) {
        box[k] = Math.min(box[k], p[k] - margin)
        box[k + 3] = Math.max(box[k + 3], p[k] + margin)
      }
    this.untouched = false
    this.fly(this.framed(azimuth, 38, box, 1.9), animate)
  }
  private toward(azimuth: number, elevation: number) {
    const flat = Math.cos(elevation * radians)
    return new T.Vector3(
      flat * Math.sin(azimuth * radians),
      Math.sin(elevation * radians),
      flat * Math.cos(azimuth * radians),
    )
  }
  get state(): CameraState {
    const offset = this.camera.position.clone().sub(this.orbit.target)
    const distance = offset.length()
    return {
      azimuth: Math.atan2(offset.x, offset.z) / radians,
      elevation: Math.asin(Math.max(-1, Math.min(1, offset.y / Math.max(1e-9, distance)))) / radians,
      distance,
      target: this.orbit.target.toArray(),
    }
  }
  private place({ azimuth, elevation, distance, target }: CameraState) {
    const room = Math.hypot(this.box[3] - this.box[0], this.box[4] - this.box[1], this.box[5] - this.box[2])
    this.orbit.minDistance = 0.08
    this.orbit.maxDistance = Math.max(5, room * 6)
    const held = Math.min(this.orbit.maxDistance, Math.max(this.orbit.minDistance, distance))
    this.orbit.target.set(...target)
    this.camera.position
      .copy(this.orbit.target)
      .addScaledVector(this.toward(azimuth, Math.min(89.9, Math.max(this.lowest, elevation))), held)
    this.camera.far = held + room * 8
    this.camera.near = Math.max(0.01, held / 200)
    this.camera.updateProjectionMatrix()
    const damping = this.orbit.enableDamping
    this.orbit.enableDamping = false
    this.orbit.update()
    this.orbit.enableDamping = damping
    this.invalidate()
  }
  move(next: Partial<CameraState>) {
    this.flight++
    this.untouched = false
    this.place({ ...this.state, ...next })
  }
  private fly(to: CameraState, animate: boolean) {
    const flight = ++this.flight
    if (!animate || reduced.matches || document.hidden) {
      this.place(to)
      return
    }
    const from = this.state
    const turn = ((((to.azimuth - from.azimuth) % 360) + 540) % 360) - 180
    const began = performance.now()
    const step = (now: number) => {
      if (flight !== this.flight) return
      const t = Math.min(1, Math.max(0, (now - began) / 420))
      const e = t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2
      const mix = (a: number, b: number) => a + (b - a) * e
      this.place({
        azimuth: from.azimuth + turn * e,
        elevation: mix(from.elevation, to.elevation),
        distance: from.distance * (to.distance / from.distance) ** e,
        target: from.target.map((v, k) => mix(v, to.target[k])) as XYZ,
      })
      if (t < 1) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }
  hold() {
    const flight = this.flight
    return () => flight === this.flight
  }
  segment(a: XYZ, b: XYZ): [Screen, Screen] | null {
    const ends = [a, b].map((p) => new T.Vector3(...p).applyMatrix4(this.camera.matrixWorldInverse))
    const near = -this.camera.near * 1.01
    if (ends[0].z > near && ends[1].z > near) return null
    for (const [i, end] of ends.entries()) {
      if (end.z <= near) continue
      const other = ends[1 - i]
      end.lerp(other, (near - end.z) / (other.z - end.z))
    }
    const w = this.container.clientWidth,
      h = this.container.clientHeight
    const [first, second] = ends.map((end) => {
      const p = end.applyMatrix4(this.camera.projectionMatrix)
      return { x: ((p.x + 1) * w) / 2, y: ((1 - p.y) * h) / 2 }
    })
    return [first, second]
  }
  measure(active: boolean) {
    this.measuring = active
    this.picked = []
    this.container.classList.toggle('measure', active)
    this.invalidate()
  }
  mark(points: XYZ[]) {
    this.picked = points
    this.invalidate()
  }
  get measurement() {
    return this.picked
  }
  private under(e: PointerEvent) {
    const rect = this.container.getBoundingClientRect()
    const x = e.clientX - rect.left,
      y = e.clientY - rect.top
    if (!this.cloud) return { point: this.nearestFace(x, y, rect), index: null }
    const index = this.sampleAt(x, y)
    const p = this.cloud.positions
    const point: XYZ | null = index === null ? null : [p[3 * index], p[3 * index + 1], p[3 * index + 2]]
    return { point, index }
  }
  private pick(e: PointerEvent) {
    const { point: hit } = this.under(e)
    if (hit) this.picked = this.picked.length === 2 ? [hit] : [...this.picked, hit]
    this.onMeasure(this.picked, !hit)
    this.invalidate()
  }
  openAt(point: XYZ | null, margin: number, radius: number) {
    this.openingTarget = point ? { point, margin, radius } : undefined
    this.opening.setScalar(0)
    this.invalidate()
  }
  private positionOpening({ point, margin, radius: limit }: { point: XYZ; margin: number; radius: number }) {
    this.camera.updateMatrixWorld()
    const screen = this.segment(point, point)?.[0]
    const { clientWidth: w, clientHeight: h } = this.container
    if (!screen || screen.x < 0 || screen.y < 0 || screen.x >= w || screen.y >= h) {
      this.opening.setScalar(0)
      return
    }
    const { width, height } = this.renderer.domElement
    const depth = -new T.Vector3(...point).applyMatrix4(this.camera.matrixWorldInverse).z
    const radius = Math.min(limit, Math.min(w, h) * 0.17)
    this.opening.set(
      (screen.x / w) * width,
      (1 - screen.y / h) * height,
      (radius * height) / h,
      depth - margin,
    )
  }
  get openingRadius() {
    return this.opening.z
      ? (this.opening.z * this.container.clientHeight) / this.renderer.domElement.height
      : 0
  }
  private nearAt(x: number, y: number) {
    const cut = this.opening
    if (!cut.z) return 0
    const { width, height } = this.renderer.domElement
    const dx = (x * width) / this.container.clientWidth - cut.x
    const dy = (1 - y / this.container.clientHeight) * height - cut.y
    return dx * dx + dy * dy < cut.z * cut.z ? cut.w : 0
  }
  sampleAt(x: number, y: number): number | null {
    return this.surfaceAt(x, y, this.camera, this.nearAt(x, y))?.index ?? null
  }
  surfaceHit(screen: Screen, point: XYZ, uncut = false) {
    const { x, y } = screen
    const hit = this.surfaceAt(x, y, this.camera, uncut ? 0 : this.nearAt(x, y))
    if (!hit) return null
    const offset = new T.Vector3(...point).applyMatrix4(this.camera.matrixWorldInverse)
    return { index: hit.index, gap: -offset.z - hit.depth }
  }
  centreProbe(target: XYZ, range: number) {
    const probe = this.camera.clone()
    const { clientWidth: w, clientHeight: h } = this.container
    const longest = Math.min(range, this.orbit.maxDistance)
    const pixels = Math.max(1, Math.floor(h * this.renderer.getPixelRatio()))
    if (h) probe.aspect = w / h
    probe.far = Math.max(probe.far, longest + 1)
    const centre = new T.Vector3(...target)
    const columns = new Map<number, number[]>()
    return ({ azimuth, elevation, distance }: Omit<CameraState, 'target'>, margin?: number) => {
      if (!this.cloud || !w || !h) return null
      const held = Math.min(distance, longest)
      let column = columns.get(azimuth)
      if (!column) {
        const { positions, radii, bounds: b } = this.cloud
        const far = longest + Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2])
        const onePixel = (2 * Math.tan((field / 2) * radians)) / pixels
        const padding = minRadius * far * onePixel
        const x = Math.cos(azimuth * radians),
          z = -Math.sin(azimuth * radians)
        const offset = x * target[0] + z * target[2]
        column = []
        for (let i = 0; i < this.count; i++) {
          const side = x * positions[3 * i] + z * positions[3 * i + 2] - offset
          if (Math.abs(side) <= Math.max(padding, radii[i]) + 1e-6) column.push(i * 3)
        }
        columns.set(azimuth, column)
      }
      probe.near = Math.max(0.01, held / 200)
      probe.updateProjectionMatrix()
      probe.position.copy(centre).addScaledVector(this.toward(azimuth, elevation), held)
      probe.lookAt(centre)
      const minimum = margin === undefined ? 0 : held - margin
      const hit = this.surfaceAt(w / 2, h / 2, probe, minimum, column, pixels)
      return hit && { index: hit.index, gap: held - hit.depth }
    }
  }
  private surfaceAt(
    x: number,
    y: number,
    camera = this.camera,
    minimum = 0,
    column?: number[],
    pixels = this.renderer.domElement.height,
  ) {
    if (!this.cloud || !Number.isFinite(x) || !Number.isFinite(y)) return null
    const { positions: p, normals: n, radii } = this.cloud
    const exact = this.surfacePick
    camera.updateMatrixWorld()
    const turn = camera.matrixWorldInverse.elements
    const eye = camera.position
    const m = new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements
    const w = this.container.clientWidth,
      h = this.container.clientHeight
    const scale = h / (2 * Math.tan((field / 2) * radians))
    const smallest = (minRadius * h) / pixels
    let best = -1,
      nearest = Infinity
    const length = column?.length ?? this.count
    for (let j = 0; j < length; j++) {
      const i = column ? column[j] : 3 * j
      const a = p[i],
        b = p[i + 1],
        c = p[i + 2]
      if (b > this.clip.constant) continue
      const depth = m[3] * a + m[7] * b + m[11] * c + m[15]
      if (depth <= 0 || (!exact && depth > nearest)) continue
      const pixel = depth / scale
      const radius = Math.max(radii[i / 3], smallest * pixel)
      if (exact && (depth < camera.near || depth > camera.far || depth - radius > nearest)) continue
      const dx = (((m[0] * a + m[4] * b + m[8] * c + m[12]) / depth + 1) * w) / 2 - x,
        dy = ((1 - (m[1] * a + m[5] * b + m[9] * c + m[13]) / depth) * h) / 2 - y
      const off = dx * dx + dy * dy
      if (exact ? off * pixel * pixel > radius * radius : off > 64) continue
      const ex = eye.x - a,
        ey = eye.y - b,
        ez = eye.z - c
      if (
        n[i] * ex + n[i + 1] * ey + n[i + 2] * ez <
        hiddenFacing * 127 * Math.sqrt(ex * ex + ey * ey + ez * ez)
      )
        continue
      let score = depth * (1 + off / 6400)
      if (exact) {
        if (dx + x < 0 || dx + x > w || dy + y < 0 || dy + y > h) continue
        const nx = turn[0] * n[i] + turn[4] * n[i + 1] + turn[8] * n[i + 2]
        const ny = turn[1] * n[i] + turn[5] * n[i + 1] + turn[9] * n[i + 2]
        const nz = turn[2] * n[i] + turn[6] * n[i + 1] + turn[10] * n[i + 2]
        const rise = ((nx * dx - ny * dy) * pixel) / Math.max(nz, minNormal * Math.hypot(nx, ny, nz))
        const spread = off * pixel * pixel + rise * rise
        if (spread > radius * radius) continue
        score = depth - rise + (depthBias * spread) / radius
      }
      if (score >= nearest || (minimum > 0 && score < minimum)) continue
      nearest = score
      best = i
    }
    return best < 0 ? null : { index: best / 3, depth: nearest }
  }
  private nearestFace(x: number, y: number, rect: DOMRect): XYZ | null {
    if (!this.object) return null
    const ray = new T.Raycaster()
    ray.setFromCamera(new T.Vector2((2 * x) / rect.width - 1, 1 - (2 * y) / rect.height), this.camera)
    const hit = ray.intersectObject(this.object, false).find((h) => h.point.y <= this.clip.constant)
    return hit ? hit.point.toArray() : null
  }
}
