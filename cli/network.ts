import { createHash } from 'node:crypto'
import { extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { svg } from '../core/drawing.ts'
import { drawNetworks } from '../core/drawnetwork.ts'
import { type Cable, compareNetworks, intoRecording, type NetworkRequest, readNetwork } from '../core/network.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { checkRoute, routeGeometry } from '../core/route.ts'
import type { XYZ } from '../core/capture.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, save, withScan } from './files.ts'
import { loadHome } from './home.ts'
import { listPlaces } from './places.ts'
import { createProposal } from './proposal.ts'

const help =
  'Use ./kumo network PLACE|ROOM... --file NETWORK.json [NEW.svg|NEW.png] [--proposal NAME] [--json]. See docs/network.md.'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

export type NetworkAsk = { place?: string; rooms?: string[]; network: unknown; proposal?: string }
type Checked = Record<string, unknown>

async function checkCables(cables: Cable[], pathOf: (recordingId: string) => string) {
  const checks = new Map<Cable, Checked>()
  const checkable = cables.filter((c) => c.line && c.seenBy.length)
  for (const part of new Set(checkable.map((c) => c.seenBy[0]))) {
    const own = checkable.filter((c) => c.seenBy[0] === part)
    await withScan(pathOf(part.recordingId), async ({ opened, scan }) => {
      let geometry: Awaited<ReturnType<typeof routeGeometry>> | undefined
      for (const cable of own)
        try {
          geometry ??= await routeGeometry(scan)
          const vertices = intoRecording(part, cable.line as XYZ[]).map((at) => ({ at, status: 'assumed' as const }))
          const document = { equipment: [], points: [], paths: [{ id: cable.id, name: cable.id, kind: 'network cable', vertices }] }
          const { length, purchase, summary } = await checkRoute(opened, scan, geometry, { document, path: cable.id }, { slack: { percent: 10 } })
          const { blocked, unknown } = summary.metres
          checks.set(cable, {
            recording: part.name,
            result: summary.result,
            riseMetres: length.riseMetres,
            fallMetres: length.fallMetres,
            arithmetic: purchase.arithmetic,
            blockedMetres: blocked,
            unknownMetres: unknown,
            say: `Checked against ${part.name}: ${blocked ? `${blocked.toFixed(2)} m is blocked by something` : "nothing in the scan is in the way"}${unknown ? `, and ${unknown.toFixed(2)} m is unknown, so look there on site` : ""}.`,
          })
        } catch (e) {
          if (!(e instanceof RecordingError)) throw e
          checks.set(cable, { recording: part.name, result: 'not_checked', say: `Not checked for things in the way. ${e.issue.message}` })
        }
    })
  }
  return checks
}

function captionOf({ metres }: Cable, check?: Checked) {
  if (metres === null) return ''
  if (!check || check.result === 'not_checked') return 'not checked for things in the way'
  const [blocked, unknown] = [Number(check.blockedMetres), Number(check.unknownMetres)]
  return [...(blocked ? [`${blocked.toFixed(2)} m blocked`] : []), ...(unknown ? [`${unknown.toFixed(2)} m unknown`] : [])].join(' and ')
}

export function briefNetwork({ jpeg: _, path: __, proposals: ___, model, layouts, ranking, cost: ____, ...answer }: Awaited<ReturnType<typeof renderNetwork>>) {
  const { result, best, reason, wins, leadDb, decidedBy, generalFormula } = ranking as Partial<Extract<typeof ranking, { wins: unknown }>>
  return {
    ...answer,
    ranking: { result, best, reason, wins, leadDb, decidedBy, generalFormula },
    layouts: layouts.map(({ routers, cables, targets, ...layout }) => ({
      ...layout,
      routers: routers.map(({ seenIn: _, ...router }) => router),
      cables: cables.map((c) => ({
        say: c.say,
        ...(c.check ? { check: c.check.say } : {}),
        ...('drilled' in c && c.drilled ? { drilled: c.drilled.say } : {}),
      })),
      targets: targets.map((t) => t.say),
    })),
    model: { method: `${model.name}. ${model.equation}.`, sources: model.sources, limits: model.limits },
  }
}

export async function renderNetwork({ place, rooms, network, proposal }: NetworkAsk, out?: string | false, seconds?: number) {
  const started = performance.now()
  const request: NetworkRequest = readNetwork(network)
  const loaded = await loadHome({ place, rooms }, seconds)
  const { members, leftOut, full } = loaded
  const networks = compareNetworks(loaded.home, request)
  const pathOf = (id: string) => members.find((m) => m.recordingId === id)?.path as string
  const checks = await checkCables(
    networks.drawn.layouts.flatMap((l) => l.cables),
    pathOf,
  )
  const title = `${loaded.place ? `${loaded.place.name}: ` : ""}estimated Wi-Fi coverage`
  const drawing = drawNetworks(networks, title[0].toUpperCase() + title.slice(1), (cable) => captionOf(cable, checks.get(cable)))
  let jpeg: string | undefined
  if (out === undefined || (out && extname(out).toLowerCase() === '.png')) jpeg = (await drawMarks(drawing, out || undefined)).jpeg
  else if (out)
    try {
      await save(out, svg(drawing))
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
  const { documents, notShown } = networks.proposals
  const saved = []
  if (proposal !== undefined)
    for (const { recording, recordingId, alternatives } of documents) {
      const made = await createProposal(pathOf(recordingId), proposal, alternatives)
      saved.push({ room: full.get(recordingId) ?? recording, recordingId, proposal: made.proposal.name, alternatives: made.alternatives.map((a) => a.name) })
    }
  const { layouts, ...answer } = networks.result
  return {
    jpeg,
    path: out || undefined,
    recordingId: `home-${createHash('sha256').update(members.map((m) => m.recordingId).join(' ')).digest('hex').slice(0, 16)}`,
    ...(loaded.place ? { place: loaded.place } : {}),
    ...answer,
    layouts: layouts.map((layout, l) => ({
      ...layout,
      cables: layout.cables.map((cable, c) => {
        const check = checks.get(networks.drawn.layouts[l].cables[c])
        return {
          ...cable,
          ...(check
            ? { check }
            : cable.metres === null
              ? {}
              : { check: { result: 'not_checked', say: 'No single recording shows this whole route, so it was not checked for things in the way.' } }),
        }
      }),
    })),
    ...(saved.length ? { saved } : {}),
    ...(proposal !== undefined && notShown.length ? { notSaved: notShown } : {}),
    ...(leftOut.length ? { leftOut } : {}),
    proposals: documents,
    cost: { seconds: Number(((performance.now() - started) / 1000).toFixed(1)) },
  }
}

function summary(answer: Omit<Awaited<ReturnType<typeof renderNetwork>>, 'jpeg'>) {
  const lines = [...(answer.path ? [answer.path, ''] : []), ...answer.say]
  for (const layout of answer.layouts) {
    lines.push('', layout.name)
    for (const r of layout.routers)
      lines.push(`  ${r.name} at ${r.at.join(", ")}, ${r.height.toFixed(2)} m up${"on" in r ? `, on ${r.on}` : ""}${"heightAssumed" in r ? " (height assumed)" : ""}`, ...('link' in r && r.link ? [`    ${r.link.say}`] : []))
    for (const t of layout.targets) lines.push(`  ${t.say}`)
    if (layout.atEntry) lines.push(`  ${layout.atEntry}`)
    for (const c of layout.cables) {
      lines.push(`  ${c.say}`)
      if (c.check) lines.push(`    ${c.check.say}`)
      if ('drilled' in c && c.drilled) lines.push(`    ${c.drilled.say}`)
    }
  }
  if ('points' in answer.readings) {
    lines.push('', 'Readings')
    for (const p of answer.readings.points) lines.push(`  ${p.given.time}  ${p.given.device}  ${p.given.band} GHz  ${p.say}`)
  } else lines.push('', answer.readings.say)
  lines.push('', 'Not known')
  for (const m of answer.missing) lines.push(`  ${m.message}`)
  for (const s of answer.saved ?? []) lines.push('', `Saved for ${s.room} as proposal "${s.proposal}": ${s.alternatives.join(", ")}`)
  for (const l of answer.leftOut ?? []) lines.push('', `${l.recording} left out. ${l.message}`)
  return `${lines.join("\n")}\n`
}

export async function network(argv: string[]) {
  const parsed = () => {
    try {
      return parseArgs({
        args: argv,
        allowPositionals: true,
        options: { file: { type: 'string' }, proposal: { type: 'string' }, json: { type: 'boolean' } },
      })
    } catch (e) {
      throw invalid(`${String((e as Error).message).split("\n")[0].replace(/\.?$/, ".")} ${help}`)
    }
  }
  const { values, positionals } = parsed()
  const last = positionals.at(-1)
  const out = last && /\.(svg|png)$/i.test(last) ? resolve(positionals.pop() as string) : undefined
  if (!positionals.length || values.file === undefined) throw invalid(help)
  if (out) {
    if (await exists(out)) throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
    await requireOutputFolder(out)
  }
  const { places: known } = await listPlaces()
  const [first] = positionals
  const isPlace = positionals.length === 1 && known.some((p) => p.id === first || p.name.toLowerCase() === first.trim().toLowerCase())
  const ask = { ...(isPlace ? { place: first } : { rooms: positionals }), network: await readReference(values.file, 'the layouts to compare'), proposal: values.proposal }
  const { jpeg: _, ...answer } = await renderNetwork(ask, out ?? false)
  if (values.json) return answer
  process.stdout.write(summary(answer))
}
