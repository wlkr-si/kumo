import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

mkdirSync('dist', { recursive: true })
mkdirSync('.build', { recursive: true })
const read = (p) => readFileSync(p, 'utf8')
const base64 = (p) => readFileSync(p).toString('base64')
const font = (n) => `node_modules/@fontsource-variable/${n}`
const woff = (n) => base64(`${font(n)}/files/${n}-latin-wght-normal.woff2`)
if (
  !existsSync('.build/fixture') ||
  ['tools/Fixture.swift', 'shared/Recording.swift'].some(
    (f) => statSync(f).mtimeMs > statSync('.build/fixture').mtimeMs,
  )
) {
  execFileSync(
    'xcrun',
    ['swiftc', '-O', '-o', '.build/fixture', 'shared/Recording.swift', 'tools/Fixture.swift'],
    { stdio: 'inherit' },
  )
}
const dest = `.build/fixture-${randomUUID()}.kumo`
execFileSync('.build/fixture', [dest], { stdio: 'inherit' })
const fixture = gzipSync(readFileSync(dest)).toString('base64')
renameSync(dest, 'dist/office.kumo')
if (!existsSync('.build/clip') || statSync('tools/Clip.swift').mtimeMs > statSync('.build/clip').mtimeMs) {
  execFileSync(
    'xcrun',
    ['swiftc', '-O', '-parse-as-library', '-o', '.build/clip', 'tools/Clip.swift'],
    { stdio: 'inherit' },
  )
}
execFileSync('.build/clip', ['dist'], { stdio: 'inherit' })
const fragmented = readFileSync('dist/clip-fragmented.mp4')
writeFileSync('dist/clip-fragmented-cut.mp4', fragmented.subarray(0, -1))
if (
  !existsSync('.build/continuous') ||
  [
    'tools/Continuous.swift',
    'shared/Capture.swift',
    'shared/Mcap.swift',
    'shared/Continuous.swift',
  ].some((f) => statSync(f).mtimeMs > statSync('.build/continuous').mtimeMs)
) {
  copyFileSync('tools/Continuous.swift', '.build/ContinuousTool.swift')
  execFileSync(
    'xcrun',
    [
      'swiftc',
      '-O',
      '-parse-as-library',
      '-o',
      '.build/continuous',
      'shared/Capture.swift',
      'shared/Mcap.swift',
      'shared/Continuous.swift',
      '.build/ContinuousTool.swift',
    ],
    { stdio: 'inherit' },
  )
}
execFileSync('.build/continuous', ['dist'], { stdio: 'inherit' })
if (!existsSync('.build/frame') || statSync('tools/Frame.swift').mtimeMs > statSync('.build/frame').mtimeMs) {
  execFileSync(
    'xcrun',
    ['swiftc', '-O', '-parse-as-library', '-o', '.build/frame', 'tools/Frame.swift'],
    { stdio: 'inherit' },
  )
}
const frameTemp = `dist/.kumo-frame-${randomUUID()}`
copyFileSync('.build/frame', frameTemp)
chmodSync(frameTemp, 0o755)
renameSync(frameTemp, 'dist/kumo-frame')
if (!existsSync('.build/picture') || statSync('tools/Picture.swift').mtimeMs > statSync('.build/picture').mtimeMs) {
  execFileSync('xcrun', ['swiftc', '-O', '-o', '.build/picture', 'tools/Picture.swift'], { stdio: 'inherit' })
}
const pictureTemp = `dist/.kumo-picture-${randomUUID()}`
copyFileSync('.build/picture', pictureTemp)
chmodSync(pictureTemp, 0o755)
renameSync(pictureTemp, 'dist/kumo-picture')
await build({
  entryPoints: ['cli/main.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: 'dist/cli.mjs',
})
async function bundle(entry, define = {}) {
  const built = await build({
    entryPoints: [entry],
    write: false,
    format: 'iife',
    minify: true,
    legalComments: 'none',
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    define,
  })
  return built.outputFiles[0].text
}
const worker = await bundle('web/worker.ts')
const script = await bundle('web/main.ts', { workerText: JSON.stringify(worker) })
const style = read('web/style.css')
  .replace('SPACE_FONT', woff('space-grotesk'))
  .replace('JET_FONT', woff('jetbrains-mono'))
const licenses = [
  'node_modules/three/LICENSE',
  `${font('space-grotesk')}/LICENSE`,
  `${font('jetbrains-mono')}/LICENSE`,
]
  .map(read)
  .join('\n\n')
const result = read('web/index.html')
  .replaceAll('MARK_DATA', `data:image/svg+xml;base64,${base64('web/mark.svg')}`)
  .replace(/<style id="style">\s*<\/style>/, () => `<style>${style}</style>`)
  .replace('KUMO_FIXTURE', () => fixture)
  .replace(
    /<script id="application">\s*<\/script>/,
    () => `<script>${script.replaceAll(/<\/script/gi, '<\\/script')}</script>`,
  )
  .replace(
    '</body>',
    () =>
      `<template id="licenses">${licenses.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</template></body>`,
  )
writeFileSync('dist/index.html', result)
console.log(`kumo · offline viewer ready · ${(Buffer.byteLength(result) / 1e6).toFixed(2)} MB`)
