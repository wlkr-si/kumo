import { unpackHomeSamples } from '../core/homepoints.ts'
import {
  cutMargin,
  homeAngles,
  homeFrame,
  markerState,
  obstruction,
  peekRequest,
  roomAtPoint,
  roomCamera,
  roomDistance,
  sameHomeView,
} from '../core/homeframe.ts'
import {
  cameraChange,
  type CloseUp,
  type HomePage,
  type HomePoint,
  type HomeSelection,
  selectHome,
  startHome,
} from '../core/homeview.ts'
import { pointPanel } from './homephoto.ts'
import { unzipped } from './page.ts'
import { type CameraState, Scene } from './scene.ts'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const say = (id: string, text: string) => {
  const el = get(id)
  el.textContent = text
  el.hidden = !text
}
const press = (el: HTMLElement, on: boolean) => el.setAttribute('aria-pressed', String(on))
const cm = (m: number) => `${(m * 100).toFixed(1)} cm`
const status = (message: string) => say('message', message)
const fail = (code: string, message: string) => ({ ok: false as const, code, message })
const answer = <T extends { ok: true }>(value: T | ReturnType<typeof fail>) =>
  value.ok
    ? value
    : {
        error: {
          kind: ['no_samples', 'no_sample', 'missing_preview', 'loading_preview', 'no_obstruction'].includes(
            value.code,
          )
            ? 'unavailable'
            : 'request',
          code: value.code,
          message: value.message,
        },
      }
const offline = (error: unknown) => {
  const problem = fail(
    'unavailable',
    error instanceof Error ? error.message : 'Export a new home page and try again.',
  )
  status(problem.message)
  Object.assign(window, {
    kumo: {
      kind: 'home',
      ready: false,
      error: { kind: 'unavailable', code: problem.code, message: problem.message },
    },
  })
}
const makeButton = (text: string, click: () => void) => {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = text
  button.onclick = click
  return button
}

async function open() {
  const page = JSON.parse(get('home-data').textContent || 'null') as HomePage
  if (page?.kind !== 'kumo-home' || page.version !== 1)
    throw new Error('Create a home page with ./kumo home and --page.')
  const data = new Map<string, Uint8Array>()
  for (const [n, s] of page.sources.entries()) {
    const el = `points-${n}`
    const packed = await unzipped(el).catch(() => {
      throw new Error('These points could not be read. Export the home page again.')
    })
    data.set(s.recordingId, unpackHomeSamples(new Uint8Array(await packed.arrayBuffer()), s.count))
    get(el).remove()
  }
  let scene: Scene
  try {
    scene = new Scene(get('canvas'), { surfacePick: true, lookUp: true })
  } catch {
    throw new Error('This 3D view needs WebGL 2. Open the file in a browser with hardware graphics enabled.')
  }
  scene.onLost = (lost) => status(lost ? 'Graphics paused. Waiting for the browser to restore the view.' : '')
  const canvas = get('canvas').querySelector('canvas') as HTMLCanvasElement
  canvas.setAttribute(
    'aria-label',
    '3D home. Arrow keys rotate, plus and minus zoom. Click or press Enter to inspect a depth sample.',
  )
  const { groups, views, sources } = page
  const source = (id: string) => sources.find((s) => s.recordingId === id) as HomePage['sources'][number]
  const groupSelect = get<HTMLSelectElement>('groups')
  const floors = get('floors')
  const areas = get('areas')
  const recordings = get('recordings')
  const first = startHome(page)
  let state = first
  let frame: Extract<ReturnType<typeof homeFrame>, { ok: true }>
  let point: HomePoint | null = null
  let rendered = false
  const panel = pointPanel(page, () => showSample(null))
  const pin = get('pin')
  let pending = 0
  let front: ReturnType<typeof obstruction> = null
  let surfaceId: string | null = null
  let through = false
  let requested = false
  const peekButton = get<HTMLButtonElement>('peek')
  const nearer = get<HTMLButtonElement>('nearer')
  function setOpening(on: boolean) {
    through = on
    rendered = false
    scene.openAt(on && point ? point.position : null, cutMargin, front?.kind === 'overlap' ? 42 : 110)
  }
  function peek(on: boolean) {
    const request = peekRequest(on, !!point, !!front || through)
    if (!request.ok) return request
    requested = false
    if (through !== request.active) {
      surfaceId = null
      setOpening(request.active)
      marker('moving')
    }
    return snapshot()
  }
  function marker(kind: 'none' | 'outside' | 'moving' | 'covered' | 'gap' | 'visible', message = '') {
    pin.dataset.state = kind
    pin.hidden = kind === 'none' || kind === 'outside'
    const radius = through ? scene.openingRadius : 0
    pin.toggleAttribute('data-open', radius > 0)
    pin.style.setProperty('--opening', `${radius * 2}px`)
    get('foreground').hidden = !front && !through
    press(peekButton, through)
    peekButton.textContent = through ? 'Close cut' : 'Look through'
    nearer.hidden = !front
    say('visibility', message)
  }
  function mark() {
    if (!point && pin.dataset.state === 'none') return
    clearTimeout(pending)
    front = null
    surfaceId = null
    if (!point) return marker('none')
    const selected = point
    const { position } = selected
    const screen = scene.segment(position, position)?.[0]
    if (
      !screen ||
      screen.x < 0 ||
      screen.y < 0 ||
      screen.x >= canvas.clientWidth ||
      screen.y >= canvas.clientHeight
    )
      return marker('outside', 'Outside this view')
    pin.style.left = `${screen.x}px`
    pin.style.top = `${screen.y}px`
    marker('moving')
    pending = window.setTimeout(() => {
      const original = scene.surfaceHit(screen, position, true)
      front = obstruction(original, selected, frame.observation)
      if (requested) {
        requested = false
        if (!!front !== through) {
          setOpening(!!front)
          return
        }
      }
      const hit = through ? scene.surfaceHit(screen, position) : original
      const shown = markerState(hit)
      surfaceId = hit ? (frame.observation(hit.index)?.id ?? null) : null
      const notes: string[] = []
      if (through) notes.push('The circle hides nearer surfaces.')
      if (front) {
        const other = front.point
        const name = other.recordingId === point?.recordingId ? '' : ` in ${source(other.recordingId).name}`
        const where = `Frame ${other.frame}${name}`
        notes.push(
          front.kind === 'overlap'
            ? `${where} overlaps this point within 6 cm.`
            : `${where} appears ${cm(front.alongViewMetres)} nearer in this view.`,
        )
      }
      if (shown === 'gap') notes.push('No visible surface at this point.')
      marker(shown, notes.join(' '))
    }, 90)
  }
  scene.onFrame = () => {
    rendered = true
    mark()
  }

  document.title = `${page.title} · kumo`
  say('name', page.title)
  for (const { group } of groups) groupSelect.add(new Option(`Group ${group}`, String(group)))
  groupSelect.hidden = groups.length < 2
  const floorButtons = Array.from({ length: Math.max(...groups.map((g) => g.floors.length)) }, (_, i) => {
    const button = makeButton(`Floor ${i + 1}`, () => select({ floor: i + 1 }))
    floors.append(button)
    return button
  })
  const all = makeButton('All', () => select({ floor: null }))
  floors.append(all)
  const rows = sources.map((s) => {
    const id = s.recordingId
    const row = document.createElement('div')
    row.className = 'recording'
    const label = document.createElement('label')
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.style.setProperty('--tint', s.tint)
    input.onchange = () => {
      const ids = input.checked ? [...state.sources, id] : state.sources.filter((k) => k !== id)
      if (!select({ sources: ids }).ok) input.checked = !input.checked
    }
    label.append(input, s.name)
    const total = document.createElement('small')
    const solo = makeButton('Only', () => {
      const alone = state.sources.filter((k) => frame.available[k]).length === 1 && state.sources.includes(id)
      select({ sources: alone ? Object.keys(frame.available) : [id] })
    })
    row.append(label, total, solo)
    recordings.append(row)
    return { id, input, solo, row, total }
  })

  const areaButtons = views.map((view, i) => {
    const button = makeButton('', () => select({ view: view.id }))
    const img = document.createElement('img')
    const photo = document.querySelector(`[id^="area-${i}-"]`) as HTMLElement
    img.alt = ''
    img.src = `data:image/png;base64,${photo.textContent}`
    img.style.transform = `rotate(${Number(photo.id.split('-').at(-1))}deg)`
    photo.remove()
    const label = document.createElement('span')
    const score = document.createElement('small')
    const { beforeMetres, afterMetres } = view.crossCheck
    score.textContent = `${cm(beforeMetres)} → ${cm(afterMetres)}`
    const levels = groups[view.group - 1].floors
    label.textContent = `${levels.length > 1 ? `Floor ${view.floor} · ` : ''}Area ${i + 1}`
    button.append(img, label, score)
    areas.append(button)
    return { view, button }
  })

  function details(area: CloseUp | undefined) {
    const group = groups[state.group - 1]
    const active = state.sources.filter((id) => frame.available[id] > 0).map(source)
    const possible = Object.values(frame.available).filter((n) => n > 0).length
    groupSelect.value = String(state.group)
    get('source').hidden = !active.some((s) => s.synthetic)
    floors.hidden = group.floors.length < 2 && !area
    for (const [i, button] of floorButtons.entries()) {
      button.hidden = i >= group.floors.length
      press(button, state.floor === i + 1)
    }
    press(all, state.floor === null && !area)
    const fit = page.refinements?.find((r) => r.group === state.group)
    get('fits').hidden = !area && !fit?.applied
    get('refined').hidden = !fit?.applied
    get('local').hidden = !area
    press(get('refined'), state.placement === 'refined')
    get('leave').hidden = !area
    get('checks').hidden = !views.some((v) => v.group === state.group)
    for (const { button, view } of areaButtons) {
      button.hidden = view.group !== state.group
      press(button, view.id === state.view)
    }
    const full = Object.values(frame.available).reduce((a, b) => a + b, 0)
    for (const { id, solo, row, input, total } of rows) {
      input.checked = state.sources.includes(id)
      row.hidden = !frame.available[id]
      const alone = active.length === 1 && active[0].recordingId === id
      const share = (100 * (frame.available[id] ?? 0)) / full
      total.textContent = share < 0.1 ? '<0.1%' : `${share.toFixed(1)}%`
      total.title = `${(frame.available[id] ?? 0).toLocaleString()} samples in this area before filtering by recording`
      input.disabled = alone
      solo.hidden = possible === 1
      solo.textContent = alone ? 'Show all' : 'Only'
      solo.setAttribute('aria-label', alone ? 'Show all recordings' : `Show only ${source(id).name}`)
    }
    press(get('cutaway'), state.cut)
    press(get('whole'), state.placement === 'home')
    press(get('local'), state.placement === 'local')
    press(get('colour'), state.look === 'colour')
    press(get('tint'), state.look === 'source')
    const suffix = active.length === 1 ? ' recording' : ' recordings'
    say('place', `${active.length + suffix} · ${frame.count.toLocaleString()} depth samples`)
    const joined = active.filter((s) => s.join !== 'frame')
    const worst = Math.max(0, ...joined.map((s) => s.worstMetres ?? 0))
    const risk = joined.some((s) => s.worstMetres === null)
      ? 'Join uncertainty is unknown.'
      : worst
        ? `Estimated join uncertainty reaches ${worst.toFixed(2)} m along these walks.`
        : ''
    const warnings = active.filter((s) => s.alerts).map((s) => s.name)
    const reason = sources.find((s) => s.group === state.group && s.reason)?.reason
    say(
      'caution',
      [
        page.omitted ? `Recordings left out of this home · ${page.omitted}.` : '',
        reason,
        fit && !fit.applied ? fit.message : '',
        warnings.length ? `Possible tracking shifts in ${warnings.join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join(' '),
    )
    const score = fit?.applied && fit.total
    const summary = score
      ? `Whole group · ${score.gained.toLocaleString()} matches gained and ${score.lost.toLocaleString()} lost within 3.5 cm.`
      : ''
    if (area) {
      const { beforeMetres, afterMetres, count } = area.crossCheck
      const pair = areaButtons.findIndex((b) => b.view === area) + 1
      const ranges = [area.from, area.to].map(
        (s) => `${source(s.recordingId).name} · ${s.firstFrame}–${s.lastFrame}`,
      )
      say('scope', `Area ${pair} · ${area.radiusMetres.toFixed(1)} m radius\n${ranges.join('\n')}`)
      const gap = state.placement === 'home' ? beforeMetres : afterMetres
      say(
        'readout',
        state.placement === 'refined'
          ? summary
          : `Area ${pair} · ${cm(gap)} median gap across ${count} details. Comparison only.`,
      )
    } else {
      say(
        'scope',
        risk ||
          (group.frame === 'place' ? 'Uses the saved place.' : 'The first recording sets the coordinates.'),
      )
      say(
        'readout',
        summary ||
          (groups.length > 1
            ? `Group ${state.group} of ${groups.length} · Separate groups have no confirmed join.`
            : 'Drag to orbit · Scroll or pinch to zoom · Choose a point to inspect'),
      )
    }
  }

  function showSample(index: number | null, bring = true) {
    requested = false
    if (through) setOpening(false)
    point = index === null ? null : frame.observation(index)
    panel.show(point)
    mark()
    if (point && bring) {
      status('')
      const aside = get('sample').parentElement
      if (aside) aside.scrollTop = 0
    }
    return point
      ? { ok: true as const, point: structuredClone(point) }
      : fail('no_sample', 'Choose a point on a visible surface.')
  }
  function locate(id: string) {
    const index = frame.locate(id)
    return index === null
      ? fail('no_sample', 'This point is not in the selection. Check the recording, floor, area and cutaway.')
      : showSample(index)
  }
  scene.onChoose = (_, index) => showSample(index)
  function snapshot() {
    return structuredClone({
      ok: true as const,
      selection: state,
      camera: scene.state,
      count: frame.count,
      available: frame.available,
      point,
      marker: pin.dataset.state,
      surfaceId,
      obstruction: front,
      peek: through,
      radiusPixels: through ? scene.openingRadius : 0,
      preview: panel.status(),
      rendered,
    })
  }
  function select(changes: Partial<HomeSelection>, id = point?.id) {
    const result = selectHome(page, state, changes)
    if (!result.ok) return result
    const next = result.selection
    if (frame && sameHomeView(next, state)) {
      status('')
      showSample(id ? frame.locate(id) : null, false)
      return snapshot()
    }
    const image = homeFrame(page, data, next)
    if (!image.ok) {
      status(image.message)
      groupSelect.value = String(state.group)
      return image
    }
    const index = id ? image.locate(id) : null
    status('')
    const fit = !frame || next.group !== state.group || next.floor !== state.floor || next.view !== state.view
    state = next
    frame = image
    const area = views.find((v) => v.id === state.view)
    rendered = false
    scene.points(frame.cloud)
    if (fit) {
      const stacked = !area && !state.floor && groups[state.group - 1].floors.length > 1
      const angles = homeAngles(frame.cloud, stacked, area && source(area.to.recordingId), area?.picture)
      scene.frameRoom(frame.cloud.bounds, angles.azimuth, frame.cloud.positions, angles)
    }
    showSample(index, false)
    details(area)
    return snapshot()
  }
  function camera(settings: Partial<CameraState>) {
    if (!cameraChange(settings))
      return fail(
        'invalid_camera',
        'Give a finite azimuth, an elevation between -90 and 90, a positive distance or a target [x,y,z].',
      )
    rendered = false
    requested = false
    scene.move(settings)
    if (point) {
      clearTimeout(pending)
      front = null
      surfaceId = null
      marker('moving')
    }
    return snapshot()
  }
  function reveal(id: string, lookThrough = false) {
    if (typeof lookThrough !== 'boolean')
      return fail('invalid_peek', 'Use true to request a cut or false to leave the room intact.')
    const room = roomAtPoint(page, data, id)
    if (!room) return fail('no_sample', 'This depth point is missing. Use an ID from this page.')
    const chosen = select(room.selection, id)
    if (!chosen.ok) return chosen
    get('sample').parentElement?.scrollTo(0, 0)
    const index = frame.locate(id)
    if (index === null || !point) return fail('no_sample', 'This depth point is outside the selected floor.')
    const target = point.position
    const probe = scene.centreProbe(target, roomDistance)
    const angles = roomCamera(room, index, probe, lookThrough)
    const result = camera({ target, ...angles })
    if (!result.ok || !lookThrough) return result
    requested = true
    front = obstruction(probe(angles), point, frame.observation)
    if (!front) return result
    setOpening(true)
    return snapshot()
  }
  function bookmark() {
    if (!location.hash.startsWith('#point=')) return
    const params = new URLSearchParams(location.hash.slice(1))
    const result = reveal(params.get('point') ?? '', params.get('peek') === '1')
    if (!result.ok) status(result.message)
  }
  function reset(top = false) {
    rendered = false
    scene.home(false, top)
    showSample(null)
    return snapshot()
  }
  function pick(x: number, y: number) {
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      y < 0 ||
      x >= canvas.clientWidth ||
      y >= canvas.clientHeight
    )
      return fail('outside_canvas', 'Choose a CSS pixel inside the canvas.')
    return showSample(scene.sampleAt(x, y))
  }
  canvas.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') pick(canvas.clientWidth / 2, canvas.clientHeight / 2)
    if (e.key === 'Escape') showSample(null)
  })
  groupSelect.onchange = () => select({ group: Number(groupSelect.value) })
  get('overhead').onclick = () => reset(true)
  get('reset').onclick = () => reset()
  get('cutaway').onclick = () => select({ cut: !state.cut })
  get('whole').onclick = () => select({ placement: 'home' })
  get('refined').onclick = () => select({ placement: 'refined' })
  get('local').onclick = () => select({ placement: 'local' })
  get('leave').onclick = () => select({ view: null })
  get('colour').onclick = () => select({ look: 'colour' })
  get('tint').onclick = () => select({ look: 'source' })
  peekButton.onclick = () => peek(!through)
  nearer.onclick = () => {
    if (front) locate(front.point.id)
  }
  get('room-view').onclick = () => {
    if (point && location.hash === get<HTMLAnchorElement>('room-view').hash) bookmark()
  }

  let started = select(first)
  if (!started.ok) started = select({ ...first, floor: null, cut: false })
  if (!started.ok) throw new Error(started.message)
  window.addEventListener('hashchange', bookmark)
  bookmark()
  const manifest = {
    use: 'inspection-only',
    omitted: page.omitted,
    previews: page.previews,
    ...(page.refinements ? { refinements: page.refinements } : {}),
    groups,
    sources: sources.map(({ frames, transform: _, ...s }) => ({ ...s, frames: frames.length })),
    views,
  }
  Object.assign(window, {
    kumo: {
      kind: 'home',
      title: page.title,
      ready: true,
      list: () => structuredClone(manifest),
      snapshot,
      select: (changes: Partial<HomeSelection>) => answer(select(changes)),
      setCamera: (settings: Partial<CameraState>) => answer(camera(settings)),
      pick: (x: number, y: number) => answer(pick(x, y)),
      locate: (id: string) => answer(locate(id)),
      reveal: (id: string, lookThrough?: boolean) => answer(reveal(id, lookThrough)),
      peek: (on: boolean) => answer(peek(on)),
      preview: () => answer(panel.picture()),
      clear: () => {
        showSample(null)
        return snapshot()
      },
      reset: () => reset(),
      top: () => reset(true),
    },
  })
}

void open().catch(offline)
