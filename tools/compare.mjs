import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { plainName } from '../core/continuous.ts'
import { readMessage } from '../core/mcap.ts'
import { decodeBytesField, decodeFields, decodeVarintField, lastField } from '../core/protobuf.ts'
import { openRecording } from '../core/recording.ts'

const usage = 'npm run --silent compare -- PACKAGE MCAP [--samples N] [--cuts N]'
const round = (n) => Math.round(n * 1000) / 1000

function fail(code, message) {
  throw Object.assign(new Error(message), { failure: { code, message } })
}

function options() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      samples: { type: 'string', default: '10' },
      cuts: { type: 'string', default: '3' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) return null
  if (
    positionals.length !== 2 ||
    ![values.samples, values.cuts].every((n) => /^[1-9]\d*$/.test(n) && Number.isSafeInteger(+n))
  )
    fail('usage', usage)
  return { paths: positionals.map((p) => resolve(p)), samples: +values.samples, cuts: +values.cuts }
}

async function source(path) {
  const info = await lstat(path)
  if (!info.isFile()) fail('invalid_input', 'Choose regular recording files without symbolic links.')
  const file = await openAsBlob(path)
  return {
    size: file.size,
    bytes: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  }
}

async function recording(path, layout) {
  const input =
    layout === 'mcap'
      ? await source(path)
      : {
          kind: 'directory',
          async entry(name) {
            if (!plainName(name)) fail('invalid_manifest', 'Expected plain package member names.')
            try {
              return await source(join(path, name))
            } catch (e) {
              if (e.code === 'ENOENT') return null
              throw e
            }
          },
        }
  const opened = await openRecording(input, { video: true, continuous: true })
  const unavailable = opened.streams.find((s) => s.streamId === 'image')?.unavailable
  if (
    opened.continuous?.layout !== layout ||
    (unavailable && !(opened.status === 'partial' && unavailable === 'missing_image'))
  )
    fail('missing_video', 'Choose a package and a standalone Kumo MCAP that both contain H.264 images.')
  return { path, opened, images: opened.continuous.streams.get('image').samples }
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 150000 })
  if (result.error || result.signal)
    fail('command_failed', `Check that ${command} is installed and can finish reading this input.`)
  return {
    ok: result.status === 0,
    diagnostics: Boolean(result.stderr.trim()),
    json: result.stdout ? JSON.parse(result.stdout) : null,
  }
}

async function nativePlayback(file, dir) {
  const png = join(dir, 'native.png')
  const av = run('dist/kumo-frame', ['--input', file, '--time-value', '0', '--time-scale', '1', '--out', png])
  await rm(png, { force: true })
  const probe = run('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'format=format_name:stream=codec_name',
    '-of',
    'json',
    file,
  ])
  return {
    avFoundationFrameAtZero: av.ok,
    avFoundationError: av.json?.error?.code ?? null,
    ffprobeFormat: probe.json?.format?.format_name ?? null,
    ffprobeDiagnostics: probe.diagnostics,
    ffprobeVideoCodec: probe.ok ? (probe.json?.streams?.[0]?.codec_name ?? null) : null,
  }
}

function indices(length, n) {
  if (!length) return []
  let seed = 0x4b554d4f
  const pool = Array.from({ length }, (_, i) => i)
  return Array.from({ length: n }, (_, i) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const left = length - (i % length)
    const j = Math.floor((seed / 2 ** 32) * left)
    const index = pool[j]
    pool[j] = pool[left - 1]
    pool[left - 1] = index
    return index
  })
}

async function seek({ path, opened }, dir, indexes) {
  const png = join(dir, 'seek.png')
  const times = []
  const hashes = []
  for (const index of indexes) {
    const start = performance.now()
    const result = run('./kumo', ['frame', path, png, '--time', `${opened.timeline.starts[index]}e-9`])
    times.push(performance.now() - start)
    if (!result.ok || result.json?.sample?.index !== index)
      fail(
        result.json?.error?.code ?? 'wrong_frame',
        `Could not retrieve ${opened.format} image ${index}. Run ./kumo describe on this input.`,
      )
    hashes.push(
      createHash('sha256')
        .update(await readFile(png))
        .digest('hex'),
    )
    await rm(png)
  }
  times.sort((a, b) => a - b)
  const n = times.length
  return {
    hashes,
    seekMs: {
      calls: n,
      median: round((times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2),
      p95: round(times[Math.ceil(n * 0.95) - 1]),
    },
  }
}

function recovered({ path, images }, reference) {
  const { ok, json } = run('./kumo', ['describe', path])
  if (!ok) fail(json?.error?.code ?? 'unreadable', 'Cannot describe the interrupted recording.')
  return {
    status: json.status,
    counts: Object.fromEntries(json.streams.map((s) => [s.streamId, s.sampleCount])),
    exactImages: images.filter(
      (s, i) => s.movie?.exact !== false && (!reference || reference[i]?.captureNs === s.captureNs),
    ).length,
    issues: json.issues.map((i) => i.code),
  }
}

async function recovery(item, dir, replay) {
  if (!replay) return item.opened.status === 'partial' ? [{ source: 'input', ...recovered(item) }] : []
  const layout = item.opened.continuous.layout
  const results = []
  const target = join(dir, 'writer')
  for (const offset of replay.offsets) {
    const proc = spawnSync(
      '.build/continuous',
      [target, '--kill-replay', replay.movie, layout, String(offset)],
      { timeout: 30000 },
    )
    if (proc.error || proc.signal !== 'SIGKILL')
      fail(
        'replay_failed',
        'Run npm run build and compare the generated continuous pair. Expected SIGKILL during replay.',
      )
    const output = join(target, layout === 'package' ? 'replay.kumoc' : 'replay.mcap')
    const interrupted = await recording(output, layout)
    results.push({ source: 'SIGKILL', offsetNs: offset, ...recovered(interrupted, item.images) })
    await rm(target, { recursive: true })
  }
  return results
}

function protobufTime(bytes) {
  const timestamp = lastField(decodeFields(bytes), 1)
  if (!timestamp) return null
  const fields = decodeFields(decodeBytesField(timestamp))
  const part = (n) => {
    const field = lastField(fields, n)
    return field ? decodeVarintField(field) : 0n
  }
  return part(1) * 1000000000n + part(2)
}

function errorRange() {
  return { compared: 0, maxErrorNs: null }
}

function compareTime(range, a, b) {
  if (a == null || b == null) return
  range.compared++
  range.maxErrorNs = Math.max(range.maxErrorNs ?? 0, Math.abs(Number(a - b)))
}

function movieTime(origin, movie) {
  const scale = BigInt(movie.scale)
  return origin + (BigInt(movie.value) * 1000000000n + scale / 2n) / scale
}

function writerMetrics(events) {
  const event = events.findLast((e) => e.kind === 'metrics' && e.detail.schema === 'kumo.metrics/1')
  if (!event) return null
  try {
    return JSON.parse(event.detail.metrics, (_, value) =>
      typeof value === 'object' || Number.isFinite(value) ? value : undefined,
    )
  } catch {
    fail('invalid_metrics', 'The kumo.metrics/1 event must contain JSON in detail.metrics.')
  }
}

async function inventory({ opened, images }) {
  const { sensors, origin } = opened.continuous
  const { source, mcap } = sensors
  const members = Object.fromEntries(opened.files.map((f) => [f.name, f.size]))
  const bytes = Object.values(members).reduce((sum, n) => sum + n, 0)
  const seconds = opened.span ? opened.span[1] - opened.span[0] : 0
  const streams = {}
  for (const stream of opened.streams) {
    const { streamId, sampleCount, rate, drops } = stream
    const samples = opened.continuous.streams.get(streamId).samples
    streams[streamId] = {
      count: sampleCount,
      firstNs: sampleCount ? String(samples[0].captureNs) : null,
      lastNs: sampleCount ? String(samples.at(-1).captureNs) : null,
      observedHz: rate?.hz ?? null,
      perSecond: seconds > 0 ? round(sampleCount / seconds) : null,
      drops: drops.total,
      bytes: 0,
    }
  }
  const pkg = opened.format === 'KUMOC'
  const imageTiming = errorRange()
  const messages = []
  for (const [id, list] of mcap.messages) {
    if (!Object.hasOwn(streams, mcap.channels.get(id).topic)) continue
    for (const ref of list) messages.push(ref)
  }
  const offset = (ref) => ref.location.chunk?.offset ?? ref.offset
  messages.sort((a, b) => offset(a) - offset(b))
  for (const ref of messages) {
    const topic = mcap.channels.get(ref.channelId).topic
    const data = await readMessage(source, mcap, ref)
    streams[topic].bytes += data.length
    if (topic === 'image' && !pkg) compareTime(imageTiming, ref.logTime, protobufTime(data))
  }
  if (pkg) {
    streams.image.indexBytes = streams.image.bytes
    for (const sample of images) {
      streams.image.bytes += sample.movie.bytes
      if (sample.movie.exact) compareTime(imageTiming, sample.captureNs, movieTime(origin, sample.movie))
    }
  }
  return {
    status: opened.status,
    issues: opened.issues.map((i) => i.code),
    members,
    bytes,
    seconds,
    bytesPerSecond: seconds > 0 ? round(bytes / seconds) : null,
    streams,
    overheadBytes: bytes - Object.values(streams).reduce((sum, s) => sum + s.bytes, 0),
    [pkg ? 'indexVsMovie' : 'logVsProtobuf']: imageTiming,
    writerMetrics: writerMetrics(opened.continuous.events),
  }
}

async function measure(item, indexes, replay) {
  const dir = await mkdtemp(join(dirname(item.path), '.kumo-compare-'))
  try {
    const report = await inventory(item)
    const video = item.opened.continuous.videoFile
    report.recovery = await recovery(item, dir, replay)
    if (!item.images.length) return { report: { ...report, native: null, seekMs: null }, hashes: [] }
    report.native = await nativePlayback(video ? join(item.path, video) : item.path, dir)
    const { hashes, seekMs } = await seek(item, dir, indexes)
    report.seekMs = seekMs
    return { report, hashes }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function compare({ paths, samples, cuts }) {
  const pkg = await recording(paths[0], 'package')
  const mcap = await recording(paths[1], 'mcap')
  const common = Math.min(pkg.images.length, mcap.images.length)
  const paired =
    common > 0 &&
    [pkg, mcap].every((item) => item.opened.capture.source === 'synthetic') &&
    pkg.opened.capture.created === mcap.opened.capture.created
  const replay = paired
    ? {
        movie: join(pkg.path, pkg.opened.continuous.videoFile),
        offsets: Array.from({ length: cuts }, (_, i) =>
          Math.floor(
            Math.min(pkg.opened.continuous.spanNs[1], mcap.opened.continuous.spanNs[1]) *
              ((i + 1) / (cuts + 1)),
          ),
        ),
      }
    : null
  const indexes = indices(paired ? common : pkg.images.length, samples)
  const a = await measure(pkg, indexes, replay)
  const b = await measure(mcap, paired ? indexes : indices(mcap.images.length, samples), replay)
  const report = { mode: paired ? 'synthetic' : 'independent', package: a.report, mcap: b.report }
  if (paired) {
    const indexVsLog = errorRange()
    const movieVsLog = errorRange()
    for (let i = 0; i < common; i++) {
      const { captureNs, movie } = pkg.images[i]
      const log = mcap.images[i].captureNs
      if (movie.exact) compareTime(indexVsLog, captureNs, log)
      compareTime(movieVsLog, movieTime(pkg.opened.continuous.origin, movie), log)
    }
    const frames = indexes.map((index, i) => ({
      index,
      packageSha256: a.hashes[i],
      mcapSha256: b.hashes[i],
      equal: a.hashes[i] === b.hashes[i],
    }))
    report.comparison = {
      countsEqual: Object.keys(a.report.streams).every(
        (id) => a.report.streams[id].count === b.report.streams[id].count,
      ),
      indexVsLog,
      movieVsLog,
      pngsEqual: frames.every((f) => f.equal),
      frames,
    }
  }
  return report
}

try {
  const args = options()
  console.log(
    JSON.stringify(args ? await compare(args) : { usage, defaults: { samples: 10, cuts: 3 } }, null, 2),
  )
} catch (e) {
  const usageError = e.code?.startsWith('ERR_PARSE_ARGS') || e.failure?.code === 'usage'
  const error = usageError
    ? { code: 'usage', message: usage }
    : (e.failure ?? {
        code: e.issue?.code ?? e.code ?? 'comparison_failed',
        message:
          'Check the package, standalone MCAP and writable parent folders. Run npm run build before comparing.',
      })
  console.log(JSON.stringify({ error }))
  process.exitCode = usageError ? 2 : 1
}
