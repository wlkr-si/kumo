export function owner() {
  let latest = 0
  return {
    take() {
      const mine = ++latest
      return () => mine === latest
    },
    drop() {
      latest++
    },
  }
}
