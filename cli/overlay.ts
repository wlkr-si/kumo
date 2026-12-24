import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  answerOverlay,
  type OverlayPicture,
  type OverlayRequest,
  type PictureKind,
  pictures,
  type Proposed,
} from '../core/drawoverlay.ts'
import { Refusal } from '../core/recording.ts'
import { drawMarks } from './draw.ts'
import { exists, fileRefusal, readReference, requireOutputFolder, withScan } from './files.ts'
import { showProposal } from './proposal.ts'
import { png } from './view.ts'

const help =
  'Use ./kumo overlay SCAN PROPOSAL ALTERNATIVE NEW_FOLDER [--revision N] [--only plan|view|photograph] [--frame N] [--view JSON_OR_FILE].'

export type OverlayAsk = OverlayRequest & { proposal: string; alternative?: string; revision?: number }

function refuse(message: string): never {
  throw new Refusal('invalid_argument', message, 'request')
}

function parse(argv: string[]) {
  const text = { type: 'string' } as const
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: { revision: text, frame: text, view: text, only: { type: 'string', multiple: true } },
    })
  } catch (e) {
    return refuse(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function whole(input: string | undefined, option: string) {
  if (input === undefined) return undefined
  if (!/^\d+$/.test(input)) refuse(`Give --${option} as a whole number from 0.`)
  return Number(input)
}

async function findProposed(
  input: string,
  { proposal, alternative, revision }: OverlayAsk,
): Promise<Proposed> {
  const shown = await showProposal(input, proposal, { alternative, revision })
  const [one, ...others] = shown.alternatives
  if (!one || others.length)
    throw new Refusal(
      'alternative_needed',
      one
        ? `"${shown.proposal.name}" has ${shown.alternatives.length} alternatives. Name the one to show, because a picture shows one.`
        : `"${shown.proposal.name}" has no alternative that is not hidden. Name the one to show.`,
      'request',
      { alternatives: [...shown.alternatives, ...shown.hidden].map(({ id, name }) => ({ id, name })) },
    )
  const { kind: _, ...reference } = one.reference
  return {
    proposal: shown.proposal,
    alternative: { id: one.id, name: one.name },
    revision: one.revision,
    latestRevision: one.latestRevision,
    reference,
    geometry: one.geometry,
  }
}

export async function renderOverlay(
  input: string,
  ask: OverlayAsk,
  save: (picture: PictureKind, count: number) => Promise<{ out?: string; most?: number }>,
) {
  const proposed = await findProposed(input, ask)
  return withScan(input, async ({ opened, scan }) => {
    const { drawn, omitted } = await answerOverlay(opened, scan, proposed, ask)
    const made: { picture: OverlayPicture['result'] & { path?: string }; jpeg?: string }[] = []
    for (const { result, drawing, rendered } of drawn) {
      const { out, most } = await save(result.picture, drawn.length)
      const { backdrop } = drawing
      const whole =
        rendered && backdrop ? { ...drawing, backdrop: { ...backdrop, data: png(rendered) } } : drawing
      const { jpeg, width } = await drawMarks(whole, out, most)
      const scale = width / result.width
      const smaller = {
        shownScale: Math.round(scale * 1000) / 1000,
        notes: [
          ...((result.notes as string[] | undefined) ?? []),
          'This copy was made smaller to fit in the reply. Multiply camera and image pixels by shownScale to find them in it.',
        ],
      }
      made.push({
        picture: { ...result, ...(scale < 1 ? smaller : {}), ...(out ? { path: out } : {}) },
        jpeg,
      })
    }
    const { proposal, alternative, revision, latestRevision } = proposed
    return {
      made,
      answer: { recordingId: opened.recordingId, proposal, alternative, revision, latestRevision, omitted },
    }
  })
}

export async function overlay(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [input, proposal, alternative, folder] = positionals
  if (positionals.length !== 4) refuse(help)
  const only = values.only as PictureKind[] | undefined
  if (only?.some((kind) => !pictures.includes(kind))) refuse(`Choose --only ${pictures.join(', ')}.`)
  const out = resolve(folder)
  if (await exists(out))
    throw new Refusal('output_exists', 'The folder already exists. Choose a new one.', 'request')
  await requireOutputFolder(out)
  const ask = {
    proposal,
    alternative,
    revision: whole(values.revision, 'revision'),
    frame: whole(values.frame, 'frame'),
    pictures: only,
    view: values.view === undefined ? undefined : await readReference(values.view, 'a view reference'),
  }
  const { made, answer } = await renderOverlay(input, ask, async (picture) => {
    await mkdir(out, { recursive: true, mode: 0o700 }).catch((e) => {
      throw fileRefusal(e, 'output')
    })
    return { out: join(out, `${picture}.png`) }
  })
  return { path: out, ...answer, pictures: made.map(({ picture }) => picture) }
}
