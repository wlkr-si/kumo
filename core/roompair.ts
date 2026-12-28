import type { Alignment } from './align.ts'
import { type Scan, transform, type XYZ } from './capture.ts'
import { cameraPath, continuous } from './crossing.ts'
import { withinView } from './local.ts'
import { compare, patches, rotate } from './overlap.ts'
import { invert, multiply } from './places.ts'
import { Refusal } from './recording.ts'
import { roomFit, roomSamples } from './roomfit.ts'
import { type ColourFrame, depthFrame, motionBreaks, walkSelection, cameraPose } from './walkframes.ts'

export type OtherWalk = { scan: Scan; recordingId: string; found: Alignment }

const distance = (a: XYZ, b: XYZ) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const at = (f: ColourFrame) => f.pose.slice(12, 15) as XYZ
const placed = (f: ColourFrame, pose: number[]) => ({ ...f, pose: multiply(pose, f.pose) })

type Block = { fit: number[]; check: number[]; start: number; end: number }
type Section = Block & { context: number[] }

function blocks({ scan, found }: OtherWalk, centre: XYZ, radius: number) {
  const { indices, extra } = walkSelection(scan)
  const fit = new Set(indices.filter((_, i) => i % 4 !== 2))
  const selected = new Set([...indices, ...extra])
  const eyes = cameraPath(scan)
  const breaks = new Set(motionBreaks(scan.frames))
  const path = new Float64Array(eyes.length)
  const groups: Section[] = []
  const ready = (g: Block) => g.fit.length >= 3 && g.check.length >= 2
  let run: number[] = []
  function finish() {
    const parts: Block[] = []
    for (const i of run) {
      let part = parts.at(-1)
      if (
        !part ||
        path[i] - path[part.start] > 2.7 ||
        (ready(part) && (path[i] - path[part.start] > 2 || part.fit.length >= 7))
      ) {
        part = { fit: [], check: [], start: i, end: i }
        parts.push(part)
      }
      part.end = i
      if (fit.has(i)) part.fit.push(i)
      else part.check.push(i)
    }
    const tail = parts.at(-1),
      previous = parts.at(-2)
    if (tail && previous && !ready(tail) && path[tail.end] - path[previous.start] <= 2.7) {
      previous.end = tail.end
      previous.fit.push(...tail.fit)
      previous.check.push(...tail.check)
      parts.pop()
    }
    for (const part of parts) {
      if (!ready(part)) continue
      const gap = (i: number) => Math.max(path[part.start] - path[i], path[i] - path[part.end])
      const context = run
        .filter((i) => fit.has(i) && (i < part.start || i > part.end) && gap(i) <= 1.25)
        .sort((a, b) => gap(a) - gap(b))
        .slice(0, 8)
      groups.push({ ...part, context })
    }
    run = []
  }
  for (const eye of eyes) {
    const i = eye.frame
    if (i && !breaks.has(i) && continuous(eyes, i)) path[i] = path[i - 1] + distance(eye.at, eyes[i - 1].at)
    else if (run.length) finish()
    if (!selected.has(i)) continue
    const p = transform(found.transform, ...eye.at)
    if (distance(p, centre) > radius + 0.5) {
      if (run.length) finish()
      continue
    }
    const prev = run.at(-1)
    if (prev !== undefined && scan.frames[i].time - scan.frames[prev].time > Math.max(5, 3 / scan.info.hz))
      finish()
    run.push(i)
  }
  finish()
  return groups
}

function check(source: ColourFrame[], target: ColourFrame[], m: number[], centre: XYZ, radius: number) {
  const free = new Set<ColourFrame>()
  const views: number[] = []
  let samples = 0,
    agree = 0,
    conflicts = 0,
    total = 0
  for (const f of source) {
    let hits = 0
    for (const { point, n } of patches(f, 36)) {
      const p = transform(m, ...point)
      if (distance(p, centre) > radius) continue
      const q = compare(target, p, rotate(m, n), free)
      samples++
      if (q.met > 0 && q.met >= q.past && q.error <= 0.04) {
        agree++
        hits++
        total += q.error
      } else if (q.past > q.met) conflicts++
    }
    if (hits >= 8) views.push(f.index)
  }
  return { views, samples, agree, conflicts, meanMetres: agree ? total / agree : null }
}

function evidence(a: ColourFrame[], b: ColourFrame[], m: number[], centre: XYZ, radius: number) {
  const r = invert(m)
  const other = check(a, b, m, centre, radius)
  const primary = check(b, a, r, transform(r, ...centre), radius)
  return { other, primary }
}

type Check = ReturnType<typeof check>
const enough = (s: Check) =>
  s.views.length >= 2 &&
  s.agree >= Math.max(45, s.samples * 0.035) &&
  s.conflicts <= Math.max(4, s.agree * 0.19)
const noLoss = (a: Check, b: Check) =>
  b.agree >= a.agree * 0.95 && b.conflicts <= a.conflicts + Math.max(4, b.agree * 0.025)

function confirm(proposed: ReturnType<typeof evidence>, initial: ReturnType<typeof evidence>) {
  const a = proposed.other,
    b = proposed.primary
  return enough(a) && enough(b) && noLoss(initial.other, a) && noLoss(initial.primary, b)
}

export async function matchRoom(
  views: ColourFrame[],
  selected: number,
  centre: XYZ,
  radius: number,
  other: OtherWalk,
) {
  const { scan, recordingId, found } = other
  const groups = blocks(other, centre, radius)
  const stride = Math.max(1, Math.ceil(views.length / 64))
  const ref = views.filter((_, i) => i % stride === 0)
  const training = ref.filter((_, i) => i % 3 !== 1)
  const validation = ref.filter((_, i) => i % 3 === 1)
  const solve = roomFit(roomSamples(training, centre, radius), centre)
  const rejected = []
  const sections = []
  const frames: ColourFrame[] = []
  const cache = new Map<number, ColourFrame>()
  const load = async (i: number) => {
    const prior = cache.get(i)
    if (prior) return prior
    const f = await depthFrame(scan, i, { held: false, colour: false, retainWeak: true })
    f.pose = cameraPose(f.pose)
    cache.set(i, f)
    return f
  }
  for (const group of groups) {
    const local = found.walk?.local.views.find(
      (v) =>
        v.from.firstFrame <= group.start &&
        v.from.lastFrame >= group.end &&
        v.to.firstFrame <= selected &&
        v.to.lastFrame >= selected &&
        withinView(centre, v.to, v.radiusMetres),
    )
    const start = local?.transform ?? found.transform
    const fit: ColourFrame[] = [],
      held: ColourFrame[] = []
    for (const i of group.fit) fit.push(await load(i))
    for (const i of group.check) held.push(await load(i))
    const support = fit.map((q) => placed(q, start))
    for (const i of group.context) support.push(placed(await load(i), start))
    const estimate = solve(roomSamples(support, centre, radius + 0.12))
    if (!estimate) {
      rejected.push({ ...group, reason: 'limited_surfaces' })
      continue
    }
    const first = evidence(held, validation, start, centre, radius)
    let transform = multiply(estimate.pose, start)
    let after = evidence(held, validation, transform, centre, radius)
    if (
      !confirm(after, first) ||
      (after.other.agree + after.primary.agree <= first.other.agree + first.primary.agree &&
        (after.other.meanMetres ?? 1) + (after.primary.meanMetres ?? 1) >=
          0.85 * ((first.other.meanMetres ?? 1) + (first.primary.meanMetres ?? 1)))
    ) {
      if (!confirm(first, first)) {
        rejected.push({ ...group, reason: 'unconfirmed_depth' })
        continue
      }
      transform = start
      after = first
    }
    const added = fit
      .map((frame) => placed(frame, transform))
      .filter((f) => distance(at(f), centre) <= radius + 0.2)
      .slice(0, 96 - frames.length)
    if (!added.length) continue
    frames.push(...added)
    sections.push({
      ...group,
      local: local?.id,
      localTransform: local?.transform,
      transform,
      frames: added.map((f) => f.index),
      condition: estimate.condition,
      matches: estimate.matches,
      initial: first,
      verified: after,
    })
    if (frames.length >= 96) break
  }
  if (frames.length < 3)
    throw new Refusal(
      'unconfirmed_room',
      'The other recording does not confirm this room. Choose another view of these surfaces or omit the second recording.',
      'unavailable',
      { recordingId, groups: groups.length, rejected },
    )
  return {
    frames,
    info: {
      recordingId,
      method: found.method,
      transform: found.transform,
      frames: frames.map((f) => f.index),
      partial: !scan.end || !!scan.tailIssue,
      weight: 0.1,
      training: training.map((f) => f.index),
      validation: validation.map((f) => f.index),
      sections,
      rejected,
    },
  }
}
