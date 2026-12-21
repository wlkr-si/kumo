import { asSource, type Scan } from '../core/capture.ts'
import { cloud, surface } from '../core/geometry.ts'
import type { Settings } from '../core/geometry.ts'

export type Job = {
  file: Blob
  index: Omit<Scan, 'source'>
  mode: 'mesh' | 'points'
  filter: string
  options: Settings
}

self.onmessage = async (event: MessageEvent<Job>) => {
  const { file, index, mode, filter, options } = event.data
  const source = asSource(file)
  const scan = { ...index, source }
  try {
    if (mode === 'mesh') {
      const mesh = await surface(scan, filter)
      self.postMessage(
        { mesh },
        { transfer: [mesh.positions.buffer, mesh.indices.buffer, mesh.categories.buffer] },
      )
    } else {
      const result = await cloud(scan, {
        ...options,
        progress: (n, total) => {
          if (n % 20 === 0) self.postMessage({ progress: [n, total] })
        },
      })
      self.postMessage(
        { cloud: result },
        {
          transfer: [
            result.positions.buffer,
            result.colors.buffer,
            result.confidence.buffer,
            result.hits.buffer,
          ],
        },
      )
    }
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : 'Could not open recording.' })
  }
}
