import { linkedViewpoints, openModelLink } from '../core/modellink.ts'
import {
  fromFrame,
  type ModelCamera,
  type ModelFrame,
  type ModelSelection,
  type ModelView,
  modelView,
  sceneSummary,
  selectModel,
} from '../core/modelview.ts'
import { readModel } from '../core/readmodel.ts'
import { Refusal } from '../core/select.ts'
import { el, panel, pressed, text } from './modelpanel.ts'
import { sceneFor } from './modelscene.ts'
import { unzipped } from './page.ts'

const canvas = el<HTMLCanvasElement>('model')
const floor = el<HTMLSelectElement>('floor')
const loading = el('loading')
const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-look]'))

async function start() {
  const { view: initial, previews } = JSON.parse(el('initial').textContent ?? '') as {
    view: ModelView
    previews: boolean
  }
  const file = await unzipped('model-data')
  el('model-data').remove()
  const model = readModel(new Uint8Array(await file.arrayBuffer()))
  const { info } = model
  const stops = linkedViewpoints(model)
  const views = info.sources.length
  const levels = info.floors.length
  text('place', `${levels} floor${levels === 1 ? '' : 's'} · ${views} recording${views === 1 ? '' : 's'}`)
  el('source').hidden = !info.sources[0].synthetic
  text('count', info.cameras.length.toLocaleString())
  text('photos', String(info.surface.photos))
  text('spacing', `${(info.surface.cellMetres * 100).toFixed(1)} cm`)
  text(
    'correction',
    info.refinement.applied
      ? 'Camera positions were adjusted using overlapping views.'
      : 'This model uses the recorded camera paths.',
  )
  for (const f of info.floors) floor.add(new Option(`Floor ${f.floor}`, String(f.floor)))
  if (levels > 1) floor.add(new Option('All floors', 'all'))
  floor.hidden = levels === 1
  const scene = await sceneFor(model, canvas, el('pin'), (n) => {
    if (n % 10 === 0 || n === info.surface.photos)
      loading.textContent = `Loading photos · ${n} / ${info.surface.photos}`
  })
  let choice = selectModel(info, initial)
  let active: ModelFrame | undefined
  let top = false
  let linkError: Refusal['issue'] | undefined
  const evidence = panel(info, previews, stops, visit)
  function snapshot() {
    return structuredClone({
      id: info.id,
      ...choice,
      top,
      at: active,
      camera: scene.snapshot(),
      point: evidence.current(),
      evidence: evidence.kind(),
      linkError,
      previews,
    })
  }
  function controls() {
    for (const b of buttons) pressed(b, b.dataset.look === choice.look)
    floor.value = choice.floor === null ? 'all' : String(choice.floor)
    el('support').hidden = choice.look !== 'support'
    pressed(el('cutaway'), choice.cut)
    pressed(el('plan'), top)
    evidence.list(choice.floor, active)
    scene.select(choice)
  }
  function clear() {
    linkError = undefined
    el('link-error').hidden = true
    scene.clear()
    evidence.clear()
    return snapshot()
  }
  function fit(plan = false, next = choice) {
    if (typeof plan !== 'boolean')
      throw new Refusal('invalid_view', 'Use true for a top view or false for an angled view.', 'request')
    const aspect = scene.aspect()
    const orientation = aspect < 0.91 ? (plan ? 'tallPlan' : 'tall') : plan ? 'plan' : undefined
    const view = modelView(model, next, orientation, aspect)
    clear()
    scene.setCamera(view)
    active = undefined
    top = plan
    choice = next
    controls()
    return snapshot()
  }
  function present(view: ModelView, point?: ReturnType<typeof openModelLink>['point']) {
    clear()
    choice = selectModel(info, view)
    top = false
    scene.setCamera(view, point)
    active = view.at
    controls()
  }
  function visit(at: ModelFrame | string) {
    present(fromFrame(info, at, choice.look))
    return snapshot()
  }
  async function open(fragment: string) {
    if (fragment === '') return reset()
    try {
      const { view, point } = openModelLink(model, fragment)
      present(view, point)
      if (point) await evidence.select(point)
      el('inside').parentElement?.scrollTo(0, 0)
      return snapshot()
    } catch (error) {
      clear()
      if (!(error instanceof Refusal)) throw error
      linkError = error.issue
      text('link-error', error.message)
      el('link-error').hidden = false
      el('inside').parentElement?.scrollTo(0, 0)
      throw error
    }
  }
  function select(changes: Partial<ModelSelection>) {
    if (!changes || Object.keys(changes).some((k) => !['floor', 'cut', 'look'].includes(k)))
      throw new Refusal('invalid_view', 'Choose floor, cut or look.', 'request')
    const next = selectModel(info, { ...choice, ...changes })
    if (next.floor !== choice.floor) return fit(top, next)
    if (choice.cut !== next.cut) {
      if (
        !model.patches.some((p) =>
          p.sections.some(
            (s) => (next.floor === null || next.floor === s.floor) && (!next.cut || !s.overhead),
          ),
        )
      )
        throw new Refusal('empty_view', 'There are no surfaces at this height.', 'unavailable')
      clear()
    }
    choice = next
    controls()
    return snapshot()
  }
  function setCamera(view: ModelCamera) {
    scene.setCamera(view)
    top = false
    active = undefined
    clear()
    controls()
    return snapshot()
  }
  scene.onCameraChange(() => {
    if (!active && !top) return
    active = undefined
    top = false
    pressed(el('plan'), false)
    evidence.list(choice.floor)
  })
  const defaultView = modelView(model, choice)
  function reset() {
    choice = selectModel(info, initial)
    const changed =
      initial.eye.some((x, i) => Math.abs(x - defaultView.eye[i]) > 0.00001) ||
      initial.target.some((x, i) => Math.abs(x - defaultView.target[i]) > 0.00001)
    if (!changed && initial.fov === defaultView.fov && !initial.at) return fit()
    clear()
    scene.setCamera(initial)
    top = false
    active = initial.at
    controls()
    return snapshot()
  }
  async function pick(x: number, y: number) {
    const p = scene.pick(x, y)
    if (p) {
      linkError = undefined
      el('link-error').hidden = true
      await evidence.select(p)
      el('probe').parentElement?.scrollTo(0, 0)
    } else clear()
    return { point: structuredClone(p) }
  }
  async function show(kind: Parameters<typeof evidence.show>[0]) {
    await evidence.show(kind)
    return snapshot()
  }
  function save() {
    const link = document.createElement('a')
    link.download = `${info.id}.glb`
    link.href = URL.createObjectURL(file)
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    return { id: info.id, name: link.download, bytes: file.size }
  }
  const safely =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    async (...args: A) => {
      try {
        const value = await fn(...args)
        scene.flush()
        return value
      } catch (e) {
        return {
          error:
            e instanceof Refusal
              ? e.issue
              : { code: 'invalid_argument', message: 'Choose a view, camera or point from kumo.list().' },
        }
      }
    }
  for (const b of buttons) b.onclick = () => select({ look: b.dataset.look as ModelSelection['look'] })
  floor.onchange = () => select({ floor: floor.value === 'all' ? null : Number(floor.value), cut: true })
  el('cutaway').onclick = () => select({ cut: !choice.cut })
  el('fit').onclick = () => fit()
  el('plan').onclick = () => fit(!top, { ...choice, cut: true })
  el('clear').onclick = clear
  const download = el<HTMLButtonElement>('download')
  download.disabled = false
  download.onclick = save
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
  canvas.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void pick(canvas.clientWidth / 2, canvas.clientHeight / 2)
    else if (e.key === 'Escape') clear()
    else if (!scene.keyboard(e.key)) return
    e.preventDefault()
  })
  const follow = safely(open)
  reset()
  window.addEventListener('hashchange', () => void follow(location.hash))
  if (location.hash) await follow(location.hash)
  scene.flush()
  el('stage').setAttribute('aria-busy', 'false')
  loading.hidden = true
  Object.assign(window, {
    kumo: {
      list: () => structuredClone({ ...sceneSummary(info), viewpoints: stops, previews }),
      snapshot,
      open: follow,
      select: safely(select),
      pick: safely(pick),
      setCamera: safely(setCamera),
      visit: safely(visit),
      evidence: safely(show),
      clear: safely(clear),
      reset: safely(reset),
      fit: safely((plan: boolean = false) => fit(plan)),
      save,
    },
  })
}

start().catch((e) => {
  const message = e instanceof Error ? e.message : 'The home model could not be opened.'
  loading.textContent = message
  Object.assign(window, { kumo: { error: { code: 'model_load', message } } })
})
