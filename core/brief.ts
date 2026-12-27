import type { Scan } from './capture.ts'
import type { PlanAnswer } from './drawplan.ts'
import { landmarks } from './landmark.ts'

type Measured = PlanAnswer['measurements'][number]

export function spoken({ metres, low, high, atLeast, atMost }: Measured) {
  const least = Math.floor(low * 100 + 1e-6) / 100
  if (atLeast || high === null) return { words: 'at least', size: least.toFixed(2), range: null }
  const range = `${low.toFixed(2)} to ${high.toFixed(2)}`
  return { words: atMost ? 'up to' : '', size: metres.toFixed(2), range }
}

export async function briefPlan(plan: PlanAnswer, scan: Scan, known?: Awaited<ReturnType<typeof landmarks>>) {
  const { camera, heights, floor, issues, unlabelled, reference } = plan
  const points = known ?? (await landmarks(plan, scan))
  const place = (id: string, outline: number[][]) => {
    const point = points.get(id) ?? null
    const middle = [0, 1].map((k) => outline.reduce((sum, end) => sum + end[k], 0) / outline.length)
    const [x, z] = point ? [point[0], point[2]] : middle
    return {
      point: point?.map((v) => Number(v.toFixed(3)) + 0) ?? null,
      inPlan: [x - camera.origin[0], z - camera.origin[1]].map((v) => Math.round(v * camera.pixelsPerMetre)),
    }
  }
  return {
    recordingId: plan.recordingId,
    units: plan.units,
    measurements: plan.measurements.map((m) => {
      const { words, size, range } = spoken(m)
      const say = `${words} ${size} m${range ? `, likely ${range} m` : ''}`.trim()
      return { id: m.id, say, how: m.how, frames: m.source.frames?.best.map((f) => f.index) }
    }),
    walls: plan.walls.map(({ id, from, to, parts }) => ({
      id,
      from,
      to,
      parts: parts.map((p) => p.status),
      ...place(id, [from.at, to.at]),
    })),
    openings: plan.openings.map(({ id, kind, wall, from, to, bottom, top, ...rest }) => ({
      id,
      kind,
      wall,
      bottom,
      top,
      ...('walked' in rest ? { walked: rest.walked } : {}),
      ...place(id, [from, to]),
    })),
    things: [...plan.furniture, ...plan.items].map(({ id, kind, corners, sides, ...rest }) => ({
      id,
      kind,
      ...('on' in rest ? { on: rest.on } : {}),
      sides,
      ...place(id, corners),
    })),
    heights,
    floor,
    issues,
    unlabelled,
    reference,
  }
}
