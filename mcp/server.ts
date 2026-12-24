import { fileURLToPath } from 'node:url'
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { renderOverlay } from '../cli/overlay.ts'
import { renderPicture } from '../cli/picture.ts'
import { renderPlan } from '../cli/plan.ts'
import { listPlaces } from '../cli/places.ts'
import {
  compareProposals,
  createProposal,
  listProposals,
  reviseProposal,
  setProposalState,
  showProposal,
} from '../cli/proposal.ts'
import { findRoom, listRooms } from '../cli/rooms.ts'
import { renderSheet } from '../cli/sheet.ts'
import { renderSize } from '../cli/size.ts'
import { renderView } from '../cli/view.ts'
import { pictures } from '../core/drawoverlay.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { looks, presets } from '../core/render.ts'
import { axes } from '../core/size.ts'
import type { XYZ } from '../core/capture.ts'

const instructions = [
  'List rooms, then look over the room before looking closer. Read the grid in full-resolution upright pixels from the top left, even when zoomed.',
  'Measure just inside visible edges from two different viewpoints. Check each marked crop. If an end is hidden, find another view or say what is hidden. Never guess.',
  'Use up for heights to a visible floor point. Report the range and low-confidence reasons. Use fit.answer and the clearance range. too_close means undecided, never probably fits. Check with tape.',
  'For last seen, check every later stored frame, zoom into likely matches and box the last sighting. Cite frame, time and region. Never claim absence from unseen frames or infer a current location.',
].join(' ')
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const room = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^/\\]+$/, 'Choose a room name or ID from list_rooms, not a path.')
  .describe('Room name or ID from list_rooms, never a path.')
const box = z
  .array(z.int())
  .length(4)
  .describe('Inclusive [left, top, right, bottom] in upright original pixels.')
const picks = z
  .array(z.strictObject({ frame: z.int(), x: z.int(), y: z.int() }))
  .min(1)
  .max(6)
const along = z.enum(axes)
const fit = z.number().positive().describe('Length to fit, in metres.')
const spot = z.array(z.number()).length(3).describe('[x, y, z] in metres in the scan, Y up.')
const mostImageBytes = 650_000
const mostSetBytes = 210_000
const measurement = { a: picks, b: picks, along, fit: fit.optional() }

function reply(data: Record<string, unknown>, jpeg?: string, summary = data): CallToolResult {
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(summary) }]
  if (jpeg) content.push({ type: 'image', mimeType: 'image/jpeg', data: jpeg })
  return { content, structuredContent: data }
}

async function attempt(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof Refusal && error.issue.code === 'room_not_found') {
      const issue = { ...error.issue, message: 'No room matches. Choose a name or ID from list_rooms.' }
      return { ...reply({ error: issue, rooms: error.details.rooms }), isError: true }
    }
    const issue =
      error instanceof RecordingError
        ? error.issue
        : {
            code: 'room_unavailable',
            message: 'Cannot read this room. List rooms again and choose a readable scan.',
          }
    return { ...reply({ error: issue, ...(error instanceof Refusal ? error.details : {}) }), isError: true }
  }
}

const script = fileURLToPath(new URL('../kumo', import.meta.url))
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

async function measure(key: string, request: Parameters<typeof renderSize>[1]) {
  const { path } = await findRoom(key)
  const { picture, ...answer } = await renderSize(path, request)
  const { jpeg, ...details } = picture ?? {}
  const open = `${quote(script)} open ${answer.recordingId} --answer ${quote(JSON.stringify(answer.reference))}`
  const { metres, inches, range, confidence, reasons, views, fit, picks, otherViews, reference } = answer
  return reply({ ...answer, picture: details, open }, jpeg, {
    ...(fit?.answer === 'too_close'
      ? {
          guidance:
            'Too close to call. The range spans both outcomes. Recheck the marks from nearer, face-on views or use a tape.',
        }
      : {}),
    metres,
    inches,
    range,
    confidence,
    reasons,
    views,
    fit,
    reference,
    open,
    picks: picks.map(({ a, b, line, level, up }) => ({
      line,
      level,
      up,
      depthMetres: [a.depthMetres, b.depthMetres],
    })),
    otherViews,
  })
}

const writes = { ...annotations, readOnlyHint: false }
const items = z.array(z.unknown())
const lists = { equipment: items.optional(), points: items.optional(), paths: items.optional() }
const shape =
  'Metres in the scan, Y up. Each box has its own axes: width X, height Y, depth Z, right +X, front +Z. yawDegrees turns it counter-clockwise seen from above, so the front faces +Z at 0, +X at 90, -Z at 180, -X at -90. To face a direction (dx, dz) use atan2(dx, dz) in degrees. equipment: {id, name, kind, width, height, depth, dimensionsFrom: measured|product|stated|assumed, anchor: centre or such as bottom, position, yawDegrees or rotation [x,y,z,w]}. points: {id, label, at, status, source}. paths: {id, name, kind, vertices}. A position or vertex is [x,y,z] (assumed) or {at, status: "observed", source: {kind: "pixel", frame, x, y} (upright full-resolution picture pixels) or {kind: "mesh"} (give at) or {kind: "size", reference, pair from 1, end: "a"|"b"}}. A vertex may also be {point: id} or {equipment: id, anchor}.'

function proposalTools(server: McpServer) {
  const answer = (work: () => Promise<Record<string, unknown>>) =>
    attempt(async () => {
      try {
        return reply(await work())
      } catch (error) {
        if (error instanceof RecordingError) throw error
        const why = (error as NodeJS.ErrnoException).code ?? (error as Error).name
        throw new Refusal(
          'proposal_failed',
          `Kumo could not finish this proposal request (${why}). The scan was not changed.`,
          'invalid',
        )
      }
    })
  const path = async (key: string) => (await findRoom(key)).path
  server.registerTool(
    'read_proposals',
    {
      description:
        'List proposed changes to a room, or read one with its revisions and world geometry. Hidden alternatives are only named unless asked for. A proposal is a plan, not something seen in the room.',
      annotations,
      inputSchema: z.strictObject({
        room,
        proposal: z.string().optional(),
        alternative: z.string().optional(),
        revision: z.int().optional(),
      }),
    },
    ({ room, proposal, alternative, revision }) =>
      answer(async () => {
        if (proposal !== undefined) return showProposal(await path(room), proposal, { alternative, revision })
        if (alternative !== undefined || revision !== undefined)
          throw new Refusal('invalid_argument', 'Name the proposal to read.', 'request')
        return listProposals(await path(room))
      }),
  )
  server.registerTool(
    'create_proposal',
    {
      description: `Make a proposal, or add alternatives to one, without changing the scan. from copies another alternative before your lists replace its own. ${shape}`,
      annotations: writes,
      inputSchema: z.strictObject({
        room,
        proposal: z.string().describe('Name of the proposal, or the ID of one that exists.'),
        alternatives: z.array(z.strictObject({ name: z.string(), from: z.string().optional(), ...lists })),
        dryRun: z.boolean().optional(),
      }),
    },
    ({ room, proposal, alternatives, dryRun }) =>
      answer(async () => createProposal(await path(room), proposal, alternatives, dryRun)),
  )
  server.registerTool(
    'revise_proposal',
    {
      description:
        'Change one alternative as a new revision, or hide or show it with hidden, which needs no revision. Give the revision you read with edits or with whole lists to replace. edits: {move: id, to, yawDegrees}, {path: id, vertex, to}, {put: "equipment"|"point"|"path", item}, {remove: id}. Item shapes are in create_proposal.',
      annotations: writes,
      inputSchema: z.strictObject({
        room,
        proposal: z.string(),
        alternative: z.string(),
        revision: z.int().optional(),
        edits: items.optional(),
        ...lists,
        hidden: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      }),
    },
    ({ room, proposal, alternative, hidden, dryRun, ...change }) =>
      answer(async () => {
        if (hidden === undefined)
          return reviseProposal(await path(room), proposal, alternative, change, dryRun)
        const { revision: _, ...changes } = change
        if (Object.values(changes).some((v) => v !== undefined))
          throw new Refusal('invalid_argument', 'Send hidden without edits or lists.', 'request')
        return setProposalState(await path(room), proposal, alternative, { hidden }, dryRun)
      }),
  )
  server.registerTool(
    'compare_proposals',
    {
      description:
        'Compare two alternatives or revisions of a proposal: added, removed, moved in metres, resized, turned and changed. from and to are a name, or name@revision.',
      annotations,
      inputSchema: z.strictObject({ room, proposal: z.string(), from: z.string(), to: z.string() }),
    },
    ({ room, proposal, from, to }) =>
      answer(async () => compareProposals(await path(room), proposal, from, to)),
  )
}

function overlayTool(server: McpServer) {
  server.registerTool(
    'show_proposal',
    {
      description:
        'Show one revision of a proposal on the room: the plan from above, a 3D view and an original photograph, with the same pink marks and labels in each. Use it to show where equipment goes and how a path runs. Pink is proposed and not in the room. A thin pale line is behind something, and a hollow one may be. Each picture lists, for every item, the share that is visible, hidden, unknown or outside. Say so when much of an item is hidden or unknown. Kumo chooses the photograph and the angle and says why. Pass frame or view, a view_room reference, to choose. Ask for fewer pictures for sharper ones. omitted says why a picture is missing. Never describe one that was not returned. Pass a reference back as the arguments to draw that picture again.',
      annotations,
      inputSchema: z.strictObject({
        room,
        proposal: z.string(),
        alternative: z.string().optional().describe('Needed when the proposal has more than one.'),
        revision: z.int().optional().describe('The latest unless given.'),
        pictures: z.array(z.enum(pictures)).min(1).optional().describe('All three unless given.'),
        frame: z.int().optional(),
        view: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    ({ room, ...ask }) =>
      attempt(async () => {
        const { path } = await findRoom(room)
        const { made, answer } = await renderOverlay(path, ask, async (_, count) => ({
          most: count > 1 ? mostSetBytes : mostImageBytes,
        }))
        const summary = made.map(({ picture: { camera: _, items, ...rest } }) => ({
          ...rest,
          items: items.map(({ image: _, ...item }) => item),
        }))
        const result = reply({ ...answer, pictures: made.map(({ picture }) => picture) }, undefined, {
          ...answer,
          pictures: summary,
        })
        for (const { picture, jpeg } of made)
          if (jpeg)
            result.content.push(
              { type: 'text', text: `${picture.picture}: ${picture.id}` },
              { type: 'image', mimeType: 'image/jpeg', data: jpeg },
            )
        return result
      }),
  )
}

function createServer() {
  const server = new McpServer({ name: 'kumo', version: '0.1.0' }, { instructions })
  proposalTools(server)
  overlayTool(server)
  server.registerTool(
    'list_rooms',
    {
      description: 'List local room recordings by name, ID and date. Use an ID when names repeat.',
      annotations,
      inputSchema: z.strictObject({}),
    },
    () =>
      attempt(async () => {
        const { rooms, folders, skipped, note } = await listRooms()
        return reply({
          rooms: rooms.map(({ path, ...room }) => room),
          unavailableFolders: folders.filter((f) => f.status !== 'ready').length,
          skipped: skipped.length,
          note,
        })
      }),
  )
  server.registerTool(
    'list_places',
    {
      description:
        'List places and the recordings linked to each, with stable IDs and whether each one is aligned in the place and has a known wall clock. Never combine recordings that are not aligned.',
      annotations,
      inputSchema: z.strictObject({}),
    },
    () => attempt(async () => reply(await listPlaces())),
  )
  server.registerTool(
    'look_over',
    {
      description:
        'Start here for a labelled contact sheet across the room. Omit page for an overview. Use pages 1 through pages with the same count (default 40, max 60) to check every stored frame in order. For last seen work backwards, then confirm and box the latest match with look_closer.',
      annotations,
      inputSchema: z.strictObject({
        room,
        page: z.int().optional(),
        count: z.int().optional(),
        from: z.number().optional(),
        to: z.number().optional(),
      }),
    },
    ({ room, page, count, from, to }) =>
      attempt(async () => {
        const { path } = await findRoom(room)
        const { jpeg, ...sheet } = await renderSheet(path, {
          page: page?.toString(),
          count: count?.toString(),
          from,
          to,
        })
        const { frames, ...summary } = sheet
        return reply(sheet, jpeg, { ...summary, frameNumbers: frames.map((f) => f.index) })
      }),
  )
  server.registerTool(
    'look_closer',
    {
      description:
        'See one frame. Use grid and zoom to locate edges. Read labels in original upright pixels, never displayed pixels. Use box to mark a sighting and return a reference.',
      annotations,
      inputSchema: z.strictObject({
        room,
        frame: z.int(),
        grid: z.boolean().optional(),
        zoom: box.optional(),
        box: box.optional(),
      }),
    },
    ({ room, frame, grid, zoom, box }) =>
      attempt(async () => {
        const { path } = await findRoom(room)
        const { jpeg, ...picture } = await renderPicture(path, {
          frame: String(frame),
          grid,
          zoom: zoom?.join(','),
          box: box?.join(','),
        })
        return reply(picture, jpeg)
      }),
  )
  server.registerTool(
    'measure',
    {
      description:
        'Measure between corresponding a and b picks in upright grid pixels, just inside each edge. Prefer two near, face-on views of the same ends. Zoom with grid first. Use level for width, up for height, line for direct length. Pass fit in metres to check clearance. If picks disagree, inspect crops and retry from a clearer view. Report fit.answer and clearance range, never infer fit from the midpoint. Use otherViews with addsView to find a second angle. Give the range, low-confidence reasons and any hidden ends. A person can run the returned open command to see the answer in the room in 3D.',
      annotations,
      inputSchema: z.strictObject({ room, ...measurement, along: along.optional() }),
    },
    ({ room, a, b, along, fit }) => attempt(() => measure(room, { a, b, along: along ?? 'line', fit })),
  )
  server.registerTool(
    'measure_again',
    {
      description:
        'Repeat a measurement and see its marks on the original recording. Pass the exact reference returned by measure.',
      annotations,
      inputSchema: z.strictObject({
        reference: z.strictObject({
          kind: z.literal('size'),
          recordingId: z.string().regex(/^kumo1-[0-9a-f]{64}$/),
          ...measurement,
        }),
      }),
    },
    ({ reference }) => attempt(() => measure(reference.recordingId, { saved: reference })),
  )
  server.registerTool(
    'draw_plan',
    {
      description:
        'Draw one room from above, to scale, with its measurements. Use it for the shape of a room, wall lengths, where furniture stands and how big it is. Show the picture. Give each size with its low to high range, and say "at least" with low, not metres, when atLeast is true, and "up to" when atMost is. Black walls were seen, orange was worked out and hatching was never seen. A wall end that is open or crossing is not a corner and may go on, so never describe walls that are not listed. Pass on seen_past_wall: a further room, window view or mirror was left out. The camera maps world metres to picture pixels.',
      annotations,
      inputSchema: z.strictObject({ room }),
    },
    ({ room }) =>
      attempt(async () => {
        const { path } = await findRoom(room)
        const { jpeg, path: _, ...plan } = await renderPlan(path)
        const { recordingId, units, walls, furniture, floor, measurements, issues, unlabelled, reference } =
          plan
        return reply(plan, jpeg, {
          recordingId,
          units,
          measurements: measurements.map(({ id, metres, low, high, atLeast, atMost, how }) => ({
            id,
            metres,
            low,
            high,
            atLeast,
            atMost,
            how,
          })),
          walls: walls.map(({ id, from, to, parts }) => ({
            id,
            from,
            to,
            parts: parts.map((p) => p.status),
          })),
          furniture: furniture.map(({ id, corners, sides, top }) => ({ id, corners, sides, top })),
          floor,
          issues,
          unlabelled,
          reference,
        })
      }),
  )
  server.registerTool(
    'view_room',
    {
      description:
        'Draw the room in 3D from any place, as a picture made from the scan rather than a photograph. Use preset overview, top or inside, or give eye and target with fov in degrees. inside stands where the phone stood, which may not be a doorway. look colour draws the depth points, surface draws the labelled mesh. Grey hatching means no scanned surface is there in this look, so never call it empty space. Pale blue with dots means a scanned surface was left out because it faces away or is above the cut. Pass points to learn where known places land and whether something drawn is in front. Read notes. cut hides everything above that many metres from the floor, null keeps the ceiling. Pass reference from an earlier view to draw it again, alone or with another look or points.',
      annotations,
      inputSchema: z.strictObject({
        room,
        preset: z.enum(presets).optional(),
        eye: spot.optional(),
        target: spot.optional(),
        fov: z.number().optional().describe('Vertical field of view in degrees.'),
        look: z.enum(looks).optional(),
        cut: z.number().nullable().optional(),
        width: z.int().optional(),
        height: z.int().optional(),
        points: z.array(spot).optional(),
        reference: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    ({ room, reference, look, points, ...camera }) =>
      attempt(async () => {
        if (reference && Object.values(camera).some((v) => v !== undefined))
          throw new Refusal(
            'invalid_argument',
            'Pass a reference without another camera, cut or size. look and points can go with it.',
            'request',
          )
        const { path } = await findRoom(room)
        const shared = { look, points: points as XYZ[] | undefined }
        const { image, result } = await renderView(
          path,
          reference
            ? { ...shared, saved: reference }
            : { ...shared, ...camera, eye: camera.eye as XYZ, target: camera.target as XYZ },
          mostImageBytes,
        )
        const { camera: _, ...summary } = result
        const answer = reply(result, undefined, summary)
        answer.content.push({ type: 'image', mimeType: 'image/png', data: image.toString('base64') })
        return answer
      }),
  )
  return server
}

export function serve() {
  serveStdio(createServer)
}
