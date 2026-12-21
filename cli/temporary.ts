import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function withTemporaryDirectory<T>(prefix: string, work: (directory: string) => Promise<T>) {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  const cleanup = () => rmSync(directory, { recursive: true, force: true })
  const stop = (code: number) => () => {
    try {
      cleanup()
    } finally {
      process.exit(code)
    }
  }
  const handlers = { SIGHUP: stop(129), SIGINT: stop(130), SIGTERM: stop(143) }
  try {
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler)
    chmodSync(directory, 0o700)
    return await work(directory)
  } finally {
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler)
    cleanup()
  }
}
