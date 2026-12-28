import { transform, type XYZ } from './capture.ts'
import { floorOf, type Home, storeyBasis, worstDoubt } from './home.ts'
import type { PickAt } from './size.ts'
import type { Pixel, Turn } from './upright.ts'
import type { PointFrame } from './homepoints.ts'
import type { LocalView } from './local.ts'
import type { Refinement } from './refinement.ts'
import { multiply } from './places.ts'

type Side = Pick<LocalView['from'], 'firstFrame' | 'lastFrame' | 'centre' | 'frame'> & { recordingId: string }
export type CloseUp = Pick<LocalView, 'radiusMetres' | 'crossCheck'> & {
  id: string
  group: number
  floor: number
  from: Side
  to: Side
  picture: number
  showOverlap: { from: string; to: string; view: string }
  intoGroup: number[]
}

const palette = [
  '#99fbd4',
  '#ffb976',
  '#90c5ff',
  '#f6a6d5',
  '#e3e37b',
  '#c5abff',
  '#5edce9',
  '#ff8b82',
  '#c8ec96',
  '#8ba6fb',
  '#dfb093',
  '#e2e5ee',
]

export function homeIndex(home: Home) {
  const groups = home.groups.map(({ frame, storeys }, i) => ({
    group: i + 1,
    frame,
    floors: storeys.map(({ parts }, j) => {
      const measured = parts.filter((p) => storeyBasis(p.source) === 'floor')
      const heights = (measured.length ? measured : parts).map(floorOf).sort((a, b) => a - b)
      return { floor: j + 1, y: heights[(heights.length - 1) >> 1], estimated: !measured.length }
    }),
  }))
  const sources = home.groups.flatMap(({ storeys }, i) =>
    storeys
      .flatMap(({ parts }) => parts)
      .sort((a, b) => a.index - b.index)
      .map((part, n) => {
        const join = home.joins.find((j) => j.recordingId === part.recordingId)
        return {
          recordingId: part.recordingId,
          name: part.name,
          group: i + 1,
          tint: palette[n % palette.length],
          join: join?.how,
          reason: join?.apart?.message,
          transform: part.placement.transform,
          worstMetres: worstDoubt(part),
          alerts: part.source.revisit?.steps?.length ?? 0,
        }
      }),
  )
  const views: CloseUp[] = []
  for (const { how, found } of home.joins) {
    if (how !== 'computed' || !found?.walk) continue
    const a = sources.find((s) => s.recordingId === found.from)
    const b = sources.find((s) => s.recordingId === found.to)
    if (!a || !b || a.group !== b.group) continue
    const side = (
      recordingId: string,
      { firstFrame, lastFrame, centre, frame }: LocalView['from'],
    ): Side => ({ recordingId, firstFrame, lastFrame, centre, frame })
    for (const v of found.walk.local.views)
      views.push({
        id: [found.from, found.to, v.id].join('/'),
        group: a.group,
        floor: floorIndex(groups[a.group - 1].floors, transform(b.transform, ...v.to.centre)[1]) + 1,
        from: side(found.from, v.from),
        to: side(found.to, v.to),
        radiusMetres: v.radiusMetres,
        crossCheck: v.crossCheck,
        picture: v.pictures[0].to,
        showOverlap: { from: found.from, to: found.to, view: v.id },
        intoGroup: multiply(b.transform, v.transform),
      })
  }
  return { groups, sources, views }
}

export type HomeIndex = ReturnType<typeof homeIndex> & { refinements?: Refinement[] }
export type HomePage = Omit<HomeIndex, 'sources'> & {
  kind: 'kumo-home'
  version: 1
  previews: boolean
  title: string
  omitted: number
  sources: (HomeIndex['sources'][number] & {
    synthetic: boolean
    count: number
    spacing: number
    frames: PointFrame[]
  })[]
}

export type HomeSelection = {
  group: number
  floor: number | null
  sources: string[]
  view: string | null
  look: 'colour' | 'source'
  placement: 'home' | 'local' | 'refined'
  cut: boolean
}

export function floorIndex(floors: { y: number }[], height: number) {
  let floor = 0
  while (floor + 1 < floors.length && height >= floors[floor + 1].y - 0.18) floor++
  return floor
}

export function homeChoices(page: HomeIndex, group = 1, view: string | null = null) {
  const area = page.views.find((v) => v.group === group && v.id === view)
  return page.sources.filter(
    (s) =>
      s.group === group &&
      (!area || area.from.recordingId === s.recordingId || area.to.recordingId === s.recordingId),
  )
}

function preferred(page: HomeIndex, group: number) {
  return page.refinements?.some((r) => r.group === group && r.applied) ? 'refined' : 'home'
}

export function startHome(page: HomeIndex, group = 1): HomeSelection {
  return {
    group,
    floor: 1,
    sources: homeChoices(page, group).map((s) => s.recordingId),
    view: null,
    look: 'colour',
    placement: preferred(page, group),
    cut: true,
  }
}

const invalid = (code: string, message: string) => ({ ok: false as const, code, message })
export function selectHome(page: HomeIndex, current: HomeSelection, changes: Partial<HomeSelection>) {
  if (
    !changes ||
    typeof changes !== 'object' ||
    Array.isArray(changes) ||
    Object.keys(changes).some((k) => !Object.hasOwn(current, k))
  )
    return invalid('unknown_control', 'Choose a setting from the current state.')
  const next: HomeSelection = { ...current, ...changes }
  const group = page.groups.find((g) => g.group === next.group)
  if (!group) return invalid('unknown_group', 'Choose a group listed in this home.')
  const changedGroup = next.group !== current.group
  if (changedGroup || changes.floor !== undefined) next.view = changes.view ?? null
  const changedView = next.view !== current.view
  if (next.view !== null && !page.views.some((v) => v.group === next.group && v.id === next.view))
    return invalid('unknown_view', 'Choose a checked area in this group.')
  if (changedView || changedGroup) {
    const previous = page.views.find((v) => v.group === next.group && v.id === current.view)
    if (changes.floor === undefined) next.floor = next.view ? null : (previous?.floor ?? 1)
    next.placement = changes.placement ?? (next.view ? 'local' : preferred(page, next.group))
    next.look = changes.look ?? (next.view ? 'source' : 'colour')
  }
  if (next.floor !== null && (!group.floors.some((f) => f.floor === next.floor) || next.view))
    return invalid('unknown_floor', 'Choose one floor or an area to compare.')
  if (next.placement === 'refined' && preferred(page, next.group) !== 'refined')
    return invalid('no_refinement', 'Open a home with a checked refinement for this group.')
  if (!['local', 'home', 'refined'].includes(next.placement) || (!next.view && next.placement === 'local'))
    return invalid('no_local_view', 'Choose a checked area before using its local fit.')
  if (!['colour', 'source'].includes(next.look) || typeof next.cut !== 'boolean')
    return invalid('invalid_style', 'Choose colour or source and set cut to true or false.')
  const ids = homeChoices(page, next.group, next.view).map((s) => s.recordingId)
  if ((changedGroup || changedView || current.floor !== next.floor) && changes.sources === undefined)
    next.sources = ids
  if (!Array.isArray(next.sources) || !next.sources.length || next.sources.some((s) => !ids.includes(s)))
    return invalid('unknown_source', 'Select at least one recording from this view.')
  next.sources = ids.filter((id) => next.sources.includes(id))
  return { ok: true as const, selection: next }
}

export function cameraChange(camera: unknown) {
  if (!camera || typeof camera !== 'object' || Array.isArray(camera) || !Object.keys(camera).length)
    return false
  return Object.entries(camera).every(([k, v]) => {
    if (k === 'target')
      return Array.isArray(v) && v.length === 3 && v.every((t) => Number.isFinite(t) && Math.abs(t) < 1e7)
    if (!Number.isFinite(v)) return false
    return k === 'azimuth' || (k === 'elevation' && v >= -90 && v <= 90) || (k === 'distance' && v > 0)
  })
}

export type HomePoint = {
  id: string
  sampleId: string
  group: number
  view: string | null
  placement: HomeSelection['placement']
  photo: { sampleId: string; pixel: Pixel; size: Pixel; turn: Turn }
  recordingPosition: XYZ
  lookCloser: { room: string; frame: number; zoom: number[] }
  findAngles: { room: string; pixel: PickAt; inRoom?: string }
  buildDetail: { room: string; pixel: PickAt; page: true }
  buildRoom: { room: string; pixel: PickAt; page: true; scope: 'room'; radiusMetres?: number } | null
  recordingId: string
  frame: number
  time: number
  pixel: [number, number]
  depthMetres: number
  position: XYZ
}
