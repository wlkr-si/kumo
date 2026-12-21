import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { renderKumo } from './studio.mjs'
import { join, resolve } from 'node:path'
const [scan, out, ...flags] = process.argv.slice(2)
if (!out) throw new Error('Use ./kumo blend recording.kumo NEW_DIRECTORY')
const folder = resolve(out)
const root = resolve(import.meta.dirname, '..')
const session = `kumo-${randomUUID().slice(0, 12)}`
function run(cmd, args, input) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || 'Command failed')
  return JSON.parse(r.stdout)
}
mkdirSync(folder, { mode: 0o700 })
const model = run(process.execPath, [
  join(root, 'dist/cli.mjs'),
  'mesh',
  scan,
  join(folder, 'geometry.obj'),
  ...flags,
])
const params = JSON.stringify({ folder, source: model.source })
const code = `${renderKumo.toString()}\nreturn await renderKumo()`
try {
  const r = run(
    'ba',
    ['--session', session, 'script', '--timeout_ms', '300000', '--root', folder, '--params', params, '-'],
    code,
  )
  console.log(JSON.stringify({ result: r.result, warnings: r.warnings, problems: r.problems }, null, 2))
} finally {
  const stop = spawnSync('ba', ['--session', session, 'session.shutdown'], { encoding: 'utf8' })
  if (stop.status !== 0) console.error(`Check Baku session ${session}: ${stop.stderr}`)
}
