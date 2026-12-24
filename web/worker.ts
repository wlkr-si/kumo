import { asSource, RecordingError, type Scan } from '../core/capture.ts'
import { cloud, damagedNote, damagedSections, roomSurface, surface } from '../core/geometry.ts'
import { readObjects } from '../core/object.ts'
import type { OpenedScan } from '../core/recording.ts'
import { meshView, roomCloud, roomView } from '../core/view.ts'

export type Job = { file: Blob; index: Omit<Scan, 'source'> } & (
  | { kind: 'room' }
  | { kind: 'mesh'; filter: string }
  | { kind: 'export'; confidence: number }
  | { kind: 'objects'; opened: OpenedScan }
)

async function run(job: Job, progress: (n: number, total: number) => void) {
  const scan: Scan = { ...job.index, source: asSource(job.file) }
  if (job.kind === 'objects') return { objects: await readObjects(job.opened, scan) }
  if (job.kind === 'mesh') return { mesh: await surface(scan, job.filter) }
  if (job.kind === 'export') return { cloud: await cloud(scan, { confidence: job.confidence, progress }) }
  const room = scan.frames.length ? await roomCloud(scan, { progress }) : null
  const mesh = scan.meshes.length ? await roomSurface(scan) : null
  const view = room?.radii.length ? roomView(room, mesh) : mesh?.categories.length ? meshView(mesh) : null
  const damaged = await damagedSections(scan)
  return { room, mesh, view, notes: damaged ? [damagedNote(damaged)] : [] }
}
export type Done = Partial<{
  room: Awaited<ReturnType<typeof roomCloud>> | null
  mesh: Awaited<ReturnType<typeof surface>> | null
  view: ReturnType<typeof roomView> | null
  notes: string[]
  cloud: Awaited<ReturnType<typeof cloud>>
  objects: Awaited<ReturnType<typeof readObjects>>
}>

self.onmessage = async (event: MessageEvent<Job>) => {
  try {
    const done = await run(event.data, (n, total) => {
      if (n % 10 === 0) self.postMessage({ progress: n / total })
    })
    const buffers = Object.values(done).flatMap((part) =>
      Object.values(part ?? {}).flatMap((v) => (ArrayBuffer.isView(v) ? [v.buffer as ArrayBuffer] : [])),
    )
    self.postMessage({ done }, { transfer: [...new Set(buffers)] })
  } catch (e) {
    self.postMessage({
      error: e instanceof Error ? e.message : 'Could not read the recording.',
      issue: e instanceof RecordingError ? e.issue : undefined,
    })
  }
}
