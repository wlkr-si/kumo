import room from './room.json'

type Three = [number, number, number]

const query = (text: string) => matchMedia(text)
const calm = query('(prefers-reduced-motion: reduce)')
const night = query('(prefers-color-scheme: dark)')
const phone = query('(max-width: 759px)')

const clamp = (v: number, low = 0, high = 1) => Math.min(high, Math.max(low, v))
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a))
  return t * t * (3 - 2 * t)
}
const dot = (a: Three, b: Three) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: Three): Three => {
  const length = Math.hypot(...a)
  return [a[0] / length, a[1] / length, a[2] / length]
}
const cross = (a: Three, b: Three): Three => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

const DESK: [Three, Three] = [
  [-1.556, 0.778, -0.754],
  [0.405, 0.765, -0.7715],
]
const PUFFS = [
  [-1.55, 0.62, 0.05, 0.55],
  [-0.95, 0.86, -0.1, 0.74],
  [-0.2, 1.12, 0, 0.92],
  [0.62, 0.98, 0.1, 0.8],
  [1.25, 0.7, -0.05, 0.62],
  [1.78, 0.52, 0.1, 0.4],
  [-2.02, 0.48, 0, 0.36],
  [-0.55, 0.62, 0.42, 0.62],
  [0.4, 0.6, 0.46, 0.64],
  [0.1, 1.62, -0.12, 0.52],
  [-0.72, 1.34, 0.1, 0.44],
  [0.98, 1.36, 0, 0.4],
]

const sunAt = (t: number): Three => {
  const a = [1.55, -0.3, -2.05]
  const b = [2.35, -0.86, -1.62]
  const c = [2.45, -1.75, -0.55]
  const at = (i: number) => a[i] * (1 - t) ** 2 + (b[i] * 2 - (a[i] + c[i]) * 0.5) * 2 * t * (1 - t) + c[i] * t * t
  return unit([at(0), at(1), at(2)])
}

const VERTEX = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec3 spot;
layout(location = 1) in float side;
layout(location = 2) in float sky;
layout(location = 3) in vec4 suns;
layout(location = 4) in vec4 fog;
layout(location = 5) in vec2 dice;
uniform vec3 lo[${room.length}], hi[${room.length}];
uniform mat4 view;
uniform vec3 sun;
uniform float form, hour, night, size;
out vec4 ink;

bool open(vec3 p, vec3 d) {
  vec3 k = 1. / d;
  for (int i = 0; i < ${room.length}; i++) {
    vec3 a = (lo[i] - p) * k, b = (hi[i] - p) * k, n = min(a, b), f = max(a, b);
    float near = max(max(n.x, n.y), n.z);
    if (near < min(min(f.x, f.y), f.z) && near > 1e-4) return false;
  }
  return true;
}
bool window(vec3 p, vec3 d) {
  if (d.x >= 0. || p.x < -2.34) return false;
  vec2 q = p.yz + d.yz * ((-2.375 - p.x) / d.x);
  return q.x > .78 && q.x < 2.17 && q.y > -.58 && q.y < 1.14;
}
vec3 hue(float w) {
  float h = w * 5.;
  return clamp(vec3(abs(h - 3.) - 1., 2. - abs(h - 2.), 2. - abs(h - 4.)), 0., 1.) * vec3(2.5, 1.6667, 2.);
}
vec3 bend(vec3 l, float w) {
  vec3 s = normalize(cross(l, vec3(0, 1, 0))), u = cross(s, l);
  return normalize(l + s * (w - .5) * .078 + u * (w - .5) * .030);
}

void main() {
  vec3 home = spot / 8000.;
  float k = clamp(form * 1.7 - (home.y * .16 + dice.x * .42), 0., 1.);
  k = k * k * k * (k * (k * 6. - 15.) + 10.);
  vec3 p = mix(fog.xyz, home, k);
  p += sin(3.14159 * k) * .24 * vec3(sin(dice.x * 41. + p.y * 3.), .5 * sin(dice.x * 23. + p.x * 2.), cos(dice.x * 57. + p.x * 3.));

  int f = int(side + .5);
  vec3 n = f == 0 ? vec3(1, 0, 0) : f == 1 ? vec3(-1, 0, 0) : f == 2 ? vec3(0, 1, 0) : f == 3 ? vec3(0, -1, 0) : f == 4 ? vec3(0, 0, 1) : vec3(0, 0, -1);
  bool shell = home.z < -1.735 || home.x < -2.33 || home.y < .022;
  bool pane = home.x < -2.30 && home.y > .80 && home.z > -.60 && home.z < 1.16;
  float soft = sky * sky / .55;
  float s[4] = float[4](suns.x, suns.y, suns.z, suns.w);
  float at = clamp(hour, 0., .4285) * 7.;
  int i = min(int(at), 2);
  float bounce = mix(s[i] * s[i], s[i + 1] * s[i + 1], at - float(i)) / 2.2;
  vec3 direct = vec3(0);
  if (k > .5 && !pane) {
    vec3 o = home + n * .006;
    for (int j = 0; j < 6; j++) {
      float w = (float(j) + fract(dice.x * 7.)) / 6.;
      vec3 d = bend(-sun, w);
      float facing = dot(n, d);
      if (facing > 0. && window(o, d) && open(o, d)) direct += hue(w) * facing / 6.;
    }
    direct *= smoothstep(.72, 1., k);
  }
  if (pane) {
    soft = night > .5 ? .35 : .62;
    bounce = 0.;
  }

  float wisp = dice.y, lit = fog.w;
  vec3 iris = hue(fract(fog.x * .42 + fog.y * .75 + .1)) / 2.2;
  float gleam = smoothstep(.62, .98, lit) * (1. - k);
  vec3 color;
  if (night > .5) {
    vec3 inside = vec3(.72, .84, 1.) * (soft * .045 + bounce * .9) + direct * vec3(.85, .93, 1.05) * 1.5;
    vec3 mist = vec3(.62, .76, 1.) * (.015 + lit * lit * .6) + iris * gleam * .35;
    color = pow(1. - exp(-mix(mist, inside, k) * 1.5), vec3(1. / 2.2));
  } else {
    vec3 sunny = clamp(direct * 1.05, 0., 1.);
    float most = max(max(sunny.r, sunny.g), sunny.b);
    float shade = pow(1. - exp(-(soft * 1.05 + bounce * .9)), 1. / 2.2);
    shade = shell ? mix(shade, 1., .22) : shade * shade * .94;
    vec3 inside = mix(shade * vec3(.965, .982, 1.), vec3(1), sunny) - (vec3(most) - sunny) * .42;
    vec3 mist = mix(vec3(.60, .655, .72), vec3(.965, .98, 1.), smoothstep(.12, .95, lit)) - (vec3(1) - iris) * gleam * .20;
    color = mix(mist, inside, k);
  }

  gl_Position = view * vec4(p, 1);
  gl_PointSize = clamp(size * mix(mix(.92, .62, wisp), 1., k) / gl_Position.w, 1., 9.);
  vec2 off = (home.xz - vec2(-.25, -.9)) * vec2(.36, .52);
  float close = shell ? exp(-pow(dot(off, off) + pow(max(home.y - 1.3, 0.) * .95, 2.), 1.4) * 1.9) : 1.;
  float alpha = (night > .5 ? clamp(dot(color, vec3(.4)) * 1.3, .05, .95) : .9) * mix(mix(1., .6, wisp), close, k);
  if (alpha < .02) gl_PointSize = 0.;
  ink = vec4(color * alpha, alpha);
}`

const FRAGMENT = `#version 300 es
precision highp float;
in vec4 ink;
out vec4 color;
void main() {
  vec2 d = gl_PointCoord - .5;
  float r = dot(d, d);
  if (r > .25) discard;
  color = ink * smoothstep(.25, .16, r);
}`

const order = (keys: Float32Array) => {
  const n = keys.length
  const packed = new Float64Array(n)
  for (let i = 0; i < n; i++) packed[i] = Math.round((keys[i] + 8) * 1e5) * 1048576 + i
  packed.sort()
  const ids = new Uint32Array(n)
  for (let i = 0; i < n; i++) ids[i] = packed[i] % 1048576
  return ids
}

const billow = (n: number) => {
  let seed = 7
  const random = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const fog = new Float32Array(n * 4)
  const wisp = new Uint8Array(n)
  let count = 0
  while (count < n) {
    const [px, py, pz, pr] = PUFFS[Math.floor(random() * PUFFS.length)]
    const a = random() * 6.2832
    const z = random() * 2 - 1
    const q = Math.sqrt(1 - z * z)
    const out = random() < 0.16 ? 1 + random() * random() * 0.55 : 1 - random() * random() * 0.5
    const r = pr * out * (1 + 0.1 * Math.sin(a * 5 + z * 7) + 0.06 * Math.sin(a * 11 - z * 13))
    const x = px + q * Math.cos(a) * r
    const d = pz + q * Math.sin(a) * r * 0.8
    let y = py + z * r
    if (y < 0.3) y = 0.3 - (0.3 - y) * 0.18 + random() * 0.05
    let deep = 0
    for (const [ox, oy, oz, or] of PUFFS) if ((x - ox) ** 2 + (y - oy) ** 2 + (d - oz) ** 2 < (or * 0.9) ** 2) deep++
    if (deep > 1 && random() < 0.8) continue
    const lit = clamp(0.5 + 0.5 * (z * 0.75 - q * Math.cos(a) * 0.45 + q * Math.sin(a) * 0.25)) * 0.62 + clamp((y - 0.25) / 1.7) * 0.5
    fog.set([x * 0.98, y * 0.94 + 0.1, d - 0.2, lit], count * 4)
    wisp[count++] = out > 1.02 ? 1 : 0
  }
  return { fog, wisp }
}

const compile = (gl: WebGL2RenderingContext) => {
  const program = gl.createProgram()
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(type)
    if (!shader) throw new Error('No shader')
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'No program')
  return program
}

const story = document.querySelector<HTMLElement>('.story')
const stage = document.querySelector<HTMLElement>('.stage')
const canvas = document.querySelector('canvas')
const captions = [...document.querySelectorAll('.cap')]
const line = document.querySelector('.mark path')
const label = document.querySelector('.mark text')

if (story && stage && canvas && line && label) {
  const progress = () => clamp(-story.getBoundingClientRect().top / (story.offsetHeight - innerHeight))
  const caption = (p: number) => {
    const now = p < (calm.matches ? 0.42 : 0.13) ? 0 : p > 0.7 ? 2 : p > 0.42 ? 1 : -1
    captions.forEach((item, i) => {
      item.classList.toggle('on', i === now)
    })
    stage.classList.toggle('settled', p > 0.42)
  }
  captions[0].addEventListener('focusin', () => {
    if (progress() > 0.13) scrollTo({ top: 0 })
  })

  let draw: ((p: number, yaw: number) => void) | undefined
  let at = progress()
  let yaw = 0
  let look = 0
  let frame = 0
  const tick = () => {
    frame = 0
    const goal = progress()
    at = calm.matches || Math.abs(goal - at) < 0.0004 ? goal : at + (goal - at) * 0.12
    yaw = Math.abs(look - yaw) < 0.0004 ? look : yaw + (look - yaw) * 0.08
    caption(at)
    draw?.(at, yaw)
    if (at !== goal || yaw !== look) go()
  }
  const go = () => {
    if (!frame) frame = requestAnimationFrame(tick)
  }
  addEventListener('scroll', go, { passive: true })
  addEventListener('resize', go)
  night.addEventListener('change', go)
  calm.addEventListener('change', go)
  addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || calm.matches || at >= 1) return
    look = (event.clientX / innerWidth - 0.5) * 0.34
    go()
  })
  go()

  const start = async () => {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: true })
    if (!gl) return
    const reply = await fetch(phone.matches ? '/points-small.bin' : '/points.bin')
    if (!reply.ok) return
    const data = await reply.arrayBuffer()
    const n = data.byteLength / 12
    const place = new Int16Array(data, 0, n * 3)
    const shade = new Uint8Array(data, n * 6, n * 6)
    const { fog, wisp } = billow(n)
    const across = (list: ArrayLike<number>, step: number) => {
      const keys = new Float32Array(n)
      for (let i = 0; i < n; i++) keys[i] = list[i * step]
      return keys
    }
    const homes = across(place, 3)
    for (let i = 0; i < n; i++) homes[i] /= 8000
    const homeOrder = order(homes)
    const fogOrder = order(across(fog, 4))
    const position = new Int16Array(n * 4)
    const light = new Uint8Array(n * 8)
    const mist = new Float32Array(n * 4)
    let seed = 7
    for (let i = 0; i < n; i++) {
      const h = homeOrder[i]
      const f = fogOrder[i]
      seed = (seed * 16807) % 2147483647
      position.set(place.subarray(h * 3, h * 3 + 3), i * 4)
      light.set(shade.subarray(h * 6, h * 6 + 6), i * 8)
      light[i * 8 + 6] = seed % 256
      light[i * 8 + 7] = wisp[f] * 255
      mist.set(fog.subarray(f * 4, f * 4 + 4), i * 4)
    }

    const program = compile(gl)
    const at3 = (name: string) => gl.getUniformLocation(program, name)
    const attribute = (list: BufferSource, slots: [number, number, number, boolean, number, number][]) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
      gl.bufferData(gl.ARRAY_BUFFER, list, gl.STATIC_DRAW)
      for (const [slot, parts, type, normal, stride, offset] of slots) {
        gl.enableVertexAttribArray(slot)
        gl.vertexAttribPointer(slot, parts, type, normal, stride, offset)
      }
    }
    const prepare = () => {
      gl.useProgram(program)
      attribute(position, [[0, 3, gl.SHORT, false, 8, 0]])
      attribute(light, [
        [1, 1, gl.UNSIGNED_BYTE, false, 8, 0],
        [2, 1, gl.UNSIGNED_BYTE, true, 8, 1],
        [3, 4, gl.UNSIGNED_BYTE, true, 8, 2],
        [5, 2, gl.UNSIGNED_BYTE, true, 8, 6],
      ])
      attribute(mist, [[4, 4, gl.FLOAT, false, 0, 0]])
      gl.uniform3fv(at3('lo'), new Float32Array(room.flatMap((box) => box.slice(0, 3))))
      gl.uniform3fv(at3('hi'), new Float32Array(room.flatMap((box) => box.slice(3))))
      gl.enable(gl.DEPTH_TEST)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    }
    prepare()
    const uniform = { view: at3('view'), sun: at3('sun'), form: at3('form'), hour: at3('hour'), night: at3('night'), size: at3('size') }

    draw = (scroll, turn) => {
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      const small = width < 760
      const p = !calm.matches ? scroll : scroll > 0.7 ? 1 : scroll > 0.42 ? 0.7 : 0
      const settle = smooth(0.1, 0.6, p)
      const end = smooth(0.5, 1, p)
      const azimuth = mix(0.02, 0.42, end) + turn
      const rise = mix(0.05, 0.3, smooth(0.1, 0.7, p))
      const distance = (small ? mix(18.5, 13.4, settle) : 10.2) * mix(1, 0.95, end)
      const aim: Three = [mix(0, -0.3, settle), mix(small ? 0.55 : 0.62, small ? 0.45 : 0.72, settle), -0.5]
      const eye: Three = [aim[0] + Math.sin(azimuth) * Math.cos(rise) * distance, aim[1] + Math.sin(rise) * distance, aim[2] + Math.cos(azimuth) * Math.cos(rise) * distance]
      const back = unit([eye[0] - aim[0], eye[1] - aim[1], eye[2] - aim[2]])
      const right = unit(cross([0, 1, 0], back))
      const up = cross(back, right)
      const lens = 1 / Math.tan(0.29)
      const wide = (lens * height) / width
      const lift = small ? 0.2 : mix(0.16, 0.27, settle)
      const rows: [Three, number][] = [
        [right, -dot(right, eye)],
        [up, -dot(up, eye)],
        [back, -dot(back, eye)],
      ]
      const view = new Float32Array(16)
      for (let i = 0; i < 4; i++) {
        const [x, y, z] = rows.map(([axis, shift]) => (i < 3 ? axis[i] : shift))
        view.set([wide * x, lens * y - lift * z, -1.0033 * z - (i === 3 ? 0.2003 : 0), -z], i * 4)
      }

      const scale = Math.min(devicePixelRatio || 1, 2)
      const w = Math.round(width * scale)
      const h = Math.round(height * scale)
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      const hour = mix(0.05, 0.42, smooth(0.45, 1, p))
      const page = night.matches ? 1 / 255 : 1
      gl.viewport(0, 0, w, h)
      gl.clearColor(page, page, page, 1)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.uniformMatrix4fv(uniform.view, false, view)
      gl.uniform3fv(uniform.sun, sunAt(hour))
      gl.uniform1f(uniform.form, clamp((p - 0.1) / 0.42))
      gl.uniform1f(uniform.hour, hour)
      gl.uniform1f(uniform.night, night.matches ? 1 : 0)
      gl.uniform1f(uniform.size, h * (small ? 0.03 : 0.0265))
      gl.drawArrays(gl.POINTS, 0, n)

      const measured = p > 0.72
      stage.classList.toggle('measured', measured)
      if (measured) {
        const [a, b] = DESK.map((point) => {
          const [x, y, , q] = [0, 1, 2, 3].map((i) => view[i] * point[0] + view[4 + i] * point[1] + view[8 + i] * point[2] + view[12 + i])
          return [((x / q + 1) / 2) * width, ((1 - y / q) / 2) * height]
        })
        const length = Math.hypot(b[0] - a[0], b[1] - a[1])
        const nx = (-(b[1] - a[1]) / length) * 7
        const ny = ((b[0] - a[0]) / length) * 7
        const cap = ([x, y]: number[]) => `M${x - nx} ${y - ny}L${x + nx} ${y + ny}`
        line.setAttribute('d', `M${a}L${b}${cap(a)}${cap(b)}`)
        label.setAttribute('x', String(mix(a[0], b[0], 0.66)))
        label.setAttribute('y', String(mix(a[1], b[1], 0.66) + 26))
      }
      stage.classList.add('drawn')
    }
    canvas.addEventListener('webglcontextlost', () => {
      draw = undefined
      stage.classList.remove('drawn', 'measured')
    })
    go()
  }
  start().catch((error) => {
    console.error(error)
    draw = undefined
    stage.classList.remove('drawn', 'measured')
  })
}
