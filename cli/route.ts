import { parseArgs } from 'node:util'
import { Refusal } from '../core/recording.ts'
import { checkRoute, compareRoutes, routeGeometry, type RouteOptions, type Slack } from '../core/route.ts'
import { withScan } from './files.ts'
import { showProposal } from './proposal.ts'
const help =
  'Use ./kumo route ROOM PROPOSAL ALT[@REVISION] PATH [--compare ALT[@REVISION][/PATH]] [--clearance METRES] [--radius METRES] [--slack METRES|PERCENT%] [--sold LENGTH,LENGTH,...]. See docs/routes.md.'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

export type RouteAt = { alternative: string; path: string }

export async function renderRoute(
  input: string,
  proposal: string,
  at: RouteAt,
  options: RouteOptions = {},
  compare?: RouteAt,
) {
  const sides: {
    document: Awaited<ReturnType<typeof showProposal>>['alternatives'][number]
    path: string
  }[] = []
  for (const { alternative, path } of compare ? [at, compare] : [at]) {
    const [, name, number] = /^(.*?)(?:@(\d+))?$/s.exec(alternative) as RegExpExecArray
    const revision = number === undefined ? undefined : Number(number)
    const { alternatives } = await showProposal(input, proposal, { alternative: name, revision })
    sides.push({ document: alternatives[0], path })
  }
  return withScan(input, async ({ opened, scan }) => {
    const geometry = await routeGeometry(scan)
    const spent = { pairs: 0, readings: 0 }
    const routes = []
    for (const { document, path } of sides) {
      const { id, name, revision, latestRevision, reference } = document
      const route = await checkRoute(opened, scan, geometry, { document, path }, options, spent)
      routes.push({
        recordingId: opened.recordingId,
        proposal,
        alternative: { id, name, revision, latestRevision },
        ...route,
        reference: { ...reference, path },
      })
    }
    const [from, to] = routes
    return to ? { comparison: compareRoutes(from, to), from, to } : from
  })
}

const text = { type: 'string' as const }

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(clearance|radius|slack|sold)$/.test(argv[i]) && next !== undefined && /^-[\d.IN]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({
      args: joined,
      allowPositionals: true,
      options: { clearance: text, radius: text, slack: text, sold: text, compare: text },
    })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

const number = (value: string) => (value.trim() ? Number(value) : Number.NaN)

function slackOf(value: string): Slack {
  const percent = /^(.*)%$/.exec(value.trim())
  return percent ? { percent: number(percent[1]) } : { metres: number(value) }
}

export async function route(argv: string[]) {
  const { values, positionals } = parse(argv)
  if (positionals.length !== 4) throw invalid(help)
  const [room, proposal, alternative, path] = positionals
  const { clearance, radius, slack, sold, compare } = values
  const options: RouteOptions = {
    ...(clearance === undefined ? {} : { clearanceMetres: number(clearance) }),
    ...(radius === undefined ? {} : { radiusMetres: number(radius) }),
    ...(slack === undefined ? {} : { slack: slackOf(slack) }),
    ...(sold === undefined ? {} : { soldMetres: sold.split(',').map(number) }),
  }
  if (compare === undefined) return renderRoute(room, proposal, { alternative, path }, options)
  const [other, otherPath = path, ...rest] = compare.split('/')
  if (!other || !otherPath || rest.length)
    throw invalid('Give --compare as ALT, ALT@REVISION or ALT@REVISION/PATH.')
  return renderRoute(room, proposal, { alternative, path }, options, { alternative: other, path: otherPath })
}
