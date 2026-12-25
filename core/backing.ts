import type { XYZ } from './capture.ts'
import type { Named } from './things.ts'

type Face = (p: XYZ, reach: number) => boolean

const beyondEnd = 0.1

export function shellOf({ plan }: Named): Face[] {
  const floors = plan.floors.map(
    ({ height }): Face =>
      ([, y], reach) =>
        y < height + reach && y > height - 0.3,
  )
  const { ceiling } = plan.heights
  const above: Face[] = ceiling === null ? [] : [([, y], reach) => y > ceiling - reach]
  const walls = plan.walls.map(({ from, to, facing }): Face => {
    const [a, b] = [from.at, to.at]
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    const u = [(b[0] - a[0]) / long, (b[1] - a[1]) / long]
    return ([x, , z], reach) => {
      const along = (x - a[0]) * u[0] + (z - a[1]) * u[1]
      if (along < -beyondEnd || along > long + beyondEnd) return false
      const off = (x - a[0]) * facing[0] + (z - a[1]) * facing[1]
      return off < reach && off > -0.3
    }
  })
  return [...floors, ...above, ...walls]
}

function facesOf({ things }: Named, besides: number): Face[] {
  return things.flatMap(({ box: { base, width, height, depth, yawDegrees } }, k): Face[] => {
    if (k === besides) return []
    const a = (yawDegrees * Math.PI) / 180
    const [c, s] = [Math.cos(a), Math.sin(a)]
    return [
      (p, reach) => {
        const [dx, dz] = [p[0] - base[0], p[2] - base[2]]
        const within = [
          width / 2 - Math.abs(dx * c - dz * s),
          depth / 2 - Math.abs(dx * s + dz * c),
          height / 2 - Math.abs(p[1] - base[1] - height / 2),
        ]
        return within.every((v) => v > -reach) && within.some((v) => v < reach)
      },
    ]
  })
}

export function backing(own: Named, besides: number, other: Named, toOther: (p: XYZ) => XYZ) {
  const [near, far] = [[...shellOf(own), ...facesOf(own, besides)], shellOf(other)]
  return (p: XYZ, reach: number) =>
    near.some((face) => face(p, reach)) || far.some((face) => face(toOther(p), reach))
}
