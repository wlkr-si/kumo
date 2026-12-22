import { asSource, type Source } from '../core/capture.ts'

export type Load<Result> = {
  name: string
  signal: AbortSignal
  abort: () => void
  done: Promise<Result>
  settle: (result: Result) => void
}

export function newLoad<Result>(name: string): Load<Result> {
  const controller = new AbortController()
  let settle: (result: Result) => void = () => {}
  const done = new Promise<Result>((resolve) => {
    settle = resolve
  })
  return { name, signal: controller.signal, abort: () => controller.abort(), done, settle }
}

export function within<T>(signal: AbortSignal, work: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const leave = () => reject(signal.reason)
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave))
    if (signal.aborted) leave()
    else signal.addEventListener('abort', leave, { once: true })
  })
}

export function sourceWithin(signal: AbortSignal, blob: Blob): Source {
  const { size, bytes } = asSource(blob)
  return { size, bytes: (offset, length) => within(signal, bytes(offset, length)) }
}
