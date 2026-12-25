import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { drawFit, type FitPicture, fitPictures } from '../core/drawfit.ts'
import {
  briefFit,
  checkedAgainst,
  type Checker,
  checkFit,
  type Fit,
  fitRules,
  needsOf,
  openChecker,
  usedRules,
} from '../core/fit.ts'
import { type Change, arrange, changed, type Wanted } from '../core/layout.ts'
import { type Document, empty } from '../core/proposal.ts'
import { Refusal } from '../core/recording.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, withScan } from './files.ts'
import { createProposal, reviseProposal, showProposal } from './proposal.ts'
import { png } from './view.ts'

const help =
  'Use ./kumo fit place ROOM PROPOSAL --file LAYOUTS.json [--dry-run], ./kumo fit check ROOM PROPOSAL LAYOUT[@REVISION] [OTHER[@REVISION]] [--pictures NEW_FOLDER] [--only before|after|plan|photograph] [--view JSON_OR_FILE] [--frame N] [--rules JSON_OR_FILE], or ./kumo fit rules. See docs/fit.md.'
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

export type LayoutAsk = {
  name: string
  place?: Wanted[]
  takeOut?: string[]
  from?: string
  change?: Change[]
  revision?: number
}
export type PlaceAsk = {
  products?: Record<string, unknown>
  layouts: LayoutAsk[]
  rules?: Record<string, unknown>
}

const split = (text: string) => {
  const [, name, number] = /^(.*?)(?:@(\d+))?$/s.exec(text) as RegExpExecArray
  return { alternative: name, revision: number === undefined ? undefined : Number(number) }
}

async function stored(input: string, proposal: string, text: string) {
  const { alternatives, proposal: known } = await showProposal(input, proposal, split(text))
  return { ...alternatives[0], proposal: known }
}

function documentOf({ equipment, points, paths, takeOut }: Document): Document {
  return { equipment, points, paths, ...(takeOut ? { takeOut } : {}) }
}

const detailOf = ({ items, checks }: Fit) => ({ items, checks })

const layoutKeys = ['name', 'place', 'takeOut', 'from', 'change', 'revision']

export async function placeLayouts(input: string, proposal: string, ask: PlaceAsk, dryRun = false) {
  const { products = {}, layouts, rules } = ask
  if (!Array.isArray(layouts) || !layouts.length || layouts.length > 4)
    throw invalid('Give 1 to 4 layouts, each with a name, and place or change.')
  const bases = new Map<number, Awaited<ReturnType<typeof stored>>>()
  for (const [n, layout] of layouts.entries()) {
    const extra = Object.keys(layout ?? {}).find((key) => !layoutKeys.includes(key))
    if (extra !== undefined)
      throw invalid(`A layout has an unknown field "${extra}". Use ${layoutKeys.join(', ')}.`)
    if (typeof layout?.name !== 'string') throw invalid('Give every layout a name.')
    if ((layout.place === undefined) === (layout.change === undefined))
      throw invalid(
        `Layout "${layout.name}" needs either place, to start it, or change, to alter a saved one.`,
      )
    if (layout.change) bases.set(n, await stored(input, proposal, layout.from ?? layout.name))
  }
  const worked = await withScan(input, async ({ opened, scan }) => {
    const checker = await openChecker(opened, scan, rules)
    const made: {
      layout: LayoutAsk
      document: Document
      fit: Fit | null
      needs: Awaited<ReturnType<typeof needsOf>> | null
    }[] = []
    for (const [n, layout] of layouts.entries()) {
      const base = bases.get(n)
      const wanted = base
        ? changed(documentOf(base), layout.change as Change[], layout.takeOut)
        : { place: layout.place, takeOut: layout.takeOut }
      const arranged = arrange(checker.room, wanted, products)
      const document = {
        ...(base ? documentOf(base) : empty),
        takeOut: [],
        ...arranged.document,
        ...(base ? { points: base.points, paths: base.paths } : {}),
      }
      made.push(
        arranged.gaps.length
          ? { layout, document, fit: null, needs: await needsOf(checker, arranged) }
          : { layout, document, fit: await checkFit(checker, document), needs: null },
      )
    }
    return {
      recordingId: opened.recordingId,
      made,
      rules: usedRules(
        checker,
        made.flatMap(({ fit }) => (fit ? [fit] : [])),
      ),
    }
  })
  const fresh = worked.made.filter(({ layout, needs }) => !needs && !(layout.change && !layout.from))
  const saved = new Map<string, { id: string | null; revision: number }>()
  const lists = ({ equipment, points, paths, takeOut }: Document) => ({ equipment, points, paths, takeOut })
  let id: string | null = null
  if (fresh.length) {
    const made = await createProposal(
      input,
      proposal,
      fresh.map(({ layout, document }) => ({ name: layout.name, ...lists(document) })),
      dryRun,
    )
    id = made.proposal.id
    for (const [n, { layout }] of fresh.entries()) saved.set(layout.name, made.alternatives[n])
  }
  for (const [n, { layout, document, needs }] of worked.made.entries()) {
    const base = bases.get(n)
    if (needs || !base || layout.from) continue
    const revised = await reviseProposal(
      input,
      proposal,
      layout.name,
      { ...lists(document), revision: layout.revision ?? base.latestRevision },
      dryRun,
    )
    id = revised.proposal.id
    saved.set(layout.name, { id: revised.alternative.id, revision: revised.revision })
  }
  return {
    recordingId: worked.recordingId,
    proposal: { id, name: proposal },
    ...(dryRun ? { dryRun: true } : {}),
    layouts: worked.made.map(({ layout, fit, needs }) => ({
      layout: layout.name,
      saved: !dryRun && !needs,
      ...(saved.get(layout.name) ? { revision: saved.get(layout.name)?.revision } : {}),
      ...(needs
        ? { answer: needs.answer, say: needs.say, needs: needs.needs }
        : { ...briefFit(fit as Fit), detail: detailOf(fit as Fit) }),
    })),
    rules: worked.rules,
    checked: checkedAgainst,
  }
}

export type ShowAsk = {
  pictures: readonly FitPicture[]
  view?: unknown
  frame?: number
  save: (name: string, count: number) => Promise<{ out?: string; most?: number }>
}

async function pictured(
  recordingId: string,
  { room }: Checker,
  documents: Awaited<ReturnType<typeof stored>>[],
  fits: Fit[],
  { save, ...wish }: ShowAsk,
) {
  const { drawn, omitted, view } = await drawFit(
    room,
    documents.map((one, n) => ({
      proposed: {
        proposal: one.proposal,
        alternative: { id: one.id, name: one.name },
        revision: one.revision,
        latestRevision: one.latestRevision,
        reference: { recordingId, proposal: one.proposal.id, alternative: one.id, revision: one.revision },
      },
      document: documentOf(one),
      fit: fits[n],
    })),
    wish,
  )
  const pictures = []
  for (const { drawing, rendered, more, ...one } of drawn) {
    const nth = documents.findIndex(({ name }) => name === one.layout)
    const name = one.layout === null || documents.length === 1 ? one.shows : `${one.shows}-${nth + 1}`
    const { out, most } = await save(name, drawn.length)
    const { backdrop } = drawing
    const whole =
      rendered && backdrop ? { ...drawing, backdrop: { ...backdrop, data: png(rendered) } } : drawing
    const { jpeg, width } = await drawMarks(whole, out, most)
    pictures.push({ ...one, ...more, ...(out ? { path: out } : {}), width, jpeg })
  }
  return { pictures, omitted, ...(view ? { view } : {}) }
}

export async function checkLayouts(
  input: string,
  proposal: string,
  layouts: string[],
  rules?: Record<string, unknown>,
  show?: ShowAsk,
) {
  if (!layouts.length || layouts.length > 2) throw invalid('Name one layout, or two to compare.')
  const documents: Awaited<ReturnType<typeof stored>>[] = []
  for (const layout of layouts) documents.push(await stored(input, proposal, layout))
  return withScan(input, async ({ opened, scan }) => {
    const checker: Checker = await openChecker(opened, scan, rules)
    const fits: Fit[] = []
    for (const document of documents) fits.push(await checkFit(checker, documentOf(document)))
    const shown = show && (await pictured(opened.recordingId, checker, documents, fits, show))
    return {
      recordingId: opened.recordingId,
      proposal: documents[0].proposal,
      ...(shown ?? {}),
      layouts: documents.map(({ name, id, revision, latestRevision }, n) => ({
        layout: name,
        id,
        revision,
        latestRevision,
        ...briefFit(fits[n]),
        detail: detailOf(fits[n]),
      })),
      rules: usedRules(checker, fits),
      checked: checkedAgainst,
    }
  })
}

export async function fit(argv: string[]) {
  const text = { type: 'string' } as const
  let parsed: ReturnType<typeof parse>
  function parse() {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: text,
        rules: text,
        pictures: text,
        view: text,
        frame: text,
        only: { type: 'string', multiple: true },
        'dry-run': { type: 'boolean' },
      },
    })
  }
  try {
    parsed = parse()
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
  const { values, positionals } = parsed
  const [action, room, proposal, ...layouts] = positionals
  const rules =
    values.rules === undefined
      ? undefined
      : ((await readReference(values.rules, 'the rules')) as Record<string, unknown>)
  if (action === 'rules' && !room)
    return { rules: Object.entries(fitRules).map(([name, rule]) => ({ name, ...rule })) }
  if (action === 'place' && room && proposal && !layouts.length && values.file !== undefined) {
    const ask = (await readReference(values.file, 'the layouts')) as PlaceAsk
    return placeLayouts(room, proposal, { ...ask, ...(rules ? { rules } : {}) }, values['dry-run'])
  }
  if (action === 'check' && room && proposal && layouts.length) {
    if (values.pictures === undefined) {
      if (values.only || values.view !== undefined || values.frame !== undefined)
        throw invalid('Give --pictures NEW_FOLDER with --only, --view or --frame.')
      return checkLayouts(room, proposal, layouts, rules)
    }
    const only = (values.only ?? fitPictures) as FitPicture[]
    if (only.some((name) => !fitPictures.includes(name)))
      throw invalid(`Choose --only ${fitPictures.join(', ')}.`)
    if (values.frame !== undefined && !/^\d+$/.test(values.frame))
      throw invalid('Give --frame as a whole number from 0.')
    const folder = resolve(values.pictures)
    if (await exists(folder))
      throw new Refusal('output_exists', 'The folder already exists. Choose a new one.', 'request')
    await requireOutputFolder(folder)
    const found = await checkLayouts(room, proposal, layouts, rules, {
      pictures: only,
      view: values.view === undefined ? undefined : await readReference(values.view, 'a view reference'),
      frame: values.frame === undefined ? undefined : Number(values.frame),
      save: async (name) => {
        await mkdir(folder, { recursive: true, mode: 0o700 }).catch((e) => {
          throw fileRefusal(e, 'output')
        })
        return { out: join(folder, `${name}.png`) }
      },
    })
    return { path: folder, ...found }
  }
  throw invalid(help)
}
