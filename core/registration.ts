import type { Alignment, Candidate } from './align.ts'
import { transform as apply, type XYZ } from './capture.ts'
import { flightFits } from './flights.ts'
import { landmarkFits, landmarkRadius, type LocalGap } from './landmarks.ts'
import { compareLocally, type LocalComparison, reversedLocal } from './local.ts'
import { checkOverlap, levelTolerance, type Overlap } from './overlap.ts'
import { invert, rigid } from './places.ts'
import { Refusal } from './recording.ts'
import type { FlightFit, LandmarkFit, Walk } from './walkframes.ts'

export const walkMethod = 'kumo-walk/1'
type Fit = LandmarkFit | FlightFit
type Views = Pick<Overlap, 'from' | 'to' | 'contradictions'>
export type WalkEvidence = Views & {
  localGap: LocalGap | null
  local: LocalComparison
  basis: 'landmarks' | 'stairs'
  landmarks: number
  steps: number
  regions: number
  spreadMetres: number
  heightMetres: number
  p90Metres: number
  structural: Overlap['structural']
}

export function reversedGap(gap: LocalGap | null) {
  return gap && { ...gap, from: gap.to, to: gap.from }
}

export function reversedViews({ from, to, contradictions }: Views, into: number[]): Views {
  return {
    from: to,
    to: from,
    contradictions: contradictions.map(({ atInTo, direction, ...rest }) => ({
      ...rest,
      direction: direction === 'from' ? 'to' : 'from',
      atInTo: apply(into, ...atInTo),
    })),
  }
}

const round = (n: number) => Number(n.toFixed(4)) || 0
const yaw = (m: number[]) => round((Math.atan2(m[8], m[0]) * 180) / Math.PI)
const distance = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const distinct = (frames: number[]) => new Set(frames).size
const rescan =
  'Walk through the same part in both recordings, showing corners, distinctive details and the floor. Include both landings when using stairs.'
const checkHeight = 'Show where a fixed landmark meets the floor in both walks, including a wall corner or doorway.'

function levelOffset({ upwardOffsetMetres, downwardOffsetMetres }: Overlap['structural']) {
  return Math.max(upwardOffsetMetres ?? 0, downwardOffsetMetres ?? 0)
}

function support(fit: Fit) {
  if ('matches' in fit) {
    const { matches } = fit
    if (
      matches.length < 12 ||
      distinct(matches.map((m) => m.from)) < 4 ||
      distinct(matches.map((m) => m.to)) < 4
    )
      return null
    const separated: typeof matches = []
    for (const m of matches) {
      if (
        separated.every(
          (p) =>
            Math.hypot(m.a[0] - p.a[0], m.a[2] - p.a[2]) >= 0.8 &&
            Math.hypot(m.b[0] - p.b[0], m.b[2] - p.b[2]) >= 0.8,
        )
      )
        separated.push(m)
      if (separated.length >= 4) return matches.map(({ b }) => b)
    }
    return null
  }
  return fit.treads.map(({ b }) => b)
}

function inspect(fit: Fit, from: Walk, to: Walk, reverse: boolean) {
  const points = support(fit)
  if (!points?.length) return null
  const pivot = [0, 1, 2].map((k) => points.reduce((n, p) => n + p[k], 0) / points.length) as XYZ
  const transform = reverse ? invert(fit.transform) : fit.transform
  const checked = checkOverlap(from.held, to.held, fit.transform)
  if (reverse) Object.assign(checked, reversedViews(checked, transform))
  const { regions, conflictShare } = checked
  const evidence = round(regions * (1 - conflictShare))
  const candidate: Candidate = {
    transform,
    yawDegrees: yaw(transform),
    evidence,
    conflictShare: round(conflictShare),
  }
  const matches = 'matches' in fit ? fit.matches : fit.treads
  const errors = matches.map(({ a, b }) => distance(apply(fit.transform, ...a), b)).sort((a, b) => a - b)
  const scatter = Math.max(
    checked.p90Metres ?? 0,
    checked.structural.wallOffsetMetres ?? 0,
    checked.structural.levelMedianMetres ?? 0,
    levelOffset(checked.structural),
    errors[Math.floor(errors.length * 0.9)] ?? 0,
  )
  const metresAtPivot = round(0.02 + 1.5 * scatter)
  const degrees = round(0.5 + (180 / Math.PI) * Math.atan2(2 * scatter, checked.spreadMetres))
  const centre = reverse ? apply(transform, ...pivot) : pivot
  const uncertainty = { metresAtPivot, degrees, pivot: centre.map(round) }
  return { fit, pivot, checked, candidate, errors, uncertainty }
}

type Inspected = NonNullable<ReturnType<typeof inspect>>

function alternative({ candidate, checked, fit }: Inspected) {
  return {
    ...candidate,
    landmarks: 'matches' in fit ? fit.matches.length : 0,
    steps: 'treads' in fit ? fit.treads.length : 0,
    regions: checked.regions,
    problems: checked.problems,
  }
}

function separation(a: Inspected, b: Inspected) {
  const p = apply(invert(a.fit.transform), ...a.pivot)
  return distance(a.pivot, apply(b.fit.transform, ...p))
}

function competingLandmarks(best: Inspected, rival: Inspected) {
  if (!('matches' in rival.fit)) return false
  const count = 'matches' in best.fit ? best.fit.matches.length : 0
  const close = rival.fit.matches.filter(
    ({ a, b }) => distance(apply(rival.fit.transform, ...a), b) <= landmarkRadius / 2,
  )
  if (close.length < Math.max(count, rival.fit.matches.length) / 2) return false
  return !!support({ ...rival.fit, matches: close })
}

function conflictsInHeight(best: Inspected, other: Inspected) {
  if (!('matches' in other.fit)) return false
  const { matches, transform } = other.fit
  if ('matches' in best.fit && matches.length < best.fit.matches.length) return false
  const height = Math.abs(transform[13] - best.fit.transform[13])
  const level = Math.max(other.checked.structural.levelMedianMetres ?? 0, levelOffset(other.checked.structural))
  if (level <= levelTolerance || height <= levelTolerance) return false
  if (Math.abs(height - level) > levelTolerance) return false
  const together = matches.filter(({ a, b }) => {
    const [x, , z] = apply(best.fit.transform, ...a)
    return Math.hypot(x - b[0], z - b[2]) < landmarkRadius
  })
  return together.length >= matches.length * 0.8
}

function angleApart(a: Inspected, b: Inspected) {
  const chord = Math.hypot(a.fit.transform[0] - b.fit.transform[0], a.fit.transform[8] - b.fit.transform[8])
  return (360 / Math.PI) * Math.asin(Math.min(1, chord / 2))
}

function samePlacement(a: Inspected, b: Inspected) {
  if (a === b) return true
  const degrees = angleApart(a, b)
  if (degrees > (0.05 * 180) / Math.PI) return false
  const shift = Math.max(separation(a, b), separation(b, a))
  const left = a.uncertainty
  const right = b.uncertainty
  if (
    degrees <= Math.min(left.degrees, right.degrees) &&
    shift <= Math.min(left.metresAtPivot, right.metresAtPivot)
  )
    return true
  if (!('matches' in a.fit && 'matches' in b.fit)) return false
  if (shift > 2 * landmarkRadius || shift > left.metresAtPivot + right.metresAtPivot) return false
  if (degrees > left.degrees + right.degrees) return false
  const features = new Set(a.fit.matches)
  const shared = b.fit.matches.filter((pair) => features.has(pair))
  if (shared.length < Math.min(features.size, b.fit.matches.length) / 2) return false
  return !!support({ ...a.fit, matches: shared })
}

function result(
  best: Inspected,
  other: Inspected | undefined,
  stairs: number,
  from: Walk,
  to: Walk,
  localGap: LocalGap | null,
  local: LocalComparison,
): Alignment {
  const { fit, checked, candidate, errors, uncertainty } = best
  const { structural, regions, spreadMetres, heightMetres } = checked
  const found = checked.from.supported + checked.to.supported
  const places = found + checked.from.contradicted + checked.to.contradicted
  if (checked.p90Metres === null || checked.medianMetres === null || checked.worstMetres === null)
    throw new Refusal('weak_overlap', rescan, 'unavailable', { nextView: rescan })
  if (localGap) {
    const anchor = apply(candidate.transform, ...localGap.from.at)
    const pivot = uncertainty.pivot as XYZ
    const lever = Math.min(distance(pivot, anchor), distance(pivot, localGap.to.at))
    const turn = 2 * lever * Math.sin((uncertainty.degrees * Math.PI) / 360)
    uncertainty.metresAtPivot = Math.max(uncertainty.metresAtPivot, round(localGap.metres + 0.02 - turn))
  }
  const p90Metres = round(checked.p90Metres)
  return {
    method: walkMethod,
    from: from.recordingId,
    to: to.recordingId,
    ...candidate,
    transform: rigid(candidate.transform),
    uncertainty,
    residual: {
      heldOut: {
        places,
        found,
        share: round(found / places),
        medianMetres: round(checked.medianMetres),
        worstMetres: round(checked.worstMetres),
        shiftMetres: null,
      },
      fit: {
        places: errors.length,
        found: errors.length,
        share: 1,
        medianMetres: round(errors[errors.length >> 1]),
        worstMetres: round(errors[errors.length - 1]),
      },
    },
    places: regions,
    overlap: { ofFrom: round(checked.from.overlapShare), ofTo: round(checked.to.overlapShare) },
    tilt: { degrees: null, corrected: false },
    walls: null,
    contents: null,
    walk: {
      localGap,
      local,
      basis: 'matches' in fit ? 'landmarks' : 'stairs',
      landmarks: 'matches' in fit ? fit.matches.length : 0,
      steps: stairs,
      regions,
      spreadMetres: round(spreadMetres),
      heightMetres: round(heightMetres),
      p90Metres,
      structural,
      from: checked.from,
      to: checked.to,
      contradictions: checked.contradictions,
    },
    moved: [],
    disagreeing: checked.contradictions.map(({ atInTo, direction }) => ({
      at: atInTo.map(round),
      seenIn: direction,
    })),
    runnerUp: other ? { ...alternative(other), metresApart: round(separation(best, other)) } : null,
    frames: { from: checked.from.frames.slice(0, 3), to: checked.to.frames.slice(0, 3) },
    sampled: { from: from.sampled, to: to.sampled },
  }
}

function compareWalks(a: Walk, b: Walk) {
  if (a.fit.length !== b.fit.length) return a.fit.length - b.fit.length
  for (let i = 0; i < a.fit.length; i++) {
    const left = a.fit[i].depth,
      right = b.fit[i].depth
    if (left.length !== right.length) return left.length - right.length
    for (let j = 0; j < left.length; j++) if (left[j] !== right[j]) return left[j] - right[j]
  }
  return 0
}

export function registerWalks(from: Walk, to: Walk): Alignment {
  const reverse = compareWalks(from, to) < 0
  const [a, b] = reverse ? [to, from] : [from, to]
  const { fits, seeds, gapAt } = landmarkFits(a.fit, b.fit)
  const proposals: Fit[] = [...fits, ...flightFits(a.fit, b.fit)]
  const inspected = proposals
    .map((fit) => inspect(fit, a, b, reverse))
    .filter((fit): fit is Inspected => !!fit)
    .sort((a, b) => b.candidate.evidence - a.candidate.evidence)
  const details = {
    sampled: { from: from.sampled, to: to.sampled },
    nextView: rescan,
    candidates: inspected.map(alternative),
  }
  const sound = inspected.filter((item) => item.checked.plausible)
  const best = sound.find((item) => 'matches' in item.fit && samePlacement(item, sound[0])) ?? sound[0]
  if (!best) {
    const check = inspected[0]?.checked
    if (!check)
      throw new Refusal(
        'no_overlap',
        `Too few distinct places could be matched across the walks. ${rescan}`,
        'unavailable',
        details,
      )
    const height = levelOffset(check.structural)
    if (height > levelTolerance && check.structural.uprightsAgree)
      throw new Refusal(
        'heights_disagree',
        `The walks put shared horizontal surfaces about ${Math.round(100 * height)} cm apart in height. ${checkHeight}`,
        'unavailable',
        { ...details, check, heightDifferenceMetres: round(height), nextView: checkHeight },
      )
    const nextView = check.structural.unconfirmedLevelOffsetMetres === null
      ? rescan
      : 'Show the same level surface and a fixed corner from two separated positions in each walk.'
    throw new Refusal(
      check.structural.disputedWalls ? 'walls_disagree' : 'weak_overlap',
      `The walks cannot be joined reliably. ${check.problems.join(' ')} ${nextView}`,
      'unavailable',
      { ...details, check, nextView },
    )
  }
  const vertical = inspected.find((item) => conflictsInHeight(best, item))
  if (vertical) {
    const heightDifferenceMetres = round(Math.abs(vertical.fit.transform[13] - best.fit.transform[13]))
    throw new Refusal(
      'heights_disagree',
      `The shared landmarks and level surfaces put the walks ${Math.round(100 * heightDifferenceMetres)} cm apart in height. ${checkHeight}`,
      'unavailable',
      { ...details, nextView: checkHeight, heightDifferenceMetres, check: vertical.checked },
    )
  }
  const others = inspected.filter((item) => item !== best && !samePlacement(best, item))
  const rival = others.find(
    (item) =>
      item.checked.plausible ||
      (!item.checked.contradicted && item.candidate.evidence >= best.candidate.evidence * 0.5) ||
      competingLandmarks(best, item),
  )
  if (rival)
    throw new Refusal(
      'ambiguous_alignment',
      `Several placements agree with the shared part of the walks. ${rescan}`,
      'unavailable',
      details,
    )
  const consistent = sound.filter((item) => !others.includes(item))
  for (const item of consistent) {
    const bound = best.uncertainty
    bound.degrees = Math.max(bound.degrees, round(angleApart(best, item)))
    bound.metresAtPivot = Math.max(bound.metresAtPivot, round(separation(best, item)))
  }
  const stair = consistent.find((item) => 'treads' in item.fit)
  const steps = stair && 'treads' in stair.fit ? stair.fit.treads.length : 0
  const gap = gapAt(best.fit.transform)
  const local = compareLocally(seeds, a, b, best.fit.transform, gap)
  return result(best, others[0], steps, from, to, reverse ? reversedGap(gap) : gap, reverse ? reversedLocal(local) : local)
}
