import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { type FileHandle, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { Scan } from '../core/capture.ts'
import {
  type Alternative,
  checkAnchors,
  compare,
  type Damaged,
  type Document,
  edited,
  empty,
  findAlternative,
  findProposal,
  findRevision,
  geometryOf,
  type Header,
  latest,
  type Proposal,
  proposalName,
  readDocument,
  type Recording,
  refuseDamaged,
  sameDocument,
  stale,
  storedAlternative,
  storedHeader,
  unreadRecords,
  unreadWarning,
} from '../core/proposal.ts'
import { type OpenedScan, RecordingError, Refusal } from '../core/recording.ts'
import { fold } from '../core/rooms.ts'
import { readReference, requireInput } from './files.ts'
import { withOpened } from './kept.ts'
import { resolveScan, settingsFolder, takeLock } from './rooms.ts'

const help =
  'Use ./kumo proposal list, create, show, revise, move, compare, hide, unhide, delete or restore. See docs/proposals.md.'
const where = 'the proposals folder in ~/Library/Application Support/Kumo, or in KUMO_HOME when that is set'
const store = () => join(settingsFolder(), 'proposals')
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code
const invalid = (message: string) => new Refusal('invalid_argument', message, 'request')

type Room = { opened: OpenedScan; scan: Scan; recording: Recording }

const digests = new WeakMap<Scan, Promise<string>>()

async function hashOf({ source }: Scan) {
  const hash = createHash('sha256')
  for (let at = 0; at < source.size; at += 1 << 23)
    hash.update(await source.bytes(at, Math.min(1 << 23, source.size - at)))
  return hash.digest('hex')
}

function digestOf(scan: Scan) {
  let digest = digests.get(scan)
  if (!digest) {
    digest = hashOf(scan)
    digests.set(scan, digest)
    digest.catch(() => digests.delete(scan))
  }
  return digest
}

async function withRoom<T>(input: string, use: (room: Room) => Promise<T>): Promise<T> {
  const path = await resolveScan(input)
  const unsupported = () =>
    new Refusal(
      'unsupported_format',
      'Proposals are made on a KUMO/1 scan of the place, not on a folder or continuous recording.',
      'unsupported',
    )
  if (await requireInput(path)) throw unsupported()
  return withOpened(path, async ({ opened, scan }) => {
    if ('continuous' in opened) throw unsupported()
    if (!scan || opened.format !== 'KUMO')
      throw new Refusal(
        'missing_scale',
        'This clip has no depth or scale, so positions in metres would mean nothing. Make the proposal on a KUMO/1 scan of the place.',
        'unavailable',
        { recordingId: opened.recordingId, format: opened.format },
      )
    const sha256 = await digestOf(scan)
    const recording = { recordingId: opened.recordingId, sha256, bytes: scan.source.size }
    return use({ opened, scan, recording })
  })
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return null
    throw e
  }
}

async function names(path: string) {
  try {
    return await readdir(path)
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return []
    throw new Refusal(
      'proposals_unreadable',
      `Kumo cannot read its proposals (${errorCode(e)}). Check the permissions of ${where}.`,
      'request',
    )
  }
}

const proposalFolders = async () => (await names(store())).filter((id) => /^proposal-[0-9a-f]{8}$/.test(id))

function reasonFor(e: unknown) {
  if (e instanceof Refusal) return e.issue.message
  if (e instanceof SyntaxError) return 'It is not valid JSON.'
  return errorCode(e) ? `It cannot be read (${errorCode(e)}).` : 'Its contents are not what Kumo writes.'
}

async function readProposal(id: string): Promise<Proposal | Damaged | null> {
  const folder = join(store(), id)
  const known: { name?: string; recordingId?: string } = {}
  let name = 'proposal.json'
  try {
    const raw = await readJson<Partial<Header>>(join(folder, name))
    if (raw === null) return null
    if (typeof raw.name === 'string' && raw.name) known.name = raw.name
    if (typeof raw.recording?.recordingId === 'string') known.recordingId = raw.recording.recordingId
    const header = storedHeader(raw, id)
    const alternatives: Alternative[] = []
    for (const entry of await readdir(folder)) {
      if (!/^alt-[0-9a-f]{8}\.json$/.test(entry)) continue
      name = entry
      alternatives.push(storedAlternative(await readJson(join(folder, name)), name.slice(0, -5)))
    }
    alternatives.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name))
    return { ...header, alternatives }
  } catch (e) {
    return { id, ...known, reason: `${name}: ${reasonFor(e)}` }
  }
}

async function load() {
  const proposals: Proposal[] = []
  const damaged: Damaged[] = []
  for (const id of await proposalFolders()) {
    const read = await readProposal(id)
    if (read && 'reason' in read) damaged.push(read)
    else if (read) proposals.push(read)
  }
  proposals.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name))
  return { proposals, damaged }
}

async function find(query: string, recording: Recording, deleted = false) {
  const { proposals, damaged } = await load()
  refuseDamaged(proposals, damaged, query, recording, where)
  try {
    return findProposal(proposals, query, recording, deleted)
  } catch (e) {
    const unread = unreadRecords(damaged, query, recording)
    if (!(e instanceof Refusal) || !['proposal_not_found', 'wrong_recording'].includes(e.issue.code)) throw e
    if (!unread.length) throw e
    throw new Refusal(e.issue.code, `${e.issue.message} ${unreadWarning(query, unread)}`, 'request', {
      ...e.details,
      damaged: unread,
    })
  }
}

async function reread(id: string, recording: Recording, deleted = false) {
  const read = await readProposal(id)
  if (read && 'reason' in read) refuseDamaged([], [read], id, recording, where)
  return findProposal(read ? [read as Proposal] : [], id, recording, deleted)
}

async function madeSince(name: string, recording: Recording) {
  const made: Proposal[] = []
  for (const id of await proposalFolders()) {
    const header = await readJson<Header>(join(store(), id, 'proposal.json')).catch(() => null)
    if (
      typeof header?.name === 'string' &&
      fold(header.name) === fold(name) &&
      header.recording?.recordingId === recording.recordingId
    )
      made.push(await reread(id, recording, true))
  }
  return made.length ? findProposal(made, name, recording) : null
}

type Save = (proposal: string, name: string, value: unknown) => Promise<void>

async function write(proposal: string, name: string, value: unknown) {
  const folder = join(store(), proposal)
  const path = join(folder, `${name}.json`)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

async function change<T extends { changed: boolean }>(
  dryRun: boolean,
  work: (save: Save) => Promise<T>,
): Promise<T & { dryRun?: true }> {
  if (dryRun) return { ...(await work(async () => undefined)), dryRun: true }
  let lock: FileHandle | undefined
  try {
    await mkdir(store(), { recursive: true, mode: 0o700 })
    lock = await takeLock(join(store(), 'proposals.lock'))
    return await work(write)
  } catch (e) {
    if (e instanceof Refusal && e.issue.code === 'settings_busy')
      throw new Refusal(
        'proposals_busy',
        'Another Kumo command is still saving a proposal, so nothing was changed. Try again when it has finished.',
        'request',
      )
    if (e instanceof RecordingError || !errorCode(e)) throw e
    throw new Refusal(
      'proposals_unwritable',
      `Kumo cannot save the proposal (${errorCode(e)}). Check ${where}.`,
      'request',
    )
  } finally {
    await lock?.close()
  }
}

const header = ({ alternatives: _, ...rest }: Proposal): Header => rest
const named = ({ id, name }: { id: string; name: string }) => ({ id, name })
const unnamed = {
  version: 1 as const,
  id: '',
  name: '',
  createdAt: '',
  deletedAt: null,
  recording: { recordingId: '', sha256: '', bytes: 0 },
}
const newId = (kind: 'proposal' | 'alt') => `${kind}-${randomBytes(4).toString('hex')}`
const referenceTo = (proposal: Header, alternative: Alternative, revision: number) => ({
  kind: 'proposal' as const,
  recordingId: proposal.recording.recordingId,
  proposal: proposal.id,
  alternative: alternative.id,
  revision,
})

export async function listProposals(input?: string, deleted = false) {
  const room = input === undefined ? null : await withRoom(input, async ({ recording }) => recording)
  const { proposals, damaged } = await load()
  return {
    proposals: proposals
      .filter((p) => (deleted || !p.deletedAt) && (!room || p.recording.recordingId === room.recordingId))
      .map((p) => ({
        ...named(p),
        recording: p.recording,
        ...(room ? { copy: p.recording.sha256 === room.sha256 ? 'same' : 'different' } : {}),
        createdAt: p.createdAt,
        ...(p.deletedAt ? { deletedAt: p.deletedAt } : {}),
        alternatives: p.alternatives
          .filter((a) => deleted || !a.deletedAt)
          .map((a) => ({
            ...named(a),
            revision: latest(a).revision,
            hidden: a.hidden,
            ...(a.deletedAt ? { deletedAt: a.deletedAt } : {}),
          })),
      })),
    ...(damaged.length
      ? {
          damaged: damaged.filter((d) => !room || (d.recordingId ?? room.recordingId) === room.recordingId),
        }
      : {}),
  }
}

function wantedAlternatives(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 20)
    throw invalid('Give 1 to 20 alternatives, each with a name.')
  const taken = new Set<string>()
  return value.map((entry) => {
    const e = (entry ?? {}) as Record<string, unknown>
    const extra = Object.keys(e).find((k) => !['name', 'from', 'equipment', 'points', 'paths', 'takeOut'].includes(k))
    if (extra !== undefined)
      throw new Refusal(
        'invalid_document',
        `An alternative has an unknown field "${extra}". Use name, from, equipment, points, paths, takeOut.`,
        'request',
      )
    const name = proposalName(e.name, 'alternative')
    if (taken.has(fold(name)))
      throw new Refusal('duplicate_id', `Two alternatives are called "${name}". Name each once.`, 'request')
    taken.add(fold(name))
    if (e.from !== undefined && typeof e.from !== 'string')
      throw invalid('Give from as the name or id of another alternative.')
    return { name, from: e.from as string | undefined, lists: e }
  })
}

export async function createProposal(input: string, query: string, alternatives: unknown, dryRun = false) {
  const byId = query.startsWith('proposal-')
  const name = byId ? query : proposalName(query, 'proposal')
  const wanted = wantedAlternatives(alternatives)
  return withRoom(input, async ({ opened, scan, recording }) => {
    const { proposals, damaged } = await load()
    const here = byId ? proposals : proposals.filter((p) => p.recording.recordingId === recording.recordingId)
    const known = here.some((p) => (byId ? p.id === name : fold(p.name) === fold(name)))
    if (!known) refuseDamaged(proposals, damaged, name, recording, where)
    const unread = byId ? [] : unreadRecords(damaged, name, recording)
    const before = known || byId ? findProposal(here, name, recording) : null
    const planned: { name: string; document: Document; copied?: { id: string; revision: number } }[] = []
    for (const { name, from, lists } of wanted) {
      let base = empty
      let copied: { id: string; revision: number } | undefined
      if (from !== undefined) {
        const draft = planned.find((p) => fold(p.name) === fold(from))
        const stored = before?.alternatives.some((a) => a.id === from || fold(a.name) === fold(from))
        if (draft && !stored) base = draft.document
        else {
          const source = findAlternative(before ?? { ...unnamed, name, alternatives: [] }, from)
          base = latest(source)
          copied = { id: source.id, revision: latest(source).revision }
        }
      }
      const document = await checkAnchors(readDocument(lists, base), opened, scan)
      planned.push({ name, document, copied })
    }
    return change(dryRun, async (save) => {
      const now = new Date().toISOString()
      const found = before ? await reread(before.id, recording) : await madeSince(name, recording)
      const proposal: Proposal = found ?? {
        ...unnamed,
        id: newId('proposal'),
        name,
        recording,
        createdAt: now,
        alternatives: [],
      }
      const added = new Set<Alternative>()
      const results: Alternative[] = []
      for (const { name, document, copied } of planned) {
        const existing = proposal.alternatives.find((a) => fold(a.name) === fold(name))
        if (existing) {
          findAlternative(proposal, existing.id)
          if (![existing.revisions[0], latest(existing)].some((r) => sameDocument(r, document)))
            throw new Refusal(
              'name_taken',
              `"${proposal.name}" already has an alternative called "${existing.name}" with other contents. Revise it, or choose another name.`,
              'request',
              { alternative: named(existing), currentRevision: latest(existing).revision },
            )
          results.push(existing)
          continue
        }
        if (copied) {
          const source = findAlternative(proposal, copied.id)
          if (latest(source).revision !== copied.revision)
            throw new Refusal(
              'stale_revision',
              `"${source.name}" changed while it was being copied, so nothing was made. Run the command again.`,
              'request',
              { currentRevision: latest(source).revision },
            )
        }
        const alternative: Alternative = {
          version: 1,
          id: newId('alt'),
          name,
          createdAt: now,
          hidden: false,
          deletedAt: null,
          revisions: [{ revision: 1, createdAt: now, ...document }],
        }
        proposal.alternatives.push(alternative)
        added.add(alternative)
        results.push(alternative)
      }
      for (const alternative of added) await save(proposal.id, alternative.id, alternative)
      if (!found) await save(proposal.id, 'proposal', header(proposal))
      const unsaved = (isNew: boolean) => dryRun && isNew
      return {
        changed: added.size > 0,
        proposal: { id: unsaved(!found) ? null : proposal.id, name: proposal.name },
        recording,
        alternatives: results.map((a) => ({
          id: unsaved(added.has(a)) ? null : a.id,
          name: a.name,
          changed: added.has(a),
          revision: latest(a).revision,
          hidden: a.hidden,
          ...(unsaved(added.has(a)) ? {} : { reference: referenceTo(proposal, a, latest(a).revision) }),
        })),
        ...(unread.length ? { warning: unreadWarning(proposal.name, unread), damaged: unread } : {}),
      }
    })
  })
}

export type Revising = {
  revision?: number
  equipment?: unknown
  points?: unknown
  paths?: unknown
  takeOut?: unknown
  edits?: unknown
}

export async function reviseProposal(
  input: string,
  query: string,
  wanted: string,
  { revision: base, edits, ...lists }: Revising,
  dryRun = false,
) {
  const whole = Object.values(lists).some((v) => v !== undefined)
  if (whole === (edits !== undefined))
    throw invalid('Give either edits, or one or more of equipment, points, paths and takeOut to replace.')
  return withRoom(input, async ({ opened, scan, recording }) => {
    const read = await find(query, recording)
    const source = findAlternative(read, wanted)
    const from = latest(source)
    if (!Number.isSafeInteger(base))
      throw invalid(
        `Give the revision you read, so a newer change is not overwritten. "${source.name}" is at revision ${from.revision}.`,
      )
    let document: Document
    try {
      const next = edits === undefined ? readDocument(lists, from) : edited(from, edits)
      document = await checkAnchors(next, opened, scan)
    } catch (e) {
      if (base !== from.revision) throw stale(source, base as number)
      throw e
    }
    return change(dryRun, async (save) => {
      const proposal = await reread(read.id, recording)
      const alternative = findAlternative(proposal, source.id)
      const current = latest(alternative)
      const changed = !sameDocument(current, document)
      if (changed && (base !== current.revision || from.revision !== current.revision))
        throw stale(alternative, base as number)
      const revision = current.revision + (changed ? 1 : 0)
      if (changed) {
        alternative.revisions.push({ revision, createdAt: new Date().toISOString(), ...document })
        await save(proposal.id, alternative.id, alternative)
      }
      const { equipment, points, paths, takeOut } = changed ? document : current
      return {
        changed,
        proposal: named(proposal),
        alternative: { ...named(alternative), hidden: alternative.hidden },
        previousRevision: current.revision,
        revision,
        differences: compare(current, changed ? document : current),
        equipment,
        points,
        paths,
        ...(takeOut ? { takeOut } : {}),
        ...(dryRun && changed ? {} : { reference: referenceTo(proposal, alternative, revision) }),
      }
    })
  })
}

export async function setProposalState(
  input: string,
  query: string,
  wanted: string | undefined,
  state: { hidden: boolean } | { deleted: boolean },
  dryRun = false,
) {
  return withRoom(input, async ({ recording }) => {
    const binning = 'deleted' in state
    const whole = binning && wanted === undefined
    const { id } = await find(query, recording, whole)
    return change(dryRun, async (save) => {
      const proposal = await reread(id, recording, whole)
      const alternative = wanted === undefined ? null : findAlternative(proposal, wanted, binning)
      const target = alternative ?? proposal
      let changed: boolean
      if (binning) {
        changed = !!target.deletedAt !== state.deleted
        if (changed) target.deletedAt = state.deleted ? new Date().toISOString() : null
      } else {
        if (!alternative) throw invalid('Name the alternative to hide or show.')
        changed = alternative.hidden !== state.hidden
        alternative.hidden = state.hidden
      }
      if (changed) {
        if (alternative) await save(proposal.id, alternative.id, alternative)
        else await save(proposal.id, 'proposal', header(proposal))
      }
      return {
        changed,
        proposal: named(proposal),
        ...(alternative ? { alternative: named(alternative) } : {}),
        ...state,
      }
    })
  })
}

export async function showProposal(
  input: string,
  query: string,
  { alternative: wanted, revision }: { alternative?: string; revision?: number } = {},
) {
  if (revision !== undefined && wanted === undefined) throw invalid('Name the alternative of that revision.')
  return withRoom(input, async ({ recording }) => {
    const proposal = await find(query, recording)
    const live = proposal.alternatives.filter((a) => !a.deletedAt)
    const shown = wanted === undefined ? live.filter((a) => !a.hidden) : [findAlternative(proposal, wanted)]
    return {
      proposal: named(proposal),
      recording: proposal.recording,
      units: 'metres' as const,
      up: '+y' as const,
      alternatives: shown.map((a) => {
        const r = findRevision(a, revision)
        return {
          ...named(a),
          hidden: a.hidden,
          revision: r.revision,
          latestRevision: latest(a).revision,
          revisions: a.revisions.map(({ revision, createdAt }) => ({ revision, createdAt })),
          equipment: r.equipment,
          points: r.points,
          paths: r.paths,
          ...(r.takeOut ? { takeOut: r.takeOut } : {}),
          geometry: geometryOf(r),
          reference: referenceTo(proposal, a, r.revision),
        }
      }),
      hidden:
        wanted === undefined
          ? live.filter((a) => a.hidden).map((a) => ({ ...named(a), revision: latest(a).revision }))
          : [],
    }
  })
}

export async function compareProposals(input: string, query: string, from: string, to: string) {
  return withRoom(input, async ({ recording }) => {
    const proposal = await find(query, recording)
    const side = (text: string) => {
      const [, wanted, number] = /^(.*?)(?:@(\d+))?$/s.exec(text) as RegExpExecArray
      const alternative = findAlternative(proposal, wanted)
      const revision = findRevision(alternative, number === undefined ? undefined : Number(number))
      return { side: { ...named(alternative), revision: revision.revision }, document: revision }
    }
    const a = side(from),
      b = side(to)
    return {
      proposal: named(proposal),
      units: 'metres' as const,
      from: a.side,
      to: b.side,
      ...compare(a.document, b.document),
    }
  })
}

const text = { type: 'string' as const }
const flag = { type: 'boolean' as const }
const options = {
  file: text,
  alternative: text,
  from: text,
  revision: text,
  to: text,
  seen: text,
  yaw: text,
  vertex: text,
  deleted: flag,
  'dry-run': flag,
}
const actions: Record<string, { names: [number, number]; flags: string[] }> = {
  list: { names: [0, 1], flags: ['deleted'] },
  create: { names: [2, 2], flags: ['file', 'alternative', 'from', 'dry-run'] },
  show: { names: [2, 3], flags: ['revision'] },
  revise: { names: [3, 3], flags: ['revision', 'file', 'dry-run'] },
  move: { names: [4, 4], flags: ['revision', 'to', 'seen', 'yaw', 'vertex', 'dry-run'] },
  compare: { names: [4, 4], flags: [] },
  hide: { names: [3, 3], flags: ['dry-run'] },
  unhide: { names: [3, 3], flags: ['dry-run'] },
  delete: { names: [2, 3], flags: ['dry-run'] },
  restore: { names: [2, 3], flags: ['dry-run'] },
}

function parse(argv: string[]) {
  const joined: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (/^--(to|yaw|seen|revision|vertex)$/.test(argv[i]) && next !== undefined && /^-[\d.IN]/.test(next)) {
      joined.push(`${argv[i]}=${next}`)
      i++
    } else joined.push(argv[i])
  }
  try {
    return parseArgs({ args: joined, options, allowPositionals: true })
  } catch (e) {
    throw invalid(
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} ${help}`,
    )
  }
}

function whole(input: string | undefined, option: string) {
  if (input === undefined) return undefined
  if (!/^\d+$/.test(input)) throw invalid(`Give --${option} as a whole number.`)
  return Number(input)
}
const triple = (input: string, option: string) => {
  const parts = input.split(',')
  if (parts.length !== 3) throw invalid(`Give --${option} as three comma-separated numbers.`)
  return parts.map((part) => (part.trim() ? Number(part) : Number.NaN))
}

async function document(input: string) {
  const value = await readReference(input, 'a proposal document')
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalid('Give --file as a JSON object, or a file holding one. See docs/proposals.md.')
  return value as Record<string, unknown>
}

function only(value: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(value).find((key) => !keys.includes(key))
  if (extra !== undefined)
    throw new Refusal(
      'invalid_document',
      `The document has an unknown field "${extra}". Use ${keys.join(', ')}.`,
      'request',
    )
  return value
}

export async function proposal(argv: string[]) {
  const { values, positionals } = parse(argv)
  const [action = 'list', ...given] = positionals
  const rule = Object.hasOwn(actions, action) ? actions[action] : null
  if (!rule || given.length < rule.names[0] || given.length > rule.names[1]) throw invalid(help)
  for (const key of Object.keys(values))
    if (!rule.flags.includes(key)) throw invalid(`Unsupported option for proposal ${action} --${key}`)
  const dryRun = !!values['dry-run']
  const [scan, name, first, second] = given
  const revision = whole(values.revision, 'revision')
  if (action === 'list') return listProposals(scan, !!values.deleted)
  if (action === 'create') {
    const { alternative, from, file } = values
    if (alternative === undefined) {
      if (file === undefined || from !== undefined)
        throw invalid('Give --file with alternatives, or --alternative NAME with --from ALT or --file.')
      return createProposal(scan, name, only(await document(file), ['alternatives']).alternatives, dryRun)
    }
    if (file === undefined && from === undefined)
      throw invalid('Give what the alternative holds with --file, or copy one with --from ALT.')
    const lists = file === undefined ? {} : only(await document(file), ['equipment', 'points', 'paths'])
    return createProposal(scan, name, [{ ...lists, name: alternative, from }], dryRun)
  }
  if (action === 'show') return showProposal(scan, name, { alternative: first, revision })
  if (action === 'compare') return compareProposals(scan, name, first, second)
  if (action === 'revise') {
    if (values.file === undefined) throw invalid('Give the change with --file JSON_OR_FILE.')
    const lists = only(await document(values.file), ['equipment', 'points', 'paths', 'edits'])
    return reviseProposal(scan, name, first, { ...lists, revision }, dryRun)
  }
  if (action === 'move') {
    const { to, seen, yaw } = values
    const vertex = whole(values.vertex, 'vertex')
    if (to !== undefined && seen !== undefined) throw invalid('Give --to or --seen, not both.')
    let target: unknown = to === undefined ? undefined : triple(to, 'to')
    if (seen !== undefined) {
      const [frame, x, y] = triple(seen, 'seen')
      target = { status: 'observed', source: { kind: 'pixel', frame, x, y } }
    }
    const turn = yaw === undefined ? {} : { yawDegrees: yaw.trim() ? Number(yaw) : Number.NaN }
    if (vertex !== undefined && (target === undefined || yaw !== undefined))
      throw invalid('Move a path vertex with --to x,y,z or --seen frame,x,y.')
    if (target === undefined && yaw === undefined) throw invalid('Give --to, --seen or --yaw.')
    const edit =
      vertex === undefined
        ? { move: second, ...(target === undefined ? {} : { to: target }), ...turn }
        : { path: second, vertex, to: target }
    return reviseProposal(scan, name, first, { revision, edits: [edit] }, dryRun)
  }
  const state =
    action === 'hide' || action === 'unhide'
      ? { hidden: action === 'hide' }
      : { deleted: action === 'delete' }
  return setProposalState(scan, name, first, state, dryRun)
}
