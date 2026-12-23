import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FULL = 100_000
const SMALL = 48_000
const SAMPLES = process.argv[2] ?? '400'
const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'kumo-site-'))
const at = (name) => join(work, name)

try {
  execFileSync(here('../kumo'), ['points', here('../dist/office.kumo'), at('office.ply'), '--voxel', '0.012', '--confidence', '2'])
  const ply = readFileSync(at('office.ply'))
  const end = ply.indexOf('end_header\n') + 11
  const total = Number(/element vertex (\d+)/.exec(ply.subarray(0, end).toString())[1])
  const stride = (ply.length - end) / total
  const read = (i) => [0, 4, 8].map((k) => ply.readFloatLE(end + i * stride + k))

  let seed = 4
  const random = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const shuffle = (list) => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[list[i], list[j]] = [list[j], list[i]]
    }
    return list
  }
  const things = []
  const shell = []
  for (let i = 0; i < total; i++) {
    const [x, y, z] = read(i)
    ;(z < -1.735 || x < -2.33 || y < 0.022 ? shell : things).push(i)
  }
  const picked = shuffle([...things, ...shuffle(shell).slice(0, FULL - things.length)]).map(read)

  writeFileSync(at('points.f32'), Buffer.from(new Float32Array(picked.flat()).buffer))
  writeFileSync(at('boxes.txt'), JSON.parse(readFileSync(here('room.json'), 'utf8')).map((box) => box.join(' ')).join('\n'))
  execFileSync('clang++', ['-std=c++17', '-O3', '-ffast-math', here('light.cpp'), '-o', at('light')])
  execFileSync(at('light'), [at('boxes.txt'), at('points.f32'), SAMPLES, at('light.f32')])
  const raw = readFileSync(at('light.f32'))
  const light = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4)

  const byte = (value, scale) => Math.round(Math.sqrt(Math.min(1, Math.max(0, value * scale))) * 255)
  const pack = (count) => {
    const out = Buffer.alloc(count * 12)
    for (let i = 0; i < count; i++) {
      picked[i].forEach((value, k) => { out.writeInt16LE(Math.round(value * 8000), (i * 3 + k) * 2) })
      const [side, sky, ...suns] = light.subarray(i * 6, i * 6 + 6)
      out.set([side, byte(sky, 0.55), ...suns.map((value) => byte(value, 2.2))], count * 6 + i * 6)
    }
    return out
  }
  writeFileSync(here('public/points.bin'), pack(FULL))
  writeFileSync(here('public/points-small.bin'), pack(SMALL))
  console.log(`${total} points in the scan, ${FULL} and ${SMALL} packed`)
} finally {
  rmSync(work, { recursive: true })
}
