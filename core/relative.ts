import type { Alignment } from './align.ts'
import { transform as apply, type XYZ } from './capture.ts'
import type { Home, Part, Placement } from './home.ts'
import { withinView } from './local.ts'
import { reach } from './places.ts'
import { walkAllowance } from './registration.ts'

export function doubtAt({ uncertainty }: Pick<Placement, 'uncertainty'>, at: number[]) {
  return reach(
    {
      uncertaintyMetres: uncertainty.metresAtPivot,
      uncertaintyDegrees: uncertainty.degrees,
      pivot: uncertainty.pivot,
    },
    at,
  )
}

type Link = { fit: Alignment; parent: Part; part: Part }

function atLink({ fit, parent, part }: Link, at: XYZ) {
  const there = apply(parent.into, ...at)
  const direct = doubtAt(fit, there)
  if (direct === null) return null
  const here = apply(part.into, ...at)
  let metres = direct
  let local: { view: string; shiftMetres: number; p90Metres: number } | undefined
  for (const view of fit.walk?.local.views ?? []) {
    if (!withinView(here, view.from, view.radiusMetres) || !withinView(there, view.to, view.radiusMetres))
      continue
    const other = apply(view.transform, ...here)
    if (!withinView(other, view.to, view.radiusMetres)) continue
    const shift = Math.hypot(other[0] - there[0], other[1] - there[1], other[2] - there[2])
    const { p90Metres } = view.crossCheck
    const allowance = shift + walkAllowance(p90Metres)
    if (allowance <= metres) continue
    metres = allowance
    local = { view: view.id, shiftMetres: shift, p90Metres }
  }
  return { from: fit.from, to: fit.to, metres, ...(local ? { directMetres: direct, local } : {}) }
}

export function placementLinks(home: Home, parts: Part[], start: Part) {
  const links: Link[] = []
  let part = start
  while (true) {
    const { transform } = part.placement
    if (Math.abs(transform[5] - 1) > 1e-8 || Math.hypot(transform[4], transform[6]) > 1e-8) return null
    const join = home.joins.find((j) => j.recordingId === part.recordingId)
    if (!join) return null
    if (join.how !== 'computed') return links
    const fit = join.found
    if (!fit || fit.from !== part.recordingId) return null
    const parent = parts.find((p) => p.recordingId === fit.to)
    if (!parent || parent === start || links.some((link) => link.parent === parent)) return null
    links.push({ fit, parent, part })
    part = parent
  }
}

function relative(home: Home, a: Part, b: Part, from: XYZ, to: XYZ) {
  const group = home.groups.find(({ storeys }) => storeys.some((s) => s.parts.includes(a)))
  const parts = group?.storeys.flatMap((s) => s.parts)
  if (!parts?.includes(b)) return null
  const left = placementLinks(home, parts, a)
  const right = placementLinks(home, parts, b)
  if (!left || !right) return null
  const frames = (start: Part, links: Link[]) => [start, ...links.map((l) => l.parent)]
  const ends = frames(b, right)
  const starts = frames(a, left)
  const shared = starts.find((part) => ends.includes(part))
  if (!shared) return null
  const { metresAtPivot, degrees } = shared.placement.uncertainty
  if (metresAtPivot === null || degrees === null || a === b) return null

  const links = []
  for (const [side, n, at] of [
    [left, starts.indexOf(shared), from],
    [right, ends.indexOf(shared), to],
  ] as const) {
    for (const edge of side.slice(0, n)) {
      const step = atLink(edge, at)
      if (!step) return null
      links.push(step)
    }
  }
  return { shared: shared.recordingId, links }
}

export function errorBetween(home: Home, a: Part, b: Part, from: XYZ, to: XYZ = from) {
  const x = doubtAt(a.placement, from)
  const y = doubtAt(b.placement, to)
  const both = a === b ? 0 : x === null || y === null ? null : x + y
  const via = both === null ? null : relative(home, a, b, from, to)
  return {
    from: a.recordingId,
    to: b.recordingId,
    fromAt: from,
    toAt: to,
    metres: via ? via.links.reduce((sum, l) => sum + l.metres, 0) : both,
    ...(via ?? {}),
  }
}

export function joinErrors(steps: ReturnType<typeof errorBetween>[]) {
  const metres = steps.some((s) => s.metres === null)
    ? null
    : steps.reduce((sum, s) => sum + (s.metres ?? 0), 0)
  const evidence = steps.some((s) => s.shared) ? { relativeJoins: steps } : {}
  return { metres, evidence }
}
