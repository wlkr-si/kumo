import type { WalkPage } from '../cli/walk.ts'

type Look = 'detailed' | 'architectural' | 'photograph'
type State = 'now' | 'proposed'
type Failure = { error: { kind: string; code: string; message: string } }

const find = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T
const looks: Look[] = ['detailed', 'architectural', 'photograph']
const states: State[] = ['now', 'proposed']
const kinds: Record<Look, string> = {
  detailed: 'Drawn from the scan, not a photograph',
  architectural: 'Simplified from the scan, not a photograph',
  photograph: 'Original photograph',
}
const failure = (code: string, message: string): Failure => ({ error: { kind: 'request', code, message } })
const page: WalkPage = JSON.parse(find('walk')?.textContent ?? '{}')
const urls = new Map<string, string>()
const at: { station: number; look: Look; state: State } = { station: 1, look: 'detailed', state: 'now' }
const proposed = page.layouts.length > 0

const nameOf = (look: Look, state: State) => (look === 'photograph' ? 'photograph' : `${look}-${proposed ? state : 'now'}`)
const has = (station: number, look: Look, state: State) => page.stations[station - 1].pictures.includes(nameOf(look, state))

function urlOf(station: number, look: Look, state: State) {
  const id = `stop-${station}-${nameOf(look, state)}`
  let url = urls.get(id)
  if (!url) {
    const raw = atob(document.getElementById(id)?.textContent?.trim() ?? '')
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0))
    url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
    urls.set(id, url)
  }
  return url
}

const percent = (share: number) => (share > 0 && share < 0.01 ? 'under 1%' : `${Math.round(100 * share)}%`)

function facts() {
  const { share, photograph, agreement } = page.stations[at.station - 1]
  const rows: [string, string][] = []
  if (at.look === 'photograph' && photograph)
    rows.push(['Recording', photograph.recording], ['Frame', `${photograph.frame}, at ${photograph.time.toFixed(1)} s`], ['From this stop', `${photograph.metresAway.toFixed(2)} m, turned ${photograph.degreesOff}°`])
  else {
    const one = share[at.state] ?? share.now
    const own = one[at.look === 'architectural' ? 'architectural' : 'detailed']
    rows.push(['Never seen', percent(own.notSeen)])
    if (own.otherSideOnly > 0.001) rows.push(['Seen from the other side', percent(own.otherSideOnly)])
    if (at.look === 'architectural' && one.architectural.leftOut > 0.001) rows.push(['Left out', percent(one.architectural.leftOut)])
    rows.push(['Nearest photograph', photograph ? `${photograph.recording}, frame ${photograph.frame}` : 'None near enough'])
    if (agreement.worstCentimetres !== null) rows.push(['Scan and simple differ', `${agreement.worstCentimetres.toFixed(1)} cm at most`])
  }
  return rows
}

function keys() {
  if (at.look === 'photograph') return []
  const one = page.stations[at.station - 1].share[at.state] ?? page.stations[at.station - 1].share.now
  const own = at.look === 'architectural' ? one.architectural : one.detailed
  return [
    ...(own.notSeen > 0.002 ? [['unseen', 'No recording saw this']] : []),
    ...(own.otherSideOnly > 0.002 ? [['back', 'Seen only from the other side']] : []),
    ...(at.look === 'architectural' && page.stations[at.station - 1].worked.includes(proposed ? at.state : 'now') ? [['worked', 'Worked out, not seen']] : []),
    ...(at.look === 'architectural' && one.architectural.leftOut > 0.002 ? [['left', 'Seen, left out here']] : []),
    ...(proposed && at.state === 'proposed' ? [['proposed', 'Proposed']] : []),
  ]
}

function element(name: string, text: string, className = '') {
  const made = document.createElement(name)
  made.textContent = text
  if (className) made.className = className
  return made
}

const svgElement = (name: string, set: Record<string, string | number>) => {
  const made = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(set)) made.setAttribute(key, String(value))
  return made
}

function drawPlan() {
  const { plan, stations } = page
  const all = [...plan.floor.flat(), ...plan.walls.flatMap((w) => w.line), ...stations.map(({ eye }) => [eye[0], eye[2]])]
  const [xs, zs] = [all.map((p) => p[0]), all.map((p) => p[1])]
  const [x, z] = [Math.min(...xs) - 0.3, Math.min(...zs) - 0.3]
  const [wide, high] = [Math.max(...xs) + 0.3 - x, Math.max(...zs) + 0.3 - z]
  const svg = find<SVGSVGElement>('plan')
  const s = Math.max(wide, high) / 300
  svg.setAttribute('viewBox', `${x} ${z} ${wide} ${high}`)
  const path = (points: number[][]) => `M${points.map((p) => p.join(' ')).join('L')}`
  svg.append(
    svgElement('path', { class: 'floor', d: plan.floor.map((ring) => `${path(ring)}Z`).join('') }),
    ...plan.things.map((ring) => svgElement('path', { class: 'thing', d: `${path(ring)}Z` })),
    ...plan.walls.map(({ seen, line }) => svgElement('path', { class: seen ? 'wall' : 'wall worked', d: path(line), 'stroke-width': 3 * s })),
    ...plan.line.map((line) => svgElement('path', { class: 'route', d: path(line), 'stroke-width': 2 * s })),
  )
  for (const { station, eye, target } of stations) {
    const turn = (Math.atan2(target[2] - eye[2], target[0] - eye[0]) * 180) / Math.PI
    const group = svgElement('g', { class: 'spot', 'data-station': station, transform: `translate(${eye[0]} ${eye[2]}) rotate(${turn}) scale(${s})` })
    group.append(svgElement('circle', { class: 'touch', r: 16 }), svgElement('path', { class: 'sight', d: 'M0 0L26 -15A30 30 0 0 1 26 15Z' }), svgElement('circle', { class: 'dot', r: 6 }))
    group.addEventListener('click', () => void kumo.show({ station }))
    svg.append(group)
  }
}

function paint() {
  const { name } = page.stations[at.station - 1]
  const picture = find<HTMLImageElement>('picture')
  picture.src = urlOf(at.station, at.look, at.state)
  const said = at.look === 'photograph' ? kinds.photograph : kinds[at.look]
  picture.alt = `Stop ${at.station}, ${name}. ${said}.`
  find('kind').textContent = said
  find('stop').textContent = name
  find('changes').textContent = at.look === 'photograph' ? 'As it is' : at.state === 'proposed' ? `Proposed: ${page.layouts.join(', ')}` : 'As it is'
  find('changes').dataset.state = at.look === 'photograph' ? 'now' : at.state
  find('count').textContent = `${at.station} / ${page.stations.length}`
  const scrub = find<HTMLInputElement>('scrub')
  scrub.value = String(at.station)
  scrub.style.setProperty('--progress', `${(100 * (at.station - 1)) / Math.max(1, page.stations.length - 1)}%`)
  scrub.setAttribute('aria-valuetext', `Stop ${at.station}, ${name}`)
  find<HTMLButtonElement>('back').disabled = at.station === 1
  find<HTMLButtonElement>('next').disabled = at.station === page.stations.length
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-look]')) {
    button.setAttribute('aria-pressed', String(button.dataset.look === at.look))
    button.disabled = !has(at.station, button.dataset.look as Look, at.state)
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-state]:is(button)')) {
    button.setAttribute('aria-pressed', String(button.dataset.state === at.state))
    button.disabled = at.look === 'photograph'
  }
  find('facts').replaceChildren(...facts().flatMap(([term, value]) => [element('dt', term), element('dd', value)]))
  find('keys').replaceChildren(...keys().map(([key, text]) => element('li', text, key)))
  for (const spot of document.querySelectorAll('.spot')) spot.classList.toggle('here', Number((spot as SVGElement).dataset.station) === at.station)
}

function report() {
  const one = page.stations[at.station - 1]
  const { pictures: _, worked: _w, ...station } = one
  return {
    ...at,
    layouts: page.layouts,
    stations: page.stations.length,
    kind: at.look === 'photograph' ? 'photograph' : 'rendered',
    picture: { width: page.size[0], height: page.size[1], said: kinds[at.look] },
    stop: station,
  }
}

async function shown(wanted: Partial<typeof at> = {}): Promise<ReturnType<typeof report> | Failure> {
  const next = { ...at, ...Object.fromEntries(Object.entries(wanted ?? {}).filter(([, v]) => v !== undefined)) } as typeof at
  if (!Number.isInteger(next.station) || next.station < 1 || next.station > page.stations.length)
    return failure('station_out_of_range', `Give a stop from 1 to ${page.stations.length}.`)
  if (!looks.includes(next.look)) return failure('invalid_argument', `Choose a look: ${looks.join(', ')}.`)
  if (!states.includes(next.state)) return failure('invalid_argument', `Choose a state: ${states.join(' or ')}.`)
  if (next.state === 'proposed' && !proposed) return failure('nothing_proposed', 'Nothing was proposed for this walk.')
  if (!has(next.station, next.look, next.state)) {
    if (wanted.look === 'photograph') return failure('no_photograph', 'No photograph was taken near enough to this stop.')
    next.look = 'detailed'
  }
  Object.assign(at, next)
  paint()
  await find<HTMLImageElement>('picture')
    .decode()
    .catch(() => undefined)
  return report()
}

const kumo = {
  kind: 'walk',
  title: page.title,
  say: page.say,
  reference: page.reference,
  get stations() {
    return page.stations.map(({ worked: _, ...station }) => station)
  },
  get current() {
    return report()
  },
  show: shown,
  next: () => shown({ station: at.station + 1 }),
  previous: () => shown({ station: at.station - 1 }),
}
Object.assign(window, { kumo })

find('title').textContent = page.title
document.title = `${page.title} · kumo`
find('states').hidden = !proposed
find<HTMLInputElement>('scrub').max = String(page.stations.length)
find('scrub').addEventListener('input', () => void shown({ station: Number(find<HTMLInputElement>('scrub').value) }))
find('back').addEventListener('click', () => void kumo.previous())
find('next').addEventListener('click', () => void kumo.next())
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-look]'))
  button.addEventListener('click', () => void shown({ look: button.dataset.look as Look }))
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-state]'))
  button.addEventListener('click', () => void shown({ state: button.dataset.state as State }))
document.addEventListener('keydown', (e) => {
  if (e.altKey || e.metaKey || e.ctrlKey) return
  const scrubbing = e.target === find('scrub')
  const moves: Record<string, () => unknown> = {
    ArrowRight: () => at.station < page.stations.length && kumo.next(),
    ArrowLeft: () => at.station > 1 && kumo.previous(),
    Home: () => shown({ station: 1 }),
    End: () => shown({ station: page.stations.length }),
    '1': () => shown({ look: 'detailed' }),
    '2': () => shown({ look: 'architectural' }),
    '3': () => shown({ look: 'photograph' }),
    p: () => proposed && at.look !== 'photograph' && shown({ state: at.state === 'now' ? 'proposed' : 'now' }),
  }
  const move = moves[e.key.length === 1 ? e.key.toLowerCase() : e.key]
  if (!move || (scrubbing && e.key.length > 1)) return
  e.preventDefault()
  void move()
})
drawPlan()
paint()
