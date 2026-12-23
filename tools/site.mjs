import { build } from 'esbuild'

await build({
  entryPoints: ['site/cloud.ts'],
  outfile: 'site/public/cloud.js',
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022', 'safari16'],
})
console.log('kumo · site ready in site/public')
