import type { Frame, Scan } from './capture.ts'

export type Turn = 0 | 90 | 180 | 270
export type Pixel = [number, number]

function turnOf(f: Frame): Turn | null {
  const right = f.pose[1],
    up = f.pose[5]
  if (Math.hypot(right, up) < 0.2) return null
  if (Math.abs(right) > Math.abs(up)) return right > 0 ? 270 : 90
  return up > 0 ? 0 : 180
}

export function uprightTurn(scan: Pick<Scan, 'frames'>, index: number): Turn {
  for (let i = index; i >= 0; i--) {
    const turn = turnOf(scan.frames[i])
    if (turn !== null) return turn
  }
  return 0
}

export function uprightSize(f: Pick<Frame, 'imageWidth' | 'imageHeight'>, turn: Turn): Pixel {
  return turn % 180 ? [f.imageHeight, f.imageWidth] : [f.imageWidth, f.imageHeight]
}

export function toUpright(f: Pick<Frame, 'imageWidth' | 'imageHeight'>, turn: Turn, [x, y]: Pixel): Pixel {
  const right = f.imageWidth - 1,
    bottom = f.imageHeight - 1
  if (turn === 90) return [bottom - y, x]
  if (turn === 180) return [right - x, bottom - y]
  if (turn === 270) return [y, right - x]
  return [x, y]
}

export function toStored(f: Pick<Frame, 'imageWidth' | 'imageHeight'>, turn: Turn, [u, v]: Pixel): Pixel {
  const right = f.imageWidth - 1,
    bottom = f.imageHeight - 1
  if (turn === 90) return [v, bottom - u]
  if (turn === 180) return [right - u, bottom - v]
  if (turn === 270) return [right - v, u]
  return [u, v]
}

export function depthToStored(
  f: Pick<Frame, 'imageWidth' | 'imageHeight' | 'width' | 'height'>,
  [x, y]: Pixel,
): Pixel {
  return [(x * f.imageWidth) / f.width, (y * f.imageHeight) / f.height]
}

export function closeCrop(size: Pixel, [x, y]: Pixel, pixelsPerMetre: number) {
  const side = Math.min(...size, Math.max(260, Math.round(pixelsPerMetre * 0.32)))
  const left = Math.max(0, Math.min(size[0] - side, x - Math.floor(side / 2)))
  const top = Math.max(0, Math.min(size[1] - side, y - Math.floor(side / 2)))
  return [left, top, left + side - 1, top + side - 1]
}
