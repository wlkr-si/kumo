type Block = { i: number; j: number; values: Float64Array }

function dot(a: Float64Array, b: Float64Array) {
  let v = 0
  for (let i = 0; i < a.length; i++) v += a[i] * b[i]
  return v
}

export class Adjustment {
  private coupled = new Map<number, Block>()
  private g: Float64Array
  private diagonal: Float64Array
  constructor(current: Float64Array) {
    this.g = new Float64Array(current.length)
    this.diagonal = new Float64Array(current.length * 4)
    for (let k = 0; k < current.length; k++) {
      const weight = k % 4 === 3 ? 4 : 1
      this.g[k] = -weight * current[k]
      this.diagonal[4 * k + (k % 4)] = weight
    }
  }

  link(left: number, right: number, a: number[], b: number[], r: number, weight: number) {
    const key = left * this.g.length + right
    let block = this.coupled.get(key)
    const i = left * 4,
      j = right * 4
    if (!block) {
      block = { i, j, values: new Float64Array(16) }
      this.coupled.set(key, block)
    }
    const cross = block.values
    const d = this.diagonal
    for (let k = 0; k < 4; k++) {
      const u = weight * a[k],
        v = weight * b[k]
      this.g[i + k] -= u * r
      this.g[j + k] += v * r
      for (let m = 0; m < 4; m++) {
        d[4 * (i + k) + m] += u * a[m]
        d[4 * (j + k) + m] += v * b[m]
        cross[4 * k + m] -= u * b[m]
      }
    }
  }

  private multiply(x: Float64Array, y: Float64Array, blocks: Block[]) {
    const d = this.diagonal
    for (let i = 0; i < x.length; i++) {
      const j = i - (i % 4)
      y[i] = d[4 * i] * x[j] + d[4 * i + 1] * x[j + 1] + d[4 * i + 2] * x[j + 2] + d[4 * i + 3] * x[j + 3]
    }
    for (const { i, j, values: m } of blocks) {
      for (let k = 0; k < 4; k++) {
        const t = k * 4
        const v = x[i + k]
        y[i + k] += m[t] * x[j] + m[t + 1] * x[j + 1] + m[t + 2] * x[j + 2] + m[t + 3] * x[j + 3]
        y[j] += v * m[t]
        y[j + 1] += v * m[t + 1]
        y[j + 2] += v * m[t + 2]
        y[j + 3] += v * m[t + 3]
      }
    }
  }

  solve() {
    const r = this.g
    const blocks = [...this.coupled.values()]
    const x = new Float64Array(r.length)
    const y = new Float64Array(r.length)
    const p = new Float64Array(r.length)
    const inv = Float64Array.from(r, (_, i) => 1 / this.diagonal[4 * i + (i % 4)])
    let previous = 0
    const target = dot(r, r) * 1e-10
    for (let k = 0; k < 180 && dot(r, r) > target; k++) {
      for (let i = 0; i < r.length; i++) y[i] = inv[i] * r[i]
      const z = dot(y, r)
      const beta = previous ? z / previous : 0
      for (let i = 0; i < r.length; i++) p[i] = y[i] + beta * p[i]
      this.multiply(p, y, blocks)
      const step = z / dot(p, y)
      for (let i = 0; i < r.length; i++) {
        x[i] += p[i] * step
        r[i] -= y[i] * step
      }
      previous = z
    }
    return x
  }
}
