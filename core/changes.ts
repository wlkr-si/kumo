import type { Scan, XYZ } from './capture.ts'
import { type Placed, regionOf, type Thing } from './inventory.ts'
import { cellState, centreOf as cellCentre, type Flat, type Grid } from './plan.ts'
import { invert, move } from './places.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'
import type { geometryOf } from './proposal.ts'
import { centreOf, type Match, matched, type Named, sizesOf } from './things.ts'
import { chromaGap, type Colour, depthPixel, evenly, lightRatio, seenIn } from './trace.ts'
import { unproject } from './capture.ts'

const settings = {
  samples: 140,
  frames: 240,
  least: 0.05,
  assumed: 0.1,
  loosest: 0.25,
  upright: 0.025,
  floors: 0.15,
  margin: [0.015, 0.01],
  empty: 0.5,
  stray: 0.2,
  filled: 0.35,
  reached: 0.3,
  own: 0.6,
  kept: 0.8,
  colour: 0.1,
  light: 1.6,
  alike: 0.65,
  uncovered: 0.25,
  under: 0.02,
  tall: 0.08,
  skirt: 0.03,
  movedAtLeast: 0.12,
  partly: 0.3,
  column: 0.1,
  wallHeights: [0.3, 2],
  heightStep: 0.2,
  deep: 0.15,
  opening: 0.4,
  blind: 7,
  sameWall: 0.2,
  turned: 3,
  confirming: 3,
  pair: 14,
}

export type Side = { name: string; opened: OpenedScan; scan: Scan; inventory: Named }
export type Join = {
  how: 'saved' | 'computed' | 'landmarks'
  toEarlier: number[]
  within: (later: XYZ) => number | null
  mappings: string[]
  say: string
}
export type State = 'empty' | 'filled' | 'hidden' | 'unseen'
export type Place = 'empty' | 'filled' | 'hidden' | 'outside' | 'unclear'
type View = { frame: number; clear: number; surface: number; hidden: number }
type Tally = {
  points: XYZ[]
  shifts: number
  counts: Uint16Array
  views: View[]
  hits: Map<number, number>
  alike: number
  tinted: number
}
type Group = { points: XYZ[]; shifts: XYZ[]; tints?: Colour[] }

export async function probe({ scan, inventory }: Side, groups: Group[]): Promise<Tally[]> {
  const found = groups.map(
    ({ points, shifts }): Tally => ({
      points,
      shifts: shifts.length,
      counts: new Uint16Array(3 * points.length * shifts.length),
      views: [],
      hits: new Map(),
      alike: 0,
      tinted: 0,
    }),
  )
  const every = Math.max(1, Math.ceil(scan.frames.length / settings.frames))
  const [near, more] = settings.margin
  for (let n = 0; n < scan.frames.length; n += every) {
    const f = scan.frames[n]
    let seen: Awaited<ReturnType<typeof seenIn>> | null = null
    for (const [g, { points, shifts, tints }] of groups.entries()) {
      const { counts, views, hits } = found[g]
      const view = { frame: n, clear: 0, surface: 0, hidden: 0 }
      for (const [k, q] of points.entries())
        for (const [s, shift] of shifts.entries()) {
          const at = depthPixel(f, s ? [q[0] + shift[0], q[1] + shift[1], q[2] + shift[2]] : q)
          if (!at) continue
          const [x, y] = [Math.round(at.x), Math.round(at.y)]
          if (x < 0 || y < 0 || x >= f.width || y >= f.height) continue
          seen ??= await seenIn(scan, f)
          const i = y * f.width + x
          const z = seen.z[i]
          if (!z || !seen.level[i]) continue
          const margin = near + more * at.z
          const is = z > at.z + margin ? 0 : z < at.z - margin ? 2 : 1
          counts[3 * (k * shifts.length + s) + is]++
          if (s) continue
          view[(['clear', 'surface', 'hidden'] as const)[is]]++
          if (is === 1 && tints) {
            const own = seen.rgba.subarray(4 * i, 4 * i + 3)
            found[g].tinted++
            if (chromaGap(own, tints[k]) < settings.colour && lightRatio(own, tints[k]) < settings.light)
              found[g].alike++
          }
          if (is) {
            const owner = inventory.whose(unproject(f, x, y, z))
            hits.set(owner, (hits.get(owner) ?? 0) + 1)
          }
        }
      if (view.clear + view.surface + view.hidden) views.push(view)
    }
  }
  return found
}

function stateIn({ counts, shifts }: Tally, k: number, s: number): State {
  const at = 3 * (k * shifts + s)
  const [clear, surface, hidden] = [counts[at], counts[at + 1], counts[at + 2]]
  if (clear + surface === 0) return hidden ? 'hidden' : 'unseen'
  return surface > clear / 2 ? 'filled' : 'empty'
}

const share = (tally: Tally, s: number) => {
  const found = { empty: 0, filled: 0, hidden: 0, unseen: 0 }
  for (let k = 0; k < tally.points.length; k++) found[stateIn(tally, k, s)]++
  return found
}

type Judged = { place: Place; nearly: boolean; kept: number }

export function placeIn(tally: Tally): Judged {
  const all = tally.points.length
  const { empty, filled, hidden, unseen } = share(tally, 0)
  const gone = (e: number, f: number) => e >= settings.empty * all && f <= settings.stray * (e + f)
  const clear = (s: number) => {
    const at = share(tally, s)
    return gone(at.empty, at.filled)
  }
  const reached = empty + filled
  const kept = reached >= settings.reached * all && reached ? filled / reached : 0
  if (all && gone(empty, filled)) {
    const sure = Array.from({ length: tally.shifts }, (_, s) => s).every(clear)
    return { place: sure ? 'empty' : 'unclear', nearly: !sure, kept }
  }
  if (reached < settings.reached * all)
    return { place: hidden >= unseen ? 'hidden' : 'outside', nearly: false, kept }
  return { place: filled >= settings.filled * reached ? 'filled' : 'unclear', nearly: false, kept }
}

export function shiftsFor(within: number): XYZ[] {
  const out: XYZ[] = [
    [0, 0, 0],
    [0, settings.upright, 0],
    [0, -settings.upright, 0],
  ]
  const rings = Math.max(1, Math.ceil(within / settings.least - 1e-6))
  for (let ring = 1; ring <= rings; ring++) {
    const radius = (within * ring) / rings
    const around = 4 * ring + 2
    for (let n = 0; n < around; n++) {
      const a = (2 * Math.PI * n) / around
      out.push([radius * Math.cos(a), 0, radius * Math.sin(a)])
    }
  }
  return out
}

export function holds({ base, width, height, depth, yawDegrees }: Placed, p: ArrayLike<number>, margin = 0) {
  const a = (yawDegrees * Math.PI) / 180
  const [dx, dz] = [p[0] - base[0], p[2] - base[2]]
  return (
    Math.abs(dx * Math.cos(a) - dz * Math.sin(a)) <= width / 2 + margin &&
    Math.abs(dx * Math.sin(a) + dz * Math.cos(a)) <= depth / 2 + margin &&
    p[1] >= base[1] - margin &&
    p[1] <= base[1] + height + margin
  )
}

const pointsOf = ({ cloud }: Named, ids: number[]) =>
  ids.map((i): XYZ => [cloud.positions[3 * i], cloud.positions[3 * i + 1], cloud.positions[3 * i + 2]])

function samplesOf(inventory: Named, { points, box }: Thing, without?: (p: XYZ) => boolean) {
  const all = pointsOf(inventory, evenly(points, 4 * settings.samples))
  const above = box.height > settings.tall ? all.filter((p) => p[1] > box.base[1] + settings.skirt) : all
  const body = above.length >= 12 ? above : all
  return {
    points: evenly(without ? body.filter((p) => !without(p)) : body, settings.samples),
    of: body.length,
  }
}

export type Relation = {
  toEarlier: (p: XYZ) => XYZ
  toLater: (p: XYZ) => XYZ
  within: (later: XYZ) => number
  known: boolean
  confirmed: boolean
  lift: number
}

function relationOf(before: Side, after: Side, join: Join): Relation {
  const back = invert(join.toEarlier)
  const levels = after.inventory.plan.floors
  const lifts = before.inventory.plan.floors.flatMap((f) =>
    levels.map((g) => {
      const at = move(back, [0, f.height, 0])[1]
      return { off: g.height - at, weight: Math.min(f.seenSquareMetres, g.seenSquareMetres) }
    }),
  )
  const near = lifts
    .filter(({ off }) => Math.abs(off) <= settings.floors)
    .sort((a, b) => b.weight - a.weight)[0]
  const lift = near?.off ?? 0
  const doubt = join.within([0, 0, 0])
  return {
    toEarlier: ([x, y, z]) => move(join.toEarlier, [x, y - lift, z]) as XYZ,
    toLater: (p) => {
      const [x, y, z] = move(back, p)
      return [x, y + lift, z]
    },
    within: (p) => Math.max(settings.least, join.within(p) ?? settings.assumed),
    known: doubt !== null,
    confirmed: false,
    lift,
  }
}

export type Status = 'moved' | 'gone' | 'new' | 'same' | 'not seen' | 'unsure'
export type Photograph = { frame: number; box: [number, number, number, number] }
export type Pair = { of: 'old place' | 'new place'; earlier?: Photograph; later?: Photograph }
export type Change = {
  status: Status
  earlier: number[]
  later: number[]
  oldPlace?: Place
  newPlace?: Place
  notSeenIn?: 'earlier' | 'later'
  metres?: number
  hiddenBy?: string
  maybe?: string
  why: string
  photographs?: Pair[]
}
export type WallChange = {
  status: Status
  wall: string
  in: 'earlier' | 'later'
  opening?: string
  is?: 'open now' | 'closed now'
  from: Flat
  to: Flat
  metres: number
  seenAgainMetres?: number
  by?: number
  why: string
}
export type Compared = Awaited<ReturnType<typeof compare>>

const apart = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

function groupsIn(nodes: string[], links: [string, string][]) {
  const root = new Map(nodes.map((n) => [n, n]))
  const find = (n: string): string => {
    const up = root.get(n) as string
    return up === n ? n : find(up)
  }
  for (const [a, b] of links) root.set(find(a), find(b))
  const groups = new Map<string, string[]>()
  for (const n of nodes) groups.set(find(n), [...(groups.get(find(n)) ?? []), n])
  return [...groups.values()]
}

const side = (group: string[], key: 'a' | 'b') =>
  group.flatMap((n) => (n[0] === key ? [Number(n.slice(1))] : []))

const alikeInSize = (a: Thing, b: Thing) => {
  const sides = ({ box }: Thing) => [...[box.width, box.depth].sort((x, y) => x - y), box.height]
  const [p, q] = [sides(a), sides(b)]
  return p.every((v, i) => Math.abs(v - q[i]) <= 0.05 + 0.15 * Math.max(v, q[i]))
}

export function brief({ things, names }: Named, k: number, later = false) {
  const { id, kind, colours } = things[k]
  const looks = `the ${colours[0]?.name ?? 'grey'} ${kind === 'table' || kind === 'seat' ? kind : 'thing'}`
  return names.get(id)?.name ?? `${looks} (${later ? 'later ' : ''}${id})`
}

function hiderIn(tally: Tally, { inventory }: Side) {
  const [best] = [...tally.hits].filter(([k]) => k !== -1).sort((a, b) => b[1] - a[1])
  if (!best) return undefined
  return best[0] < 0 ? 'a wall, a door or the floor' : brief(inventory, best[0], true)
}

async function compareThings(before: Side, after: Side, relation: Relation) {
  const [old, now] = [before.inventory, after.inventory]
  const { toEarlier, toLater, within } = relation
  const { matches, missing } = await matched(
    before,
    after,
    (p) => ({ at: toEarlier(p), uncertaintyMetres: within(p) }),
    (p) => ({ at: toLater(p), uncertaintyMetres: within(toLater(p)) }),
  )
  const indexIn = ({ things }: Named) => new Map(things.map((t, k) => [t.id, k]))
  const [a, b] = [indexIn(old), indexIn(now)]
  const changes: Change[] = []
  const offOf = (k: number, n: number) =>
    apart(centreOf(old.things[k].box), toEarlier(centreOf(now.things[n].box)))
  const loose: Match[] = []
  const settled = new Set<string>()
  const same = (k: number, n: number, why: string) => {
    changes.push({ status: 'same', earlier: [k], later: [n], metres: offOf(k, n), why })
    settled.add(`a${k}`).add(`b${n}`)
  }
  const candidatesOf = (m: Match) =>
    m.earlier ? [m.earlier] : m.alternatives.filter((x) => !x.against).map((x) => x.id)
  for (const m of matches) {
    const n = b.get(m.later) as number
    const [only, ...others] = candidatesOf(m)
    const k = only === undefined ? undefined : a.get(only)
    if (m.status === 'same' && k !== undefined && offOf(k, n) <= settings.partly) {
      same(k, n, 'It stands where it stood, with a size and colour that fit.')
      continue
    }
    const like = m.alternatives.find((x) => x.id === only)
    const alike = m.earlier !== null || (like?.size !== 'different' && like?.colour === 'alike')
    const rivals = matches.filter((x) => x !== m && only !== undefined && candidatesOf(x).includes(only))
    const spare = Math.max(settings.movedAtLeast, 2 * within(centreOf(now.things[n].box)))
    if (k !== undefined && !others.length && !rivals.length && alike && offOf(k, n) <= spare) {
      same(
        k,
        n,
        `It is ${Math.round(100 * offOf(k, n))} cm from where it stood, which is within what the join and the scans may be off.`,
      )
      continue
    }
    loose.push(m)
  }
  const links = loose.flatMap((m) =>
    candidatesOf(m).map((id): [string, string] => [`a${a.get(id)}`, `b${b.get(m.later)}`]),
  )
  const earlierLoose = missing.map((m) => a.get(m.earlier) as number).filter((k) => !settled.has(`a${k}`))
  for (const [node] of links) {
    const k = Number(node.slice(1))
    if (!settled.has(node) && !earlierLoose.includes(k)) earlierLoose.push(k)
  }
  for (const m of loose)
    if (m.earlier) {
      const k = a.get(m.earlier) as number
      if (!earlierLoose.includes(k)) earlierLoose.push(k)
    }
  const laterLoose = loose.map((m) => b.get(m.later) as number)
  const stillThere = async (own: Named, other: Side, list: number[], into: (p: XYZ) => XYZ) => {
    const groups = list.map((k) => {
      const ids = evenly(own.things[k].points, settings.samples)
      return {
        points: pointsOf(own, ids).map(into),
        shifts: [0, settings.upright, -settings.upright].map((y): XYZ => [0, y, 0]),
        tints: ids.map((i) => [...own.cloud.colors.subarray(3 * i, 3 * i + 3)] as Colour),
      }
    })
    const tallies = await probe(other, groups)
    return new Map(
      list.map((k, i) => {
        const [kept, seen] = [0, 1, 2]
          .map((s) => share(tallies[i], s))
          .map(({ empty, filled }): [number, number] => [filled / (empty + filled || 1), empty + filled])
          .sort((p, q) => q[0] - p[0])[0]
        const { alike, tinted } = tallies[i]
        const stands = seen >= settings.reached * groups[i].points.length && kept >= settings.kept
        const colour = tinted ? alike / tinted : 0
        return [
          k,
          { still: stands && colour >= settings.alike, other: stands && colour < 1 - settings.alike },
        ]
      }),
    )
  }
  const [stillOld, stillNew] = [
    await stillThere(old, after, earlierLoose, toLater),
    await stillThere(now, before, laterLoose, toEarlier),
  ]
  for (const k of [...earlierLoose]) {
    if (!stillOld.get(k)?.still) continue
    const box = old.things[k].box
    const found = laterLoose.filter((n) => {
      if (settled.has(`b${n}`) || !stillNew.get(n)?.still) return false
      return (
        holds(now.things[n].box, toLater(centreOf(box)), 0.05) ||
        holds(box, toEarlier(centreOf(now.things[n].box)), 0.05)
      )
    })
    changes.push({
      status: 'same',
      earlier: [k],
      later: found,
      ...(found.length === 1 ? { metres: offOf(k, found[0]) } : {}),
      why: 'What the later recording saw at its place has the same shape and colour.',
    })
    settled.add(`a${k}`)
    for (const n of found) settled.add(`b${n}`)
  }
  for (const n of laterLoose)
    if (stillNew.get(n)?.still && !settled.has(`b${n}`)) {
      changes.push({
        status: 'same',
        earlier: [],
        later: [n],
        why: 'The earlier recording saw the same shape and colour here.',
      })
      settled.add(`b${n}`)
    }
  const open = (node: string) => !settled.has(node)
  earlierLoose.splice(0, earlierLoose.length, ...earlierLoose.filter((k) => open(`a${k}`)))
  laterLoose.splice(0, laterLoose.length, ...laterLoose.filter((n) => open(`b${n}`)))
  links.splice(0, links.length, ...links.filter(([p, q]) => open(p) && open(q)))
  const only = (list: [string, string][], node: string, at: 0 | 1) => {
    const found = list.filter((l) => l[at] === node)
    return found.length === 1 ? Number(found[0][1 - at].slice(1)) : undefined
  }
  const oldSamples = earlierLoose.map((k) => {
    const n = only(links, `a${k}`, 0)
    return samplesOf(
      old,
      old.things[k],
      n === undefined ? undefined : (p) => holds(now.things[n].box, toLater(p), 0.05),
    )
  })
  const newSamples = laterLoose.map((n) => {
    const k = only(links, `b${n}`, 1)
    return samplesOf(
      now,
      now.things[n],
      k === undefined ? undefined : (p) => holds(old.things[k].box, toEarlier(p), 0.05),
    )
  })
  const still: XYZ[] = [[0, 0, 0]]
  const [inLater, ownOld, inEarlier, ownNew] = [
    await probe(
      after,
      oldSamples.map(({ points }) => {
        const placed = points.map(toLater)
        return {
          points: placed,
          shifts: placed.length ? shiftsFor(Math.min(settings.loosest, within(placed[0]))) : still,
        }
      }),
    ),
    await probe(
      before,
      oldSamples.map(({ points }) => ({ points, shifts: still })),
    ),
    await probe(
      before,
      newSamples.map(({ points }) => ({
        points: points.map(toEarlier),
        shifts: points.length ? shiftsFor(Math.min(settings.loosest, within(points[0]))) : still,
      })),
    ),
    await probe(
      after,
      newSamples.map(({ points }) => ({ points, shifts: still })),
    ),
  ]
  const judged = (tally: Tally, own: Tally, { points, of }: { points: XYZ[]; of: number }, far: number) => {
    const real = share(own, 0)
    const found = placeIn(tally)
    if (found.place !== 'empty') return { ...found, doubt: null }
    if (points.length < Math.max(8, settings.uncovered * Math.min(of, settings.samples)))
      return { ...found, place: 'filled' as const, doubt: null }
    if (!relation.confirmed)
      return { ...found, place: 'unclear' as const, nearly: true, doubt: 'alone' as const }
    if (far > settings.loosest)
      return { ...found, place: 'unclear' as const, nearly: true, doubt: 'loose' as const }
    if (real.filled < settings.own * (real.filled + real.empty))
      return { ...found, place: 'unclear' as const, nearly: true, doubt: 'faint' as const }
    return { ...found, doubt: null }
  }
  const oldPlaces = new Map(
    earlierLoose.map((k, i) => [
      k,
      {
        tally: inLater[i],
        ...judged(inLater[i], ownOld[i], oldSamples[i], within(toLater(centreOf(old.things[k].box)))),
      },
    ]),
  )
  const newPlaces = new Map(
    laterLoose.map((n, i) => [
      n,
      {
        tally: inEarlier[i],
        ...judged(inEarlier[i], ownNew[i], newSamples[i], within(centreOf(now.things[n].box))),
      },
    ]),
  )
  const overlaps = earlierLoose.flatMap((k) =>
    laterLoose.flatMap((n): [string, string][] => {
      if (links.some(([p, q]) => p === `a${k}` && q === `b${n}`)) return []
      const [was, is] = [old.things[k].box, now.things[n].box]
      const inside =
        holds(is, toLater(centreOf(old.things[k].box)), 0.05) ||
        holds(was, toEarlier(centreOf(now.things[n].box)), 0.05)
      const both = oldPlaces.get(k)?.place !== 'empty' && newPlaces.get(n)?.place !== 'empty'
      return inside && both ? [[`a${k}`, `b${n}`]] : []
    }),
  )
  const nodes = [...earlierLoose.map((k) => `a${k}`), ...laterLoose.map((n) => `b${n}`)]
  const linked = links.filter(([p, q]) => nodes.includes(p) && nodes.includes(q))
  const flatWords =
    'Its place may be empty now, but it is too flat, or the join too rough there, for the depth to settle it. Compare the photographs.'
  const doubtWords = {
    alone:
      'Its place looks empty now, but too little that both recordings saw agrees with how they were joined to be sure it is the same place.',
    loose:
      'Its place looks empty now, but the join between the recordings is too uncertain to be sure it is the same place.',
    faint:
      'Its place looks empty now, but the earlier recording itself saw through part of it, so it may never have been a solid thing.',
  }
  const lost = (k: number): Change => {
    const { place, nearly, doubt, tally } = oldPlaces.get(k) as NonNullable<ReturnType<typeof oldPlaces.get>>
    const base = { earlier: [k], later: [], oldPlace: place }
    if (place === 'empty')
      return {
        ...base,
        status: 'gone',
        why: 'The later recording looked straight through the place where it stood.',
      }
    if (place === 'hidden') {
      const hiddenBy = hiderIn(tally, after)
      return {
        ...base,
        status: 'not seen',
        notSeenIn: 'later',
        ...(hiddenBy ? { hiddenBy } : {}),
        why: `${hiddenBy ? `${hiddenBy[0].toUpperCase()}${hiddenBy.slice(1)}` : 'Something'} was in front of its place whenever the later recording looked that way. It may still be there.`,
      }
    }
    if (place === 'outside')
      return {
        ...base,
        status: 'not seen',
        notSeenIn: 'later',
        why: 'The later recording did not look at its place. It may still be there.',
      }
    return {
      ...base,
      status: 'unsure',
      why:
        place === 'filled'
          ? stillOld.get(k)?.other
            ? 'A surface is at its place, but its colour is another. A flat thing there may be gone or swapped, or the light changed.'
            : 'Something still stands at its place, but the later recording saw too little of it to say it is the same thing.'
          : doubt
            ? doubtWords[doubt]
            : nearly
              ? flatWords
              : 'The later recording saw only part of its place, and that part does not settle it.',
    }
  }
  const come = (n: number): Change => {
    const { place, nearly, doubt } = newPlaces.get(n) as NonNullable<ReturnType<typeof newPlaces.get>>
    const base = { earlier: [], later: [n], newPlace: place }
    if (place === 'empty')
      return {
        ...base,
        status: 'new',
        why: 'The earlier recording looked straight through the place where it stands now.',
      }
    if (place === 'hidden' || place === 'outside')
      return {
        ...base,
        status: 'not seen',
        notSeenIn: 'earlier',
        why: `The earlier recording ${place === 'hidden' ? 'had something in front of' : 'did not look at'} this place, so it may have been there already.`,
      }
    return {
      ...base,
      status: 'unsure',
      why:
        place === 'filled'
          ? stillNew.get(n)?.other
            ? 'A surface was here before, but its colour was another. A flat thing here may be new or swapped, or the light changed.'
            : 'Something stood here before as well, but Kumo could not tell that it is the same thing.'
          : doubt === 'alone'
            ? 'This place looks empty before, but too little that both recordings saw agrees with how they were joined to be sure.'
            : nearly || doubt
              ? 'This place may have been empty before, but the depth does not settle it. Compare the photographs.'
              : 'The earlier recording saw only part of this place, so it may have been there already.',
    }
  }
  for (const group of groupsIn(nodes, linked)) {
    const [ks, ns] = [side(group, 'a'), side(group, 'b')]
    if (!ns.length || !ks.length) {
      changes.push(...ks.map(lost), ...ns.map(come))
      continue
    }
    const [k, n] = [ks[0], ns[0]]
    const metres = offOf(k, n)
    const [was, is] = [oldPlaces.get(k)?.place, newPlaces.get(n)?.place]
    const match = loose.find((m) => m.later === now.things[n].id) as Match
    const pair = match.alternatives.find((x) => x.id === old.things[k].id)
    const fits =
      (match.earlier !== null || (pair?.size === 'same' && pair.colour === 'alike')) &&
      alikeInSize(old.things[k], now.things[n])
    if (ks.length === 1 && ns.length === 1 && fits && was === 'empty' && is === 'empty') {
      changes.push({
        status: 'moved',
        earlier: ks,
        later: ns,
        oldPlace: was,
        newPlace: is,
        metres,
        why: 'Its old place was seen empty later, its new place was seen empty before, and only this thing has its size and colour. An identical one swapped in would look the same.',
      })
      continue
    }
    if (
      ks.length === 1 &&
      ns.length === 1 &&
      !fits &&
      metres > settings.movedAtLeast &&
      was === 'empty' &&
      is === 'empty'
    ) {
      changes.push(lost(k), come(n))
      continue
    }
    const [a0, b0] = [old.things[k].box, now.things[n].box]
    const inside = holds(b0, toLater(centreOf(a0)), 0.05) || holds(a0, toEarlier(centreOf(b0)), 0.05)
    const looks = match.earlier !== null || (pair?.size !== 'different' && pair?.colour === 'alike')
    const kept = Math.max(oldPlaces.get(k)?.kept ?? 0, newPlaces.get(n)?.kept ?? 0)
    if (ks.length === 1 && ns.length === 1 && inside && looks && kept >= settings.kept) {
      changes.push({
        status: 'same',
        earlier: ks,
        later: ns,
        metres,
        why: 'What was seen of it before is still there. One of the recordings saw more of it than the other.',
      })
      continue
    }
    const oldState = ks.map((k) => oldPlaces.get(k)?.place)
    const newState = ns.map((n) => newPlaces.get(n)?.place)
    const settledOld = oldState.every((s) => s === oldState[0]) ? oldState[0] : undefined
    const settledNew = newState.every((s) => s === newState[0]) ? newState[0] : undefined
    const words: Record<Place, string> = {
      empty: 'was seen empty later',
      filled: 'still has something in it',
      hidden: 'was hidden later',
      outside: 'was not looked at later',
      unclear: 'was seen too poorly later to tell',
    }
    const newWords: Record<Place, string> = {
      empty: 'was seen empty before',
      filled: 'had something in it before',
      hidden: 'was hidden before',
      outside: 'was not looked at before',
      unclear: 'was seen too poorly before to tell',
    }
    const here =
      ks.length === 1 &&
      ns.length === 1 &&
      metres <= settings.movedAtLeast + within(centreOf(now.things[n].box))
    changes.push({
      status: 'unsure',
      earlier: ks,
      later: ns,
      ...(settledOld ? { oldPlace: settledOld } : {}),
      ...(settledNew ? { newPlace: settledNew } : {}),
      ...(ks.length === 1 && ns.length === 1 ? { metres } : {}),
      why: here
        ? 'Something of about this size stands at the same place, but its colour or part of its size differs. It may have been swapped, or the light changed.'
        : ks.length === 1 && ns.length === 1
          ? `They look alike, but the old place ${words[was as Place]} and the new place ${newWords[is as Place]}, so this may be one thing that moved or two things.`
          : 'More than one of these fit each other, so Kumo cannot say which is which.',
    })
  }
  const unsettled = (c: Change, place?: Place) => c.status === 'unsure' && place === 'unclear'
  const [left, arrived] = [
    changes.filter((c) => c.status === 'gone' || (!c.later.length && unsettled(c, c.oldPlace))),
    changes.filter((c) => c.status === 'new' || (!c.earlier.length && unsettled(c, c.newPlace))),
  ]
  for (const c of left) {
    const fits = arrived.filter((d) => alikeInSize(old.things[c.earlier[0]], now.things[d.later[0]]))
    const [d] = fits
    if (
      fits.length !== 1 ||
      left.filter((e) => alikeInSize(old.things[e.earlier[0]], now.things[d.later[0]])).length !== 1
    )
      continue
    c.maybe = now.things[d.later[0]].id
    d.maybe = old.things[c.earlier[0]].id
  }
  const pairs = groupsIn(
    changes.map((_, i) => `${i}`),
    overlaps.flatMap(([p, q]): [string, string][] => {
      const [i, j] = [
        changes.findIndex((c) => c.status === 'unsure' && c.earlier.includes(Number(p.slice(1)))),
        changes.findIndex((c) => c.status === 'unsure' && c.later.includes(Number(q.slice(1)))),
      ]
      return i >= 0 && j >= 0 && i !== j ? [[`${i}`, `${j}`]] : []
    }),
  )
  const joined = pairs.map((group): Change => {
    const all = group.map((i) => changes[Number(i)])
    if (all.length === 1) return all[0]
    return {
      status: 'unsure',
      earlier: all.flatMap((c) => c.earlier),
      later: all.flatMap((c) => c.later),
      oldPlace: 'filled',
      newPlace: 'filled',
      why: 'Something stands here in both recordings, but it was told apart differently in each. Kumo cannot say whether it changed.',
    }
  })
  return { changes: joined, oldPlaces, newPlaces }
}

type WallOf = Named['plan']['walls'][number]

async function compareWalls(before: Side, after: Side, { toLater, toEarlier, within, confirmed }: Relation) {
  const floorOf = ({ inventory: { plan } }: Side) => plan.heights.floor ?? plan.floors[0]?.height ?? null
  const [ground, later] = [floorOf(before), floorOf(after)]
  if (ground === null || later === null) return []
  const flat = ([x, , z]: XYZ): Flat => [x, z]
  const lineOf = (from: Flat, to: Flat) => ({ from, to, long: Math.hypot(to[0] - from[0], to[1] - from[1]) })
  const place = (wall: WallOf, own: 'earlier' | 'later') => {
    const at = (p: Flat): Flat => (own === 'earlier' ? p : flat(toEarlier([p[0], later, p[1]])))
    return { wall, own, ...lineOf(at(wall.from.at), at(wall.to.at)) }
  }
  const first = before.inventory.plan.walls.map((w) => place(w, 'earlier'))
  const besides = after.inventory.plan.walls.map((w) => place(w, 'later'))
  const beside = (a: (typeof first)[number], p: Flat) => {
    const u = [(a.to[0] - a.from[0]) / a.long, (a.to[1] - a.from[1]) / a.long]
    const [x, z] = [p[0] - a.from[0], p[1] - a.from[1]]
    const along = x * u[0] + z * u[1]
    return Math.abs(x * u[1] - z * u[0]) < settings.sameWall && along > -0.1 && along < a.long + 0.1
  }
  const lines = [...first, ...besides].filter(({ long }) => long > settings.opening)
  const strips = lines.map((line) => {
    const { from, to, long, wall, own } = line
    const count = Math.max(1, Math.round(long / settings.column))
    const u: Flat = [(to[0] - from[0]) / long, (to[1] - from[1]) / long]
    const [low, high] = [
      Math.max(settings.wallHeights[0], wall.seenHeights?.[0] ?? 0),
      Math.min(settings.wallHeights[1], wall.seenHeights?.[1] ?? settings.wallHeights[1]),
    ]
    const heights = Array.from(
      { length: Math.max(0, Math.floor((high - low) / settings.heightStep) + 1) },
      (_, i) => low + i * settings.heightStep,
    )
    const columns = Array.from({ length: count }, (_, i): Flat => {
      const t = ((i + 0.5) * long) / count
      return [from[0] + u[0] * t, from[1] + u[1] * t]
    }).map((at) => ({ at, skip: own === 'later' && first.some((w) => w.long && beside(w, at)) }))
    const points = columns.flatMap(({ at }) => heights.map((h): XYZ => [at[0], ground + h, at[1]]))
    const reach = Math.max(settings.deep, within(toLater([from[0], ground, from[1]])))
    const steps = Math.ceil(reach / settings.least)
    const shifts = Array.from({ length: 2 * steps + 1 }, (_, i) => (i % 2 ? 1 : -1) * Math.ceil(i / 2)).map(
      (n): XYZ => {
        const d = (n * reach) / steps + 0
        return [-u[1] * d, 0, u[0] * d]
      },
    )
    return { line, columns, heights, points, shifts, step: long / count }
  })
  const turned = (shift: XYZ, p: XYZ) => {
    const [a, b] = [toLater(p), toLater([p[0] + shift[0], p[1], p[2] + shift[2]])]
    return [b[0] - a[0], 0, b[2] - a[2]] as XYZ
  }
  const was = await probe(
    before,
    strips.map(({ points, shifts }) => ({ points, shifts })),
  )
  const is = await probe(
    after,
    strips.map(({ points, shifts }) => ({
      points: points.map(toLater),
      shifts: points.length ? shifts.map((s) => turned(s, points[0])) : shifts,
    })),
  )
  const found: WallChange[] = []
  const columnStates: ('filled' | 'empty' | null)[][][] = []
  for (const [i, { line, columns, heights, step }] of strips.entries()) {
    const known = (tally: Tally, c: number): 'filled' | 'empty' | null => {
      let [filled, empty] = [0, 0]
      for (let h = 0; h < heights.length; h++) {
        const states = Array.from({ length: tally.shifts }, (_, s) =>
          stateIn(tally, c * heights.length + h, s),
        )
        if (states.includes('filled')) filled++
        else if (states.filter((s) => s === 'empty').length >= states.length / 2) empty++
      }
      if (filled + empty < Math.min(3, heights.length)) return null
      if (filled >= 0.6 * (filled + empty)) return 'filled'
      return empty >= 0.7 * (filled + empty) ? 'empty' : null
    }
    const states = columns.map(({ skip }, c) => (skip ? [null, null] : [known(was[i], c), known(is[i], c)]))
    columnStates.push(states)
    const kinds = states.map(([a, b]) =>
      a === 'filled' && b === 'empty' ? 'open now' : a === 'empty' && b === 'filled' ? 'closed now' : null,
    )
    const { wall, own, long } = line
    const end = (c: number): Flat => {
      const t = (c * step) / long
      return [line.from[0] + (line.to[0] - line.from[0]) * t, line.from[1] + (line.to[1] - line.from[1]) * t]
    }
    const base = { wall: wall.id, in: own }
    let covered = 0
    for (const kind of ['open now', 'closed now'] as const)
      for (let c = 0; c < kinds.length; c++) {
        if (kinds[c] !== kind) continue
        let last = c
        for (let next = c + 1; next <= last + settings.blind && next < kinds.length; next++) {
          if (kinds[next] === kind) last = next
          else if (states[next][0] && states[next][0] === states[next][1] && next > last + 1) break
        }
        const metres = (last - c + 1) * step
        if (confirmed && metres >= settings.opening) {
          covered += metres
          const middle = end((c + last + 1) / 2)
          const opening = [
            ...before.inventory.plan.openings.map((o) => ({
              id: o.id,
              in: 'earlier',
              from: o.from,
              to: o.to,
            })),
          ].find((o) => {
            const l = lineOf(o.from, o.to)
            return l.long > 0 && beside({ ...line, ...l }, middle)
          })
          const whole = metres > 0.8 * long
          found.push({
            ...base,
            status: kind === 'open now' ? 'gone' : 'new',
            ...(opening ? { opening: opening.id } : {}),
            is: kind,
            from: end(c),
            to: end(last + 1),
            metres,
            why:
              kind === 'open now'
                ? `${whole ? 'This wall' : 'A door or a piece of wall'} stood here, and the later recording looked straight through.`
                : 'The earlier recording looked straight through here, and now a door, a wall or something else fills it.',
          })
        }
        c = last
      }
    if (own === 'later' || covered) continue
    const solid = states.filter(([a]) => a === 'filled').length * step
    const again = states.filter(([a, b]) => a === 'filled' && b === 'filled').length * step
    const enough = solid > 0 && again >= 0.5 * solid
    found.push({
      ...base,
      status: enough ? 'same' : 'not seen',
      from: line.from,
      to: line.to,
      metres: long,
      seenAgainMetres: again,
      why: enough
        ? `${again.toFixed(1)} m of the ${solid.toFixed(1)} m of it that was seen before was seen again.`
        : `Only ${again.toFixed(1)} m of the ${solid.toFixed(1)} m of it that was seen before was seen again.`,
    })
  }
  const middleOf = ({ from, to }: WallChange): Flat => [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
  const faces = found.filter((f, i) =>
    found.slice(0, i).some((g) => {
      const [p, q] = [middleOf(f), middleOf(g)]
      return !!f.is && f.is === g.is && Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.35
    }),
  )
  for (const face of faces) found.splice(found.indexOf(face), 1)
  for (const opening of before.inventory.plan.openings) {
    const own = lineOf(opening.from, opening.to)
    const middle: Flat = [(opening.from[0] + opening.to[0]) / 2, (opening.from[1] + opening.to[1]) / 2]
    if (found.some((f) => f.is && Math.hypot(middleOf(f)[0] - middle[0], middleOf(f)[1] - middle[1]) < 0.35))
      continue
    const i = strips.findIndex(({ line }) => line.own === 'earlier' && line.wall.id === opening.wall)
    if (i < 0) continue
    const { columns, line } = strips[i]
    const inside = columns.flatMap(({ at }, c) => (own.long && beside({ ...line, ...own }, at) ? [c] : []))
    const looked = inside.filter(
      (c) => columnStates[i][c][0] && columnStates[i][c][0] === columnStates[i][c][1],
    ).length
    const enough = inside.length > 0 && looked >= 0.5 * inside.length
    found.push({
      status: enough ? 'same' : 'not seen',
      wall: opening.wall,
      in: 'earlier',
      opening: opening.id,
      from: opening.from,
      to: opening.to,
      metres: own.long,
      why: enough
        ? 'It was looked at again and shows no change.'
        : 'The later recording did not look at it well enough to say.',
    })
  }
  return found
}

export type Coverage = { grid: Grid; before: number; again: number; later: number }

function coverageOf(before: Side, after: Side, { toLater }: Relation): Coverage {
  const [old, now] = [before.inventory.plan, after.inventory.plan]
  const state = new Uint8Array(old.grid.state)
  const ground = old.heights.floor ?? 0
  const seen = (s: number) => s === cellState.floor || s === cellState.covered
  const cell = Math.abs(cellCentre(old.grid, 1)[0] - cellCentre(old.grid, 0)[0])
  let [all, again] = [0, 0]
  for (let k = 0; k < state.length; k++) {
    if (!seen(state[k])) {
      if (state[k] === cellState.beyond) state[k] = cellState.unknown
      continue
    }
    all++
    const [x, z] = cellCentre(old.grid, k)
    const [u, , v] = toLater([x, ground, z])
    const i = Math.floor((u - now.grid.x) / cell),
      j = Math.floor((v - now.grid.z) / cell)
    const on =
      i >= 0 &&
      j >= 0 &&
      i < now.grid.columns &&
      j < now.grid.rows &&
      seen(now.grid.state[j * now.grid.columns + i])
    if (on) again++
    else state[k] = cellState.unseen
  }
  const later = now.grid.state.filter(seen).length
  return {
    grid: { ...old.grid, state },
    before: all * cell * cell,
    again: again * cell * cell,
    later: later * cell * cell,
  }
}

function boxIn({ scan }: Side, frame: number, points: XYZ[]) {
  const f = scan.frames[frame]
  const at = points.flatMap((p) => {
    const q = depthPixel(f, p)
    return q && q.x >= 0 && q.y >= 0 && q.x < f.width && q.y < f.height ? [q] : []
  })
  if (at.length < 3) return null
  const [x, y] = [at.map((q) => q.x), at.map((q) => q.y)]
  return regionOf(scan, frame, [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)])
}

async function pairsFor(before: Side, after: Side, relation: Relation, changes: Change[]) {
  const { toEarlier, toLater } = relation
  const jobs = changes.flatMap((change) => {
    if (change.status === 'same') return []
    const [k, n] = [change.earlier[0], change.later[0]]
    const old = k === undefined ? [] : samplesOf(before.inventory, before.inventory.things[k]).points
    const now =
      n === undefined ? [] : samplesOf(after.inventory, after.inventory.things[n]).points.map(toEarlier)
    return [
      ...(old.length
        ? [
            {
              change,
              of: 'old place' as const,
              points: old,
              hidden: [0, change.oldPlace === 'hidden' ? 1 : 0.2],
            },
          ]
        : []),
      ...(now.length
        ? [
            {
              change,
              of: 'new place' as const,
              points: now,
              hidden: [change.newPlace === 'hidden' ? 1 : 0.2, 0],
            },
          ]
        : []),
    ]
  })
  const still: XYZ[] = [[0, 0, 0]]
  const was = await probe(
    before,
    jobs.map(({ points }) => ({ points, shifts: still })),
  )
  const is = await probe(
    after,
    jobs.map(({ points }) => ({ points: points.map(toLater), shifts: still })),
  )
  const viewer = ({ scan }: Side, frame: number, into: (p: XYZ) => XYZ) => {
    const m = scan.frames[frame].pose
    const eye = into([m[12], m[13], m[14]])
    const tip = into([m[12] - m[8], m[13] - m[9], m[14] - m[10]])
    return { eye, way: tip.map((v, i) => v - eye[i]) }
  }
  for (const [i, { change, of, points, hidden }] of jobs.entries()) {
    const best = ({ views }: Tally, own: number) => {
      const worth = (v: View) => v.surface + (own ? v.clear + own * v.hidden : 0)
      const most = Math.max(1, ...views.map(worth))
      const ranked = [...views].sort((p, q) => worth(q) - worth(p)).slice(0, settings.pair)
      const clear = ranked.filter((v) => worth(v) >= most / 2)
      return (clear.length ? clear : ranked).map((v) => ({ frame: v.frame, worth: worth(v) / most }))
    }
    const [first, second] = [best(was[i], hidden[0]), best(is[i], hidden[1])]
    let chosen = { a: first[0]?.frame, b: second[0]?.frame, score: -Infinity }
    for (const p of first)
      for (const q of second) {
        const [a, b] = [viewer(before, p.frame, (x) => x), viewer(after, q.frame, toEarlier)]
        const turn = Math.acos(
          Math.min(
            1,
            Math.max(
              -1,
              a.way.reduce((sum, v, k) => sum + v * b.way[k], 0),
            ),
          ),
        )
        const score = p.worth + q.worth - apart(a.eye, b.eye) / 2 - turn / 1.5
        if (score > chosen.score) chosen = { a: p.frame, b: q.frame, score }
      }
    const shot = (own: Side, frame: number | undefined, at: XYZ[]) => {
      const box = frame === undefined ? null : boxIn(own, frame, at)
      return box && frame !== undefined ? { frame, box } : undefined
    }
    const [earlier, later] = [shot(before, chosen.a, points), shot(after, chosen.b, points.map(toLater))]
    if (!earlier && !later) continue
    change.photographs = [
      ...(change.photographs ?? []),
      { of, ...(earlier ? { earlier } : {}), ...(later ? { later } : {}) },
    ]
  }
}

function requireJoin(before: Side, after: Side, { toEarlier, within }: Relation, how: Join['how']) {
  const [was, is] = [before.inventory, after.inventory]
  const alike = (a: Thing, b: Thing) =>
    alikeInSize(a, b) &&
    chromaGap(a.colour, b.colour) < settings.colour &&
    lightRatio(a.colour, b.colour) < settings.light
  const pairs = was.things.flatMap((a) => {
    if (a.faint) return []
    const found = is.things.filter((b) => !b.faint && alike(a, b))
    if (found.length !== 1 || was.things.filter((o) => !o.faint && alike(o, found[0])).length !== 1) return []
    const [p, q] = [centreOf(a.box), toEarlier(centreOf(found[0].box))]
    return [[q[0] - p[0], q[2] - p[2]]]
  })
  const flat = (at: Flat) => {
    const p = toEarlier([at[0], after.inventory.plan.heights.floor ?? 0, at[1]])
    return [p[0], p[2]]
  }
  const placed = is.plan.walls.map((w) => ({ from: flat(w.from.at), to: flat(w.to.at) }))
  const walls = was.plan.walls.flatMap((w) => {
    const [from, to] = [w.from.at, w.to.at]
    const long = Math.hypot(to[0] - from[0], to[1] - from[1])
    if (long < 1) return []
    const u = [(to[0] - from[0]) / long, (to[1] - from[1]) / long]
    const near = placed.flatMap(({ from: a, to: b }) => {
      const own = Math.hypot(b[0] - a[0], b[1] - a[1])
      if (own < 1) return []
      const v = [(b[0] - a[0]) / own, (b[1] - a[1]) / own]
      const turn = Math.asin(Math.max(-1, Math.min(1, u[0] * v[1] - u[1] * v[0])))
      if (u[0] * v[0] + u[1] * v[1] < 0.9) return []
      const middle = [(a[0] + b[0]) / 2 - from[0], (a[1] + b[1]) / 2 - from[1]]
      const off = middle[1] * u[0] - middle[0] * u[1]
      const along = middle[0] * u[0] + middle[1] * u[1]
      return Math.abs(off) < 0.7 && along > -0.5 && along < long + 0.5 ? [{ off, turn }] : []
    })
    const [best] = near.sort((p, q) => Math.abs(p.off) - Math.abs(q.off))
    return best ? [{ ...best, n: [-u[1], u[0]] }] : []
  })
  const spare = Math.max(settings.movedAtLeast, 2 * within([0, 0, 0]))
  const votes = ([x, z]: number[]) =>
    pairs.filter((v) => Math.hypot(v[0] - x, v[1] - z) < 0.08).length +
    walls.filter(({ off, n }) => Math.abs(off - x * n[0] - z * n[1]) < 0.06).length
  const still = votes([0, 0])
  const crossing = walls.flatMap((a, i) =>
    walls.slice(i + 1).flatMap((b) => {
      const det = a.n[0] * b.n[1] - a.n[1] * b.n[0]
      return Math.abs(det) > 0.5
        ? [[(a.off * b.n[1] - b.off * a.n[1]) / det, (b.off * a.n[0] - a.off * b.n[0]) / det]]
        : []
    }),
  )
  const best = [...pairs, ...crossing]
    .filter((v) => Math.hypot(...v) > spare)
    .map((v) => ({ metres: Math.hypot(...v), votes: votes(v) }))
    .sort((a, b) => b.votes - a.votes)[0]
  const turns = walls.map((w) => (w.turn * 180) / Math.PI).sort((a, b) => a - b)
  const turned = turns.length >= 3 ? turns[turns.length >> 1] : 0
  const shifted = best && best.votes >= 4 && best.votes >= still + 2
  if (!shifted && Math.abs(turned) < settings.turned) return still >= settings.confirming
  throw new Refusal(
    'join_in_doubt',
    `Walls and things that look the same in both recordings ${shifted ? `are all about ${best.metres.toFixed(2)} m apart` : `are turned by about ${Math.abs(turned).toFixed(0)} degrees`}, so the recordings are joined in the wrong place. Nothing can be called moved or gone until that is right. ${how === 'landmarks' ? 'Pick the landmarks again: some may be on things that moved, or on two things that look alike.' : 'Give landmarks that both recordings show, or correct the mapping with ./kumo places align PLACE RECORDING --to RECORDING --save.'}`,
    'unavailable',
    {
      ...(shifted
        ? { apartMetres: Number(best.metres.toFixed(2)), agreeing: best.votes }
        : { turnedDegrees: Number(turned.toFixed(1)) }),
      agreeingWithJoin: still,
    },
  )
}

const order: Status[] = ['moved', 'gone', 'new', 'unsure', 'not seen', 'same']

export async function compare(before: Side, after: Side, join: Join) {
  if (before.opened.recordingId === after.opened.recordingId)
    throw new Refusal('invalid_argument', 'Give two different recordings to compare.', 'request')
  const relation = relationOf(before, after, join)
  relation.confirmed = requireJoin(before, after, relation, join.how)
  const { changes, oldPlaces } = await compareThings(before, after, relation)
  const walls = await compareWalls(before, after, relation)
  const coverage = coverageOf(before, after, relation)
  changes.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
  await pairsFor(before, after, relation, changes)
  return { before, after, join, relation, changes, walls, coverage, oldPlaces }
}

const words = ['still holds', 'check again', 'no longer holds'] as const
export type Verdict = (typeof words)[number]
export type Kind = 'name' | 'plan' | 'layout' | 'route' | 'size' | 'join' | 'home plan' | 'reading'
export type Standing = {
  kind: Kind
  what: string
  verdict: Verdict
  seenAgain?: 'all' | 'part' | 'none'
  why: string[]
  restsOn: string[]
  reference?: Record<string, unknown>
}
type Layout = ReturnType<typeof geometryOf>
export type Planned = {
  proposal: { id: string; name: string }
  alternative: { id: string; name: string }
  revision: number
  createdAt: string
  geometry: Layout
}
export type Correction = {
  recordingId: string
  was: string
  now: string
  at: string
  from: number[]
  to: number[] | null
}
export type Measured = { what: string; a: XYZ; b: XYZ; reference: Record<string, unknown> }
export type Taken = {
  what: string
  thing?: string
  point?: XYZ
  mapping: string | null
  reference: Record<string, unknown>
}
export type Saved = { planned: Planned[]; sizes: Measured[]; taken: Taken[]; corrections: Correction[] }

function sizeOf({ things }: Named, k: number) {
  const { width, height, depth } = sizesOf(things[k])
  const size = (s: typeof width) => (s.high === null ? Math.floor(100 * s.metres) / 100 : s.metres).toFixed(2)
  const [long, short] = [width, depth].sort((a, b) => b.metres - a.metres)
  const flat = long.high === null || short.high === null ? 'at least ' : ''
  return `${flat}${size(long)} × ${size(short)} m and ${height.high === null ? 'at least ' : ''}${size(height)} m tall`
}

type Reason = { verdict: Verdict; why: string }
const worst = (reasons: Reason[]) => reasons.reduce((n, r) => Math.max(n, words.indexOf(r.verdict)), 0)
const again = (why: string): Reason => ({ verdict: 'check again', why })
const broken = (why: string): Reason => ({ verdict: 'no longer holds', why })
const unvisited = 'Nobody looked at it again, so it is neither confirmed nor broken.'

function thingReason({ before, changes }: Compared, k: number, role: string): Reason | null {
  const change = changes.find((c) => c.earlier.includes(k))
  const what = brief(before.inventory, k)
  if (!change) return again(`${role} ${what}, which was seen too poorly to compare.`)
  if (change.status === 'same') return null
  if (change.status === 'moved')
    return broken(`${role} ${what}, which moved ${(change.metres as number).toFixed(2)} m.`)
  if (change.status === 'gone') return broken(`${role} ${what}, which is gone from its place.`)
  if (change.status === 'unsure' && change.oldPlace === 'empty')
    return broken(`${role} ${what}, which no longer stands where it did.`)
  return again(
    `${role} ${what}, and ${change.status === 'not seen' ? 'the later recording did not see it' : 'Kumo cannot tell whether it changed'}.`,
  )
}

function touchedBy({ before }: Compared, p: XYZ, reach = 0.06) {
  const { things, cloud } = before.inventory
  const found: number[] = []
  for (const [k, { box, points }] of things.entries()) {
    if (!holds(box, p, reach)) continue
    const onTop = Math.abs(p[1] - box.base[1] - box.height) <= reach
    if (onTop || points.some((i) => apart(cloud.positions.subarray(3 * i, 3 * i + 3), p) <= reach))
      found.push(k)
  }
  return found
}

function wallAt({ before, walls }: Compared, p: XYZ) {
  const off = ([x0, z0]: Flat, [x1, z1]: Flat) => {
    const long = (x1 - x0) ** 2 + (z1 - z0) ** 2
    const t = long ? Math.min(1, Math.max(0, ((p[0] - x0) * (x1 - x0) + (p[2] - z0) * (z1 - z0)) / long)) : 0
    return Math.hypot(p[0] - x0 - t * (x1 - x0), p[2] - z0 - t * (z1 - z0))
  }
  const wall = before.inventory.plan.walls.find((w) => off(w.from.at, w.to.at) < 0.08)
  if (!wall) return null
  const gone = walls.find((w) => w.status === 'gone' && off(w.from, w.to) < 0.08)
  return { id: wall.id, gone }
}

function closedAt({ walls }: Compared, p: XYZ): Reason[] {
  const shut = walls.find((w) => {
    if (w.is !== 'closed now') return false
    const [u, v] = [w.to[0] - w.from[0], w.to[1] - w.from[1]]
    const t = Math.min(
      1,
      Math.max(0, ((p[0] - w.from[0]) * u + (p[2] - w.from[1]) * v) / (u * u + v * v || 1)),
    )
    return Math.hypot(p[0] - w.from[0] - t * u, p[2] - w.from[1] - t * v) < 0.12
  })
  return shut ? [broken(`It is in ${shut.opening ?? shut.wall}, which is closed now.`)] : []
}

async function revisit({ before, after, relation }: Compared, groups: XYZ[][]) {
  const lifts: XYZ[] = [
    [0, 0, 0],
    [0, settings.upright, 0],
    [0, -settings.upright, 0],
  ]
  const was = await probe(
    before,
    groups.map((points) => ({ points, shifts: lifts })),
  )
  const is = await probe(
    after,
    groups.map((points) => ({ points: points.map(relation.toLater), shifts: lifts })),
  )
  const any = (tally: Tally, k: number): State => {
    const states = lifts.map((_, s) => stateIn(tally, k, s))
    return (['empty', 'filled', 'hidden', 'unseen'] as const).find((s) => states.includes(s)) as State
  }
  return groups.map((points, g) => points.map((at, k) => ({ at, was: any(was[g], k), is: any(is[g], k) })))
}
async function lostUnder({ before, after, relation }: Compared, groups: XYZ[][]) {
  const still: XYZ[] = [[0, 0, 0]]
  const was = await probe(
    before,
    groups.map((points) => ({ points, shifts: still })),
  )
  const is = await probe(
    after,
    groups.map((points) => ({ points: points.map(relation.toLater), shifts: still })),
  )
  return groups.map((points, g) => {
    const solid = points.flatMap((_, k) => (['filled', 'hidden'].includes(stateIn(was[g], k, 0)) ? [k] : []))
    return { solid: solid.length, lost: solid.filter((k) => stateIn(is[g], k, 0) === 'empty').length }
  })
}

type Visit = Awaited<ReturnType<typeof revisit>>[number]
const reached = (s: State) => s === 'empty' || s === 'filled'

function inTheWay({ after, changes, relation }: Compared, visit: Visit): Reason[] {
  const out: Reason[] = []
  const { things, cloud } = after.inventory
  for (const { status, later, newPlace } of changes) {
    const certain = status === 'new' || status === 'moved'
    if (!certain && !(status === 'unsure' && newPlace === 'empty')) continue
    for (const n of later) {
      const { box, points } = things[n]
      const hit = visit.some(({ at, is }) => {
        const p = relation.toLater(at)
        if (!holds(box, p, 0.03)) return false
        return (
          is !== 'empty' || points.some((i) => apart(cloud.positions.subarray(3 * i, 3 * i + 3), p) < 0.05)
        )
      })
      if (!hit) continue
      const what = brief(after.inventory, n, true).replace(/^./, (c) => c.toUpperCase())
      out.push(
        certain
          ? broken(`${what} stands in its place now.`)
          : again(`${what} seems to stand in its place now.`),
      )
    }
  }
  return out
}

function visitReasons(compared: Compared, visit: Visit, metres?: number) {
  const reasons = inTheWay(compared, visit)
  const seen = visit.filter(({ is }) => reached(is)).length
  const seenAgain: Standing['seenAgain'] = seen === 0 ? 'none' : seen >= 0.9 * visit.length ? 'all' : 'part'
  const filled = visit.filter((v) => v.was === 'empty' && v.is === 'filled').length
  if (!reasons.length && filled >= Math.max(2, 0.05 * visit.length))
    reasons.push(again('Something that Kumo did not list stands where it was free before.'))
  if (seenAgain === 'none') reasons.push(again(unvisited))
  if (seenAgain === 'part')
    reasons.push(
      again(
        metres === undefined
          ? 'Only part of its place was looked at again, so the rest is neither confirmed nor broken.'
          : `${Math.max(0.1, metres * (1 - seen / visit.length)).toFixed(1)} m of its ${metres.toFixed(1)} m was not looked at again, so that part is neither confirmed nor broken.`,
      ),
    )
  return { reasons, seenAgain }
}

function standsOn(compared: Compared, places: XYZ[], role: string, wallOnly = false) {
  const reasons: Reason[] = []
  const restsOn = new Set<string>()
  for (const p of places) {
    const things = wallOnly ? [] : touchedBy(compared, p)
    for (const k of things) {
      const { id } = compared.before.inventory.things[k]
      if (restsOn.has(id)) continue
      restsOn.add(id)
      const reason = thingReason(compared, k, role)
      if (reason) reasons.push(reason)
    }
    const wall = things.length ? null : wallAt(compared, p)
    if (!wall || (restsOn.has(wall.id) && !wall.gone)) continue
    restsOn.add(wall.id)
    if (wall.gone) reasons.push(broken(`${role} ${wall.id}, which is open there now.`))
  }
  return { reasons, restsOn: [...restsOn] }
}

const crosses = (a: Flat, b: Flat, c: Flat, d: Flat) => {
  const turn = (p: Flat, q: Flat, r: Flat) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  return turn(a, b, c) * turn(a, b, d) < 0 && turn(c, d, a) * turn(c, d, b) < 0
}

const unconfirmed = again(
  'Too little that both recordings saw agrees with how they were joined, so nothing here is confirmed or broken.',
)

function verdictOf(reasons: Reason[], fine: string, notes: string[] = []) {
  if (reasons.includes(unconfirmed)) return { verdict: unconfirmed.verdict, why: [unconfirmed.why, ...notes] }
  const verdict = words[worst(reasons)]
  const why = reasons.filter((r) => r.verdict === verdict).map((r) => r.why)
  return { verdict, why: [...(verdict === 'still holds' ? [fine] : new Set(why)), ...notes] }
}

const last = (corrections: Correction[], recordingId: string) =>
  corrections.filter((c) => c.recordingId === recordingId).sort((a, b) => b.at.localeCompare(a.at))[0]

function shiftedBy(corrections: Correction[], recordingId: string, madeAt: string, at: XYZ) {
  const first = corrections
    .filter((c) => c.recordingId === recordingId && c.at > madeAt)
    .sort((a, b) => a.at.localeCompare(b.at))[0]
  if (!first) return []
  const now = last(corrections, recordingId)
  if (!now.to)
    return [
      `It was made when its recording was placed by ${first.was}, which was withdrawn since. Inside its own recording nothing about that changed.`,
    ]
  const off = apart(move(first.from, at), move(now.to, at))
  if (off < 0.01) return []
  return [
    `In the home it is ${off.toFixed(2)} m from where it was when it was made, because ${first.was} was corrected to ${now.now}. Inside its own recording nothing about that changed.`,
  ]
}

const boxSamples = ({ pose, width, height, depth }: Layout['boxes'][number]): XYZ[] =>
  [-0.35, 0, 0.35].flatMap((x) =>
    [-0.3, 0, 0.35].flatMap((y) =>
      [-0.35, 0, 0.35].map((z): XYZ => move(pose, [x * width, y * height, z * depth]) as XYZ),
    ),
  )

const footOf = ({ pose, width, height, depth }: Layout['boxes'][number]): XYZ[] =>
  [-0.35, 0, 0.35].flatMap((x) =>
    [-0.35, 0, 0.35].map((z): XYZ => {
      const [a, b, c] = move(pose, [x * width, -height / 2, z * depth])
      return [a, b - settings.under, c]
    }),
  )

function along(line: XYZ[], step: number) {
  const out: XYZ[] = []
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]]
    const count = Math.max(1, Math.ceil(apart(a, b) / step))
    for (let n = i > 1 ? 1 : 0; n <= count; n++)
      out.push(a.map((v, k) => v + ((b[k] - v) * n) / count) as XYZ)
  }
  return out
}

export async function standings(
  compared: Compared,
  { planned, sizes, taken, corrections }: Saved,
): Promise<Standing[]> {
  const { before, after, changes, walls, join } = compared
  const { things, names } = before.inventory
  const { recordingId } = before.opened
  const out: Standing[] = []
  const unsure = compared.relation.confirmed ? [] : [unconfirmed]
  for (const [k, { id }] of things.entries()) {
    const naming = names.get(id)
    if (!naming) continue
    const change = changes.find((c) => c.earlier.includes(k))
    const reason =
      change?.status === 'moved'
        ? null
        : change?.maybe && change.status === 'gone'
          ? again(
              `It names ${brief(before.inventory, k)}, which is gone from its place. The new ${change.maybe} may be it.`,
            )
          : thingReason(compared, k, 'It names')
    const now = change?.later.length === 1 ? after.inventory.things[change.later[0]].id : null
    out.push({
      kind: 'name',
      what: `${naming.name}, the name of ${id}`,
      ...verdictOf(
        [...(reason ? [reason] : []), ...unsure],
        change?.status === 'moved'
          ? `It names a thing that moved ${(change.metres as number).toFixed(2)} m. It is ${now} in the later recording.`
          : `It was seen again at its place.${now ? ` It is ${now} in the later recording.` : ''}`,
      ),
      restsOn: [id],
      reference: { recordingId, thing: id },
    })
  }
  const pieces = planned.flatMap((p) => [
    ...p.geometry.boxes.map((box) => ({ p, box, points: boxSamples(box) })),
    ...p.geometry.points.map((point) => ({ p, point, points: [point.at] })),
    ...p.geometry.paths.map((path) => ({
      p,
      path,
      points: along(
        path.vertices.map((v) => v.at),
        0.05,
      ),
    })),
  ])
  const visits = await revisit(
    compared,
    pieces.map(({ points }) => points),
  )
  const footings = await lostUnder(
    compared,
    pieces.map((piece) => {
      if ('box' in piece && piece.box) return footOf(piece.box)
      if (!('path' in piece)) return []
      return piece.points.flatMap((p, n): XYZ[] => {
        const next = piece.points[n + 1] ?? piece.points[n - 1]
        if (!next || Math.abs(next[1] - p[1]) > 0.02 || wallAt(compared, p)) return []
        return [[p[0], p[1] - settings.under, p[2]]]
      })
    }),
  )
  for (const [i, piece] of pieces.entries()) {
    const { p, points } = piece
    const title = `${p.proposal.name}, ${p.alternative.name} revision ${p.revision}`
    const reference = {
      recordingId,
      proposal: p.proposal.id,
      alternative: p.alternative.id,
      revision: p.revision,
    }
    const middle = points[points.length >> 1]
    const moved = shiftedBy(corrections, recordingId, p.createdAt, middle)
    if ('path' in piece && piece.path) {
      const { path } = piece
      const { reasons, seenAgain } = visitReasons(compared, visits[i], path.lengthMetres)
      const held = standsOn(
        compared,
        [...path.vertices.map((v) => v.at), ...points.filter((_, n) => n % 3 === 0)],
        'It runs along or ends at',
      )
      const line = path.vertices.map((v): Flat => [v.at[0], v.at[2]])
      for (const w of walls)
        if (w.status === 'new' && line.slice(1).some((q, n) => crosses(line[n], q, w.from, w.to)))
          reasons.push(broken(`It crosses ${w.opening ?? w.wall}, which is closed now.`))
      if (footings[i].lost >= 4) reasons.push(again('Part of what was under it is not there any more.'))
      out.push({
        kind: 'route',
        what: `${path.name} in ${title}`,
        ...verdictOf(
          [...held.reasons, ...reasons, ...unsure],
          'Everything along it was seen again, and nothing new is in its way.',
          moved,
        ),
        seenAgain,
        restsOn: held.restsOn,
        reference: { ...reference, path: path.id },
      })
      continue
    }
    if ('point' in piece && piece.point) {
      const held = standsOn(compared, points, 'It marks a place on')
      const { reasons, seenAgain } = visitReasons(compared, visits[i])
      out.push({
        kind: 'plan',
        what: `${piece.point.label} in ${title}`,
        ...verdictOf(
          [...held.reasons, ...closedAt(compared, piece.point.at), ...reasons, ...unsure],
          'Its place was seen again and has not changed.',
          moved,
        ),
        seenAgain,
        restsOn: held.restsOn,
        reference: { ...reference, item: piece.point.id },
      })
      continue
    }
    if (!('box' in piece) || !piece.box) continue
    const { box } = piece
    const under = move(box.pose, [0, -box.height / 2, 0]) as XYZ
    const back = move(box.pose, [0, 0, -box.depth / 2]) as XYZ
    const level = standsOn(compared, [under], 'It stands on')
    const behind = level.restsOn.length
      ? null
      : standsOn(compared, [back], 'It hangs on or stands against', true)
    const held = behind ?? level
    const { reasons, seenAgain } = visitReasons(compared, visits[i])
    const all = [...held.reasons, ...closedAt(compared, box.centre), ...reasons, ...unsure]
    const levels = before.inventory.plan.floors.map((f) => f.height)
    const { solid, lost } = footings[i]
    if (lost >= 3 && lost >= 0.4 * solid && !held.reasons.some((r) => r.verdict === 'no longer holds')) {
      const why = 'What was under it is not there any more. The later recording looked straight through.'
      all.push(level.restsOn.length ? broken(why) : again(why))
    }
    if (!held.restsOn.length && !levels.some((y) => Math.abs(under[1] - y) < 0.08))
      all.push(
        again('Kumo does not know what it stands on or hangs from, so it cannot tell whether that changed.'),
      )
    const object = box.moves?.object
    const k = object === undefined ? -1 : things.findIndex((t) => t.id === object || t.plan === object)
    let fine = `Its place was seen again and is still free${held.restsOn.length ? ', and what it stands on has not changed' : ''}.`
    if (object !== undefined) {
      const change = k < 0 ? undefined : changes.find((c) => c.earlier.includes(k))
      const now = change?.status === 'moved' ? after.inventory.things[change.later[0]] : undefined
      const off = now ? apart(compared.relation.toEarlier(centreOf(now.box)), box.centre) : Infinity
      if (off < 0.2) {
        all.splice(0, all.length)
        fine = `It seems to be done: ${object} now stands ${off.toFixed(2)} m from where the plan puts it.`
      } else {
        const reason =
          k < 0 ? again(`It moves ${object}, which was not compared.`) : thingReason(compared, k, 'It moves')
        if (reason) all.push(reason)
      }
    }
    out.push({
      kind: object === undefined ? 'plan' : 'layout',
      what: `${box.name} in ${title}`,
      ...verdictOf(all, fine, moved),
      seenAgain,
      restsOn: [...new Set([...held.restsOn, ...(object === undefined ? [] : [object])])],
      reference: { ...reference, item: box.id },
    })
  }
  for (const { what, a, b, reference } of sizes) {
    const ends = [a, b].map((p) => touchedBy(compared, p)[0])
    const [k, n] = ends
    const base = { kind: 'size' as const, what, reference }
    const ids = ends.flatMap((e) => (e === undefined ? [] : [things[e].id]))
    const change = k === undefined ? undefined : changes.find((c) => c.earlier.includes(k))
    if (k !== undefined && k === n && change?.oldPlace === 'empty' && change.status !== 'moved') {
      out.push({
        ...base,
        verdict: 'check again',
        why: [
          `Both ends are on ${brief(before.inventory, k)}, which is gone from its place. Nobody measured it again.`,
        ],
        restsOn: [things[k].id],
      })
      continue
    }
    if (k !== undefined && k === n && change?.status === 'moved') {
      out.push({
        ...base,
        verdict: 'still holds',
        why: [`Both ends are on ${things[k].id}. It moved, but it has the same size.`],
        restsOn: [things[k].id],
      })
      continue
    }
    const held = standsOn(compared, [a, b], 'It is measured to')
    const [visit] = await revisit(compared, [[a, b]])
    const unseen = visit.filter(({ is }) => !reached(is)).length
    const reasons = [
      ...held.reasons,
      ...(unseen ? [again(unseen === 2 ? unvisited : 'One of its ends was not looked at again.')] : []),
      ...unsure,
    ]
    out.push({
      ...base,
      ...verdictOf(reasons, 'Both of its ends were seen again and stand where they stood.'),
      restsOn: ids.length ? [...new Set(ids)] : held.restsOn,
    })
  }
  for (const { what, thing, point, mapping, reference } of taken) {
    const k = thing === undefined ? -1 : things.findIndex((t) => t.id === thing || t.from.includes(thing))
    const corrected = corrections.find((c) => c.was === mapping)
    const shift = corrected && point ? shiftedBy(corrections, recordingId, '', point).length > 0 : false
    const moved = shift
      ? [
          again(
            `It was placed by ${mapping}, which has been corrected since. The reading itself is unchanged.`,
          ),
        ]
      : []
    const reason = k >= 0 ? thingReason(compared, k, 'It was taken at') : null
    const visit = k < 0 && point ? (await revisit(compared, [[point]]))[0] : null
    const held = visit ? standsOn(compared, [point as XYZ], 'It was taken at') : null
    const unseen = visit?.some(({ is }) => !reached(is)) ? [again(unvisited)] : []
    if (k < 0 && !visit) continue
    out.push({
      kind: 'reading',
      what,
      ...verdictOf(
        [
          ...(reason ? [reason] : []),
          ...(held?.reasons ?? []),
          ...(visit ? closedAt(compared, point as XYZ) : []),
          ...unseen,
          ...moved,
          ...unsure,
        ],
        'The place where it was taken was seen again and has not changed.',
      ),
      restsOn: k >= 0 ? [things[k].id] : (held?.restsOn ?? []),
      reference,
    })
  }
  if (join.how === 'saved') {
    const off = changes
      .flatMap((c) => (c.status === 'same' ? [c.metres as number] : []))
      .sort((a, b) => a - b)
    const middle = off[off.length >> 1]
    const enough = off.length >= 3 && middle <= Math.max(0.05, (join.within([0, 0, 0]) ?? 0.05) + 0.03)
    out.push({
      kind: 'join',
      what: `How ${after.name} fits ${before.name}`,
      verdict: enough ? 'still holds' : 'check again',
      why: [
        off.length < 3
          ? 'Fewer than three things were recognised at their old places, so nothing checks it.'
          : `${count(off.length, 'thing')} stand at the same places in both, half of them within ${Math.max(0.01, middle).toFixed(2)} m.`,
      ],
      restsOn: join.mappings,
    })
  }
  const known = new Map([before, after].map((s) => [s.opened.recordingId, s.name]))
  for (const c of corrections) {
    const now = last(corrections, c.recordingId)
    if (now.to?.every((v, i) => Math.abs(v - c.from[i]) < 1e-6)) continue
    out.push({
      kind: 'home plan',
      what: `Home plans, routes and distances across recordings, worked out before ${c.at}`,
      verdict: 'no longer holds',
      why: [
        `They placed ${known.get(c.recordingId) ?? c.recordingId.slice(0, 14)} by ${c.was}, which was ${c.to ? `corrected to ${c.now}` : 'withdrawn'}. Draw them again. The old mapping can still be read.`,
      ],
      restsOn: [c.was],
    })
  }
  return out
}

export type Told = { number: number; status: Status; say: string; change?: Change; wall?: WallChange }

const capital = (text: string) => text.replace(/^./, (c) => c.toUpperCase())
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function sayChange({ before, after }: Compared, c: Change) {
  const [k, n] = [c.earlier[0], c.later[0]]
  const [was, is] = [
    c.earlier.map((i) => brief(before.inventory, i)),
    c.later.map((i) => brief(after.inventory, i, true)),
  ]
  const hint = !c.maybe
    ? ''
    : c.earlier.length
      ? ` The later ${c.maybe} has the same size, so it may be this one, moved.`
      : ` The earlier ${c.maybe} has the same size, so it may be that one, moved.`
  if (c.status === 'moved')
    return `Moved ${(c.metres as number).toFixed(2)} m: ${was[0]}, ${sizeOf(before.inventory, k)}. It is ${after.inventory.things[n].id} in the later recording.`
  if (c.status === 'gone') return `Gone: ${was[0]}, ${sizeOf(before.inventory, k)}. ${c.why}${hint}`
  if (c.status === 'new') return `New: ${is[0]}, ${sizeOf(after.inventory, n)}. ${c.why}${hint}`
  if (c.status === 'not seen')
    return c.notSeenIn === 'later'
      ? `Not seen again: ${was[0]}. ${c.why}`
      : `Seen for the first time: ${is[0]}. ${c.why}`
  const some = (list: string[]) =>
    list.length > 3 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : list.join(' and ')
  const sides = [was, is].flatMap((list) => (list.length ? [some(list)] : []))
  return `${c.status === 'same' ? 'Same' : 'Unsure'}: ${sides.join(', and now ')}. ${c.why}${hint}`
}

const sayWall = (w: WallChange) =>
  `${w.is === 'open now' ? 'Open now' : 'Closed now'}: ${w.metres.toFixed(2)} m of ${w.opening ?? w.wall}${w.in === 'later' ? ' of the later recording' : ''}. ${w.why}`

export function tell(compared: Compared) {
  const { before, changes, walls, coverage, join, relation } = compared
  const of = (status: Status) => changes.filter((c) => c.status === status)
  const opened = walls.filter((w) => w.is)
  const list = [
    ...[...of('moved'), ...of('gone'), ...of('new')].map((change) => ({
      status: change.status,
      say: sayChange(compared, change),
      change,
    })),
    ...opened.map((wall) => ({ status: wall.status, say: sayWall(wall), wall })),
    ...[...of('unsure'), ...of('not seen')].map((change) => ({
      status: change.status,
      say: sayChange(compared, change),
      change,
    })),
  ].map((t, i): Told => ({ number: i + 1, ...t }))
  const listed = before.inventory.things.filter((t) => !t.faint).length
  const lost = of('not seen').filter((c) => c.notSeenIn === 'later')
  const first = of('not seen').filter((c) => c.notSeenIn === 'earlier')
  const covered = lost.filter((c) => c.oldPlace === 'hidden')
  const outside = lost.filter((c) => c.oldPlace !== 'hidden')
  const same = of('same')
  const certain = list.filter((t) => ['moved', 'gone', 'new'].includes(t.status))
  const unsure = of('unsure')
  const share = coverage.before ? Math.round((100 * coverage.again) / coverage.before) : 0
  const names = (some: Change[], most = 8) => {
    const all = some.map((c) => brief(before.inventory, c.earlier[0]))
    return all.length > most
      ? `${all.slice(0, most).join(', ')} and ${all.length - most} more`
      : all.join(', ').replace(/, ([^,]*)$/, ' and $1')
  }
  const hiders = [...new Set(covered.map((c) => c.hiddenBy ?? 'something'))]
  const quietWalls = walls.filter((w) => w.status === 'same' && !w.opening)
  const unseenWalls = walls.filter((w) => w.status === 'not seen' && !w.opening)
  const doubt = join.within([0, 0, 0])
  const small = Math.round(100 * Math.max(settings.least, relation.within([0, 0, 0])))
  const say = [
    `The later recording looked again at about ${share}% of the floor the earlier one saw, ${coverage.again.toFixed(1)} of ${coverage.before.toFixed(1)} m². ${lost.length ? `It did not see ${lost.length} of the ${count(listed, 'thing')} listed before` : 'It saw or looked at every thing listed before'}${unseenWalls.length ? `${lost.length ? ' or' : ', but not'} most of ${count(unseenWalls.length, 'wall')}` : ''}.`,
    ...(lost.length
      ? [
          `Nothing is known about these. ${[
            ...hiders.map(
              (by) =>
                `Hidden behind ${by}: ${names(covered.filter((c) => (c.hiddenBy ?? 'something') === by))}.`,
            ),
            ...(outside.length ? [`Not looked at: ${names(outside)}.`] : []),
          ].join(' ')}`,
        ]
      : []),
    ...(relation.confirmed
      ? []
      : [
          `Too little that both recordings saw agrees with how they were joined, so Kumo calls nothing gone, new or moved. ${join.how === 'landmarks' ? 'Check the landmarks, or give more of them.' : 'Give landmarks that both show, or record more of the same walls and things.'}`,
        ]),
    ...certain.map((t) => t.say),
    ...(certain.length
      ? []
      : [
          `No change was found among what both recordings saw${unsure.length ? ', apart from what is unsure' : ''}.`,
        ]),
    ...unsure.slice(0, 5).map((c) => sayChange(compared, c)),
    ...(unsure.length > 5
      ? [`Kumo is unsure about ${unsure.length - 5} more places. Compare their photographs.`]
      : []),
    ...(first.length
      ? [
          `${capital(count(first.length, 'thing'))} of the later recording ${first.length === 1 ? 'stands' : 'stand'} where the earlier one did not look, so ${first.length === 1 ? 'it' : 'they'} may have been there already.`,
        ]
      : []),
    `Seen in both and unchanged: ${count(same.length, 'thing')} and ${count(quietWalls.length, 'wall')}.`,
    `${join.say} ${doubt === null ? `The error of that join is unknown, so Kumo allowed ${small} cm.` : ''} A shift under ${Math.max(settings.movedAtLeast * 100, 2 * small)} cm, a turn on the spot and flat things such as papers and pictures may be missed.`.replace(
      /\s+/g,
      ' ',
    ),
  ]
  return { list, say }
}

export function shortened(list: Told[], unsure = 12, unseen = 12) {
  const left = { unsure, 'not seen': unseen }
  const shown = list.filter((t) =>
    t.status === 'unsure' || t.status === 'not seen' ? left[t.status]-- > 0 : true,
  )
  return { shown, leftOut: list.length - shown.length }
}
