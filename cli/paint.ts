import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { deflateRawSync } from 'node:zlib'
import type { Patch } from '../core/detailmap.ts'
import { Refusal } from '../core/select.ts'
import { texels } from '../core/texels.ts'
import { textureStream } from './draw.ts'

type Task = {
  bytes: Uint8Array
  texture: NonNullable<Patch['texture']>
  indices: Uint32Array
  balance: Parameters<typeof texels>[3]
  retain: boolean
  visible: boolean
}

function localPainter() {
  const stream = textureStream()
  async function submit({ bytes, texture, indices, balance, retain, visible }: Task) {
    const raw = await stream.decode(bytes)
    const picture = texels(raw, texture, indices, balance)
    const jpeg = stream.encode(picture)
    const packed = retain ? deflateRawSync(picture.rgba, { level: 1 }) : null
    return { jpeg: await jpeg, picture: visible ? picture : null, packed }
  }
  return { submit, close: stream.close }
}

type Painter = ReturnType<typeof localPainter>
type Painted = Awaited<ReturnType<Painter['submit']>>
type Reply = { done: Painted } | { failed: Refusal['issue'] & { details: Refusal['details'] } }

if (!isMainThread && workerData?.paint && parentPort) {
  const port = parentPort
  const local = localPainter()
  port.on('message', async (task: Task | null) => {
    if (!task) {
      await local.close()
      port.close()
      return
    }
    try {
      const done = await local.submit(task)
      port.postMessage({ done }, done.picture ? [done.picture.rgba.buffer as ArrayBuffer] : [])
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
      port.postMessage({ failed: { ...error.issue, details: error.details } })
    }
  })
}

const paintModule = new URL('./paint.mjs', import.meta.url)

function remotePainter(): Painter {
  const worker = new Worker(paintModule, {
    workerData: { paint: true },
    resourceLimits: { maxYoungGenerationSizeMb: 6 },
  })
  let stopped: Error | undefined
  let fail: ((reason: Error) => void) | undefined
  function stop(error: Error) {
    stopped = error
    fail?.(error)
  }
  worker.once('error', stop)
  const closed = new Promise<void>((resolve) =>
    worker.once('exit', () => {
      stop(new Error('A texture worker stopped early.'))
      resolve()
    }),
  )
  function submit(input: Task) {
    return new Promise<Painted>((resolve, reject) => {
      if (stopped) return reject(stopped)
      fail = reject
      worker.once('message', (reply: Reply) => {
        fail = undefined
        if ('done' in reply) return resolve(reply.done)
        const { code, message, kind, details } = reply.failed
        reject(new Refusal(code, message, kind, details))
      })
      const bytes = input.bytes
      if (bytes.byteLength !== bytes.buffer.byteLength) input.bytes = Uint8Array.from(bytes)
      worker.postMessage(input)
    })
  }
  return {
    submit,
    close() {
      if (!stopped) worker.postMessage(null)
      return closed
    },
  }
}

export function surfaceWorkers(pixels = 0) {
  const memory = process.availableMemory()
  if (memory < 4 * 2 ** 30) return 1
  const roomy = memory >= 6 * 2 ** 30
  const limit = pixels ? Math.floor((roomy ? 12_000_000 : 10_000_000) / pixels) : Infinity
  return Math.max(1, Math.min(roomy ? 4 : 3, Math.floor(availableParallelism() / 2), limit))
}

export async function paintGroups(
  groups: Patch[],
  show: (index: number, patch: Patch, submit: Painter['submit']) => Promise<void>,
) {
  let pixels = 0
  for (const { texture } of groups) {
    if (!texture) continue
    const { imageWidth, imageHeight } = texture.source
    pixels = Math.max(pixels, imageWidth * imageHeight)
  }
  const count = Math.min(groups.length, surfaceWorkers(pixels))
  const separate = groups.length >= 6 && pixels >= 1_000_000 && existsSync(paintModule)
  const queue = groups.entries()
  const failures: { index: number; error: unknown }[] = []
  async function run(_: unknown, lane: number) {
    let helper: Painter | undefined
    try {
      for (const [index, patch] of queue) {
        if (failures.length) return
        try {
          if (!patch.texture) continue
          helper ??= separate && lane > 0 ? remotePainter() : localPainter()
          await show(index, patch, helper.submit)
        } catch (error) {
          failures.push({ index, error })
          return
        }
      }
    } finally {
      await helper?.close()
    }
  }
  await Promise.all(Array.from({ length: count }, run))
  if (failures.length) throw failures.sort((a, b) => a.index - b.index)[0].error
}
