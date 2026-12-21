import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const blocks = []
for (let y = 0; y < 9; ++y) {
  for (let x = 0; x < 9; ++x) {
    if (x < 2 || (x >= Math.abs(y - 4) + 2 && x <= Math.abs(y - 4) + 4)) {
      blocks.push(
        `<rect x="${x * 76 + 178}" y="${y * 76 + 178}" width="60" height="60" fill="${x < 2 ? '#f2f5ec' : '#94fcd6'}"/>`,
      )
    }
  }
}
const mark = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><title>Kumo</title><rect width="1024" height="1024" fill="#0b0d0c"/>${blocks.join('')}</svg>`
writeFileSync('web/mark.svg', mark)
execFileSync(
  'magick',
  [
    '-background',
    '#0b0d0c',
    'svg:-',
    '-alpha',
    'off',
    '-type',
    'TrueColor',
    'PNG24:ios/Kumo/Assets.xcassets/AppIcon.appiconset/AppIcon.png',
  ],
  { input: mark },
)
