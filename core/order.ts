export function selectInPlace(values: Float32Array | Float64Array, target: number, n = values.length) {
  if (!n) return 0
  for (let i = 0; i < n; i++)
    if (!Number.isFinite(values[i]) || Object.is(values[i], -0)) return values.subarray(0, n).sort()[target]
  let lo = 0,
    hi = n - 1
  let budget = 4 * n
  while (hi - lo > 18 && budget > hi - lo) {
    budget -= hi - lo
    const mid = (lo + hi) >> 1
    const pivot = values[mid]
    let a = lo,
      b = hi
    while (a <= b) {
      while (values[a] < pivot) a++
      while (values[b] > pivot) b--
      if (a > b) break
      const temp = values[a]
      values[a++] = values[b]
      values[b--] = temp
    }
    if (target <= b) hi = b
    else if (target >= a) lo = a
    else return values[target]
  }
  values.subarray(lo, hi + 1).sort()
  return values[target]
}
