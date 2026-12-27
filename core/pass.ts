import type { Alignment } from './align.ts'
import { transform as apply, type XYZ } from './capture.ts'
import { checkPassDetails, rivalPass } from './landmarks.ts'
import { apart, compare, type Overlap, patches, rotate } from './overlap.ts'
import { invert } from './places.ts'
import { Refusal } from './recording.ts'
import { registerWalks } from './registration.ts'
import { type Walk, type WalkFrame, walkAxes } from './walkframes.ts'

type Cell = {
  location: XYZ
  at: XYZ
  first: WalkFrame
  other: WalkFrame
  across: boolean
  opposite: boolean
}

function conflictArea(source: WalkFrame[], target: WalkFrame[], transform: number[]) {
  const cells = new Map<string, Cell>()
  const axes = walkAxes(source[0].pose)
  const byIndex = new Map(target.map((f) => [f.index, f]))
  const free = new Set<WalkFrame>()
  for (const f of source)
    for (const { point, n } of patches(f, Math.ceil(source.length / 2))) {
      const seen = compare(target, apply(transform, ...point), rotate(transform, n), free)
      if (seen.met || seen.clear < 0.22) continue
      const other = byIndex.get(seen.against)
      if (!other) continue
      const location = axes(...point).map((v) => Math.floor(v / 0.15)) as XYZ
      const key = location.join()
      const cell = cells.get(key)
      if (cell) {
        cell.across ||= apart(cell.first, f)
        cell.opposite ||= apart(cell.other, other)
      } else cells.set(key, { location, at: point, first: f, other, across: false, opposite: false })
    }
  const neighbours = (group: Cell[], [x, y, z]: XYZ) => {
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++) {
          const key = `${x + i},${y + j},${z + k}`
          const cell = cells.get(key)
          if (cell?.across) {
            cells.delete(key)
            group.push(cell)
          }
        }
  }
  for (const [key, cell] of cells) {
    if (!cell.across) continue
    cells.delete(key)
    const group = [cell]
    for (const bin of group) neighbours(group, bin.location)
    if (group.length < 16 && group.filter((bin) => bin.opposite).length < 8) continue
    const example = group.find((bin) => bin.opposite) ?? cell
    return {
      cells: group.length,
      frame: example.first.index,
      at: example.at,
      against: example.other.index,
    }
  }
  return null
}

export type PassEvidence = {
  recordingId: string
  heldOut: ReturnType<typeof checkPassDetails>
}

export type PassAlternative = NonNullable<ReturnType<typeof rivalPass>> & { recordingId: string }

export type PassConflict = NonNullable<ReturnType<typeof conflictArea>> & { recordingId: string }

export function supportsPass(held: PassEvidence['heldOut']) {
  return held.landmarks >= 6 && held.places >= 3 && held.passFrames >= 2 && held.walkFrames >= 2
}

function proposal(from: Walk, to: Walk) {
  try {
    const found = registerWalks(from, to)
    return found.walk?.basis === 'landmarks' ? found : null
  } catch (e) {
    if (e instanceof Refusal) {
      const { check } = e.details as { check?: Overlap }
      if (e.issue.code === 'no_overlap' || (e.issue.code === 'weak_overlap' && !check?.contradicted))
        return null
    }
    throw e
  }
}

export function locatePass(from: Walk, to: Walk, pass: Walk, survey: () => Alignment): Alignment {
  const found = proposal(from, to) ?? survey()
  const forward = pass === from
  const long = forward ? to : from
  const intoWalk = forward ? found.transform : invert(found.transform)
  const alternative = rivalPass(pass, long, intoWalk)
  if (alternative) {
    const nextView =
      'Extend the pass to a distinctive doorway or another feature that appears in only one of the two areas.'
    throw new Refusal(
      'ambiguous_alignment',
      `A different part of the walk also matches a group of details in this pass. ${nextView}`,
      'unavailable',
      {
        sampled: found.sampled,
        nextView,
        alternativePass: { recordingId: pass.recordingId, ...alternative },
      },
    )
  }
  const walk = found.walk
  if (!walk) return found
  const checked = forward ? walk.from : walk.to
  const heldOut = checkPassDetails(pass.held, long.held, intoWalk)
  const evidence = { recordingId: pass.recordingId, heldOut }
  const details = { sampled: found.sampled, pass: evidence }
  if (
    checked.overlapShare < 0.2 ||
    checked.frames.length < pass.held.length / 2 ||
    walk.landmarks - walk.guidedLandmarks < 12 ||
    !supportsPass(heldOut)
  ) {
    const nextView =
      'Walk past a distinctive corner in both recordings. Keep the floor and several fixed details in view as you move.'
    throw new Refusal(
      'weak_overlap',
      `Too little of this room pass could be verified on separate views. ${nextView}`,
      'unavailable',
      { ...details, nextView },
    )
  }
  const a = [...pass.fit, ...pass.held]
  const b = [...long.fit, ...long.held]
  const inPass = conflictArea(a, b, intoWalk)
  const conflict = inPass ?? conflictArea(b, a, invert(intoWalk))
  if (conflict) {
    const nextView =
      'Check the two frames for something that moved or a tracking change. Include the same fixed surfaces in both recordings.'
    const recordingId = inPass ? pass.recordingId : long.recordingId
    throw new Refusal(
      'contents_disagree',
      `One recording sees a surface that the other sees through. ${nextView}`,
      'unavailable',
      {
        ...details,
        nextView,
        conflict: { recordingId, ...conflict },
      },
    )
  }
  walk.pass = evidence
  return found
}
