import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { layersOf, openLoss, slabLoss } from '../core/network.ts'

const out = process.argv[2]
if (!out) {
  console.error('Use node --experimental-strip-types tools/network.mjs NEW_FOLDER after npm run build.')
  process.exit(2)
}
mkdirSync(out)
const home = mkdtempSync(join(tmpdir(), 'kumo-network-'))
const root = resolve(import.meta.dirname, '..')
const rooms = ['home-1', 'home-2'].map((name) => join(root, 'dist', `${name}.kumo`))

const table = (rows) => console.log(rows.map((row) => `  ${row.join('  ')}`).join('\n'))
console.log('Method against its sources')
const concrete = (metres, gigahertz) => slabLoss([{ of: 'concrete', metres }], gigahertz)
table([
  ['Concrete 0.5 m at 1 GHz, straight on', concrete(0.5, 1).toFixed(1), 'dB, about 18 read off P.2040-4 figure 6'],
  ['Concrete 1.0 m at 1 GHz, straight on', concrete(1, 1).toFixed(1), 'dB, about 34.5 read off P.2040-4 figure 6'],
  ['Free space at 1 m, 2.4 GHz', openLoss(1, 2.4).toFixed(1), 'dB, 40.1 from 20 log(4 pi d f / c)'],
  ['Concrete 0.1 m at 2.4 GHz', slabLoss(layersOf('concrete', 0.1), 2.4).toFixed(1), 'dB, 10 per concrete wall in P.1238-13 table 5'],
  ['Concrete 0.1 m at 5.2 GHz', slabLoss(layersOf('concrete', 0.1), 5.2).toFixed(1), 'dB, 13 per concrete wall in P.1238-13 table 5'],
])

const entry = { at: 'home-1/table-1', known: 'told' }
const first = { at: 'home-1/table-1' }
const each = { name: 'One in each room', routers: [first, { at: 'home-1/table-2' }] }
const longer = {
  targets: ['Room 2'],
  entry,
  layouts: [{ name: 'Both in Room 1', routers: [first, { at: 'home-1/object-4', height: 0.5 }] }, each],
}
const wall = {
  targets: [{ at: '0.9,-1.0', name: 'Desk by the wall', within: 0.6 }],
  equipment: { band: '6' },
  entry,
  layouts: [
    { name: 'Behind the wall', routers: [first, { at: '-0.4,-1.15', height: 1 }] },
    { name: 'Across the room', routers: each.routers },
  ],
}
const readings = (levels) =>
  ['-3,0', '-1.5,0.3', '1,-0.6', '2,-0.5', '3.2,0.2'].map((at, n) => ({
    at,
    router: 'home-1/table-1',
    time: `2026-12-24T18:1${n}:00Z`,
    device: 'Synthetic phone',
    band: '5',
    dbm: levels[n],
    synthetic: true,
  }))
const cases = {
  'longer-cable': longer,
  'uncertain-wall': wall,
  'wall-known': { ...wall, walls: [{ id: 'home-1/wall-1', is: ['concrete'], because: 'Synthetic: someone knocked on it' }] },
  'readings-fit': { ...longer, readings: readings([-35, -31, -46, -49, -44]) },
  'readings-contradict': { ...longer, readings: readings([-33, -35, -72, -75, -78]) },
  'other-equipment': { ...longer, layouts: [longer.layouts[0], { ...each, equipment: { powerDbm: 30 } }] },
  'room-not-joined': { ...longer, targets: ['equipment-1/table-1'] },
}
for (const [name, network] of Object.entries(cases)) {
  const file = join(out, `${name}.json`)
  writeFileSync(file, `${JSON.stringify(network, null, 2)}\n`)
  const own = name === 'room-not-joined' ? [...rooms, join(root, 'dist', 'equipment-1.kumo')] : rooms
  const args = ['network', ...own, '--file', file, join(out, `${name}.png`), '--json']
  let answer
  try {
    answer = execFileSync(join(root, 'kumo'), args, { env: { ...process.env, KUMO_HOME: home } }).toString()
  } catch (error) {
    answer = error.stdout.toString()
  }
  writeFileSync(join(out, `${name}.answer.json`), answer)
  const { error, ranking, layouts, readings: measured } = JSON.parse(answer)
  console.log(`\n${name}`)
  if (error) {
    console.log(`  Refused, ${error.code}. ${error.message}`)
    continue
  }
  table([
    [ranking.result, ranking.reason ?? '', ranking.wins.map((w) => `${w.layout} ${w.share}`).join(', '), `lead ${ranking.leadDb} dB`],
    ...layouts.map((l) => [`${l.name}: cable ${l.cableMetres} m. ${l.targets.map((t) => `${t.target} estimated ${t.estimatedDbm} (${t.low} to ${t.high}) dBm`).join(", ")}`]),
    ...(measured.verdict ? [[`${measured.count} synthetic readings: ${measured.verdict}, differences ${measured.points.map((p) => p.residual).join(", ")} dB`]] : []),
  ])
}
rmSync(home, { recursive: true, force: true })
