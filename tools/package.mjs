import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

const manifest = [
  'README.md',
  'AGENTS.md',
  'LICENSE',
  'docs/build.md',
  'docs/roadmap.md',
  'docs/recording.md',
  'docs/field.md',
  'docs/ask.md',
  'docs/view.md',
  'docs/detail.md',
  'docs/model.md',
  'docs/home.md',
  'docs/align.md',
  'docs/rooms.md',
  'docs/connect.md',
  'kumo',
  'dist/cli.mjs',
  'dist/paint.mjs',
  'dist/kumo-frame',
  'dist/kumo-picture',
  'dist/index.html',
  'dist/walk.html',
  'dist/home.html',
  'dist/detail.html',
  'dist/model.html',
  'dist/office.kumo',
  'tools/blend.mjs',
  'tools/studio.mjs',
]
const report = JSON.parse(execFileSync('./kumo', ['inspect', 'dist/office.kumo'], { encoding: 'utf8' }))
if (
  report.source !== 'synthetic' ||
  report.device !== 'Kumo reference office' ||
  report.status !== 'Complete'
)
  throw new Error('Only package a freshly generated reference office.')
const staging = mkdtempSync('.build/package-')
try {
  for (const file of manifest) {
    const dest = join(staging, 'kumo', file)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(file, dest)
  }
  execFileSync('zip', ['-q', '-X', '-r', 'Kumo-Mac.zip', 'kumo'], { cwd: staging })
  renameSync(join(staging, 'Kumo-Mac.zip'), 'dist/Kumo-Mac.zip')
  copyFileSync('dist/index.html', 'dist/Kumo.html')
} finally {
  rmSync(staging, { recursive: true, force: true })
}
console.log('Offline viewer and Mac tools ready in dist')
