import { fileURLToPath } from 'node:url'
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { renderChanges } from '../cli/changes.ts'
import { renderOverlap } from '../cli/overlap.ts'
import { renderAngles } from '../cli/angles.ts'
import { renderRevisit } from '../cli/revisit.ts'
import { renderHome } from '../cli/home.ts'
import { renderModel } from '../cli/model.ts'
import { renderCheck } from '../cli/modelcheck.ts'
import { modelLooks } from '../core/modelview.ts'
import { keepPicture } from '../cli/keep.ts'
import { keepScans } from '../cli/kept.ts'
import { renderMoment } from '../cli/moment.ts'
import { briefNetwork, renderNetwork } from '../cli/network.ts'
import { correctThings, listThings, matchThings, showThings, thingAt, traceCable } from '../cli/inventory.ts'
import { briefObjects } from '../cli/object.ts'
import { checkLayouts, placeLayouts } from '../cli/fit.ts'
import { renderOverlay } from '../cli/overlay.ts'
import { renderPicture } from '../cli/picture.ts'
import { renderBrief } from '../cli/plan.ts'
import { listPlaces } from '../cli/places.ts'
import {
  compareProposals,
  createProposal,
  listProposals,
  reviseProposal,
  setProposalState,
  showProposal,
} from '../cli/proposal.ts'
import { findRoom, findScan, listRooms } from '../cli/rooms.ts'
import { renderRoute } from '../cli/route.ts'
import { renderSheet } from '../cli/sheet.ts'
import { renderSize } from '../cli/size.ts'
import { renderDetail } from '../cli/detail.ts'
import { detailSurfaces } from '../core/detailview.ts'
import { detailRequest, detailScopes, roomRadius, trackingModes } from '../core/detail.ts'
import { renderView } from '../cli/view.ts'
import { type GivenCamera, walkStates } from '../core/walk.ts'
import { briefWalk, renderWalk, stationPictures } from '../cli/walk.ts'
import { fitPictures } from '../core/drawfit.ts'
import { briefOverlay, pictures } from '../core/drawoverlay.ts'
import { RecordingError, Refusal } from '../core/recording.ts'
import { wordedDetail } from '../core/fit.ts'
import { looks, presets } from '../core/render.ts'
import { briefRoute } from '../core/route.ts'
import { floorMaterials, wallMaterials } from '../core/network.ts'
import { axes } from '../core/size.ts'
import type { XYZ } from '../core/capture.ts'

const instructions = [
  'Kumo answers questions about rooms a person has recorded. Begin with list_rooms. Then:',
  '- Inspect a close-up or its surrounding room in 3D with build_detail. Start from a pixel in an upright photo. A private page includes the original photos.',
  '- If the subject is hard to see, use find_angles. Compare the returned crops before building another detail.',
  '- Draw a room, its layout or sizes: draw_plan, then view_room twice, from above and from inside or your own eye.',
  '- What is in it: look_over, then look_closer.',
  '- Where everything is, and what is connected to what: list_things, name each thing you recognise with correct_things, then trace_cable from the thing asked about.',
  '- One thing on its own, such as which desk, what belongs to it or its size: read_objects.',
  '- One exact size, or will it fit: look_over, look_closer with grid, then measure.',
  '- To check a local gap in joined walks, pass a join’s showOverlap from draw_home to show_overlap. Keep measurements in one recording.',
  '- How rooms connect, a route or distance across them, and where a better view is needed: draw_home with every room, or a place.',
  '- What changed since the last scan, and which plans are stale: what_changed with the place, or an earlier and a later room, and with landmarks you mark yourself if it cannot fit them. Say what was not looked at before what did not change.',
  '- Last seen: look_over page by page, then look_closer with box. Check every later frame. Cite frame and time. Never claim absence from unseen frames or infer where it is now.',
  '- Try a change: read_proposals, create_proposal.',
  '- How much cable, or is a path free: create_proposal with the path, then check_route. Say its say lines and everything in attention. Unknown is never clear, and nothing found does not mean it can be installed.',
  '- Plan an installation: make one proposal with an alternative for each of at least two places the equipment could go, joining each path to the equipment and to what it serves, and keeping paths 0.02 m off surfaces. Run check_route on every one, and count blocked and unknown against a place. Say which you chose and why, what counted against the others, and what would change your choice, using only what a check or a picture showed. If a path is blocked or mostly unknown, move it and check again, or call the plan conditional and name what is missing. Ask where power and the network come in if the scan does not show them. Give the length with its rises, the slack and what to buy. Never say or hint that a place, or a height, is better for signal or coverage unless plan_network estimated it.',
  '- Where routers should go, or Wi-Fi coverage: draw_home for the rooms and IDs, then plan_network with at least two layouts and a proposal name, then show_proposal for the place of each router. Show the coverage picture. Say estimated in every sentence about coverage. "Cannot rank" is an answer: pass on what decides it and how to settle it, and never choose for coverage then. Give the cable lengths, what is missing, and ask where the internet comes in if nobody said.',
  '- Walk through the home, as it is or with proposed changes: draw_home for the rooms, read_proposals on each room for saved layouts, then walk_home with every room and the layouts. Show the strip, then the one or two stops that matter with station. Say what is hatched.',
  '- Show where a proposal goes: show_proposal, which marks it on the plan, a view and a photograph. Put all three in your reply and say what is hidden.',
  '- Will a product fit, or show me a desk, shelf or light there: read the link or document yourself, take wall and object IDs from draw_plan, then place_products with every number as printed, then show_layouts. Pass on the answer word for each layout exactly, fits, does not fit or cannot tell, and never turn cannot tell into yes or into probably. Say what would settle it. Ask only for what needs lists.',
  'The person may not see pictures in tool results. Put each one you use in your reply as ![what it shows](file), with file exactly as returned, and say whether it is drawn (plan), rendered (view) or a photograph. If file is null, say it could not be kept.',
  'The plan and the views share one set of coordinates. Choose one thing the person will recognise, pass its point from draw_plan in points to view_room, use views where it is visible, and tell them where to find it in every picture you show.',
  'Give sizes as say words them, with at least one range and the photographs (frames) it was read from. Say what was not seen: walls that may go on past where the scan stops, hatching, a missing ceiling, hidden sides. Unknown stays unknown. Never fill it in.',
].join('\n')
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
const mostPairBytes = 400_000
const mostFitBytes = 700_000
const mostWalkBytes = 900_000
const videos =
  'An ordinary video is offered only from a folder the person added with ./kumo rooms folder add PATH --videos.'
const measurement = { a: picks, b: picks, along, fit: fit.optional() }

function reply(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
}

async function show(
  kind: string,
  picture: 'drawn' | 'rendered' | 'photograph',
  image: string | undefined,
  data: Record<string, unknown> & { recordingId: string },
) {
  if (!image) return reply(data)
  const bytes = Buffer.from(image, 'base64')
  const answer = reply({ picture, file: await keepPicture(kind, data.recordingId, bytes), ...data })
  const mimeType = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg'
  answer.content.push({ type: 'image', mimeType, data: bytes.toString('base64') })
  return answer
}

async function scanOf(key: string) {
  return (await findScan(key)).path
}

async function attempt(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof Refusal && error.issue.code === 'room_not_found') {
      const issue = {
        ...error.issue,
        message: `No room matches. Choose a name or ID from list_rooms. ${videos}`,
      }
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
  const path = await scanOf(key)
  const { picture, ...answer } = await renderSize(path, request)
  const open = `${quote(script)} open ${answer.recordingId} --answer ${quote(JSON.stringify(answer.reference))}`
  const {
    metres,
    inches,
    range,
    confidence,
    reasons,
    views,
    fit,
    picks,
    otherViews,
    reference,
    recordingId,
  } = answer
  return show('measure', 'photograph', picture?.jpeg, {
    recordingId,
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
  'Metres in the scan, Y up. Each box has its own axes: width X, height Y, depth Z, right +X, front +Z. yawDegrees turns it counter-clockwise seen from above, so the front faces +Z at 0, +X at 90, -Z at 180, -X at -90. To face a direction (dx, dz) use atan2(dx, dz) in degrees. equipment: {id, name, kind, width, height, depth, dimensionsFrom: measured|product|stated|assumed, anchor: centre or such as bottom, position, yawDegrees or rotation [x,y,z,w]}. points: {id, label, status, source}, with at: [x,y,z] beside them unless the source is a pixel. paths: {id, name, kind, vertices}. A position or vertex is [x,y,z] (assumed) or {at, status: "observed", source: {kind: "pixel", frame, x, y} (upright full-resolution picture pixels) or {kind: "mesh"} (give at) or {kind: "size", reference, pair from 1, end: "a"|"b"}}. A vertex may also be {point: id} or {equipment: id, anchor}.'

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
        if (proposal !== undefined)
          return showProposal(await scanOf(room), proposal, { alternative, revision })
        if (alternative !== undefined || revision !== undefined)
          throw new Refusal('invalid_argument', 'Name the proposal to read.', 'request')
        return listProposals(await scanOf(room))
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
      answer(async () => createProposal(await scanOf(room), proposal, alternatives, dryRun)),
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
          return reviseProposal(await scanOf(room), proposal, alternative, change, dryRun)
        const { revision: _, ...changes } = change
        if (Object.values(changes).some((v) => v !== undefined))
          throw new Refusal('invalid_argument', 'Send hidden without edits or lists.', 'request')
        return setProposalState(await scanOf(room), proposal, alternative, { hidden }, dryRun)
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
      answer(async () => compareProposals(await scanOf(room), proposal, from, to)),
  )
  const at = {
    alternative: z.string().describe('Name, or name@revision.'),
    path: z.string().describe('Path id.'),
  }
  server.registerTool(
    'check_route',
    {
      description:
        'Measure a path in a proposal and see what is in its way. say is ready to tell the person: length, what to buy and what was found. blocked and unknown list the longest stretches, in metres along each segment from its start, with what is in the way and the frame that shows it. Unknown means no camera showed the space to be free. attention lists everything else the person should hear. Give compare to set a second path or revision beside the first. radius goes up to 0.15 and clearance up to 0.2.',
      annotations,
      inputSchema: z.strictObject({
        room,
        proposal: z.string(),
        ...at,
        compare: z.strictObject(at).optional(),
        radius: z.number().optional().describe('Half the thickness, in metres. 0.003 unless given.'),
        clearance: z
          .number()
          .optional()
          .describe(
            'Free space wanted all round it, in metres. Leave it out for a cable or pipe that runs along a wall, floor or desk: with it, a run near a surface reads unknown or blocked.',
          ),
        slack: z
          .union([z.strictObject({ metres: z.number() }), z.strictObject({ percent: z.number() })])
          .optional(),
        sold: z.array(z.number()).optional().describe('Lengths sold, in metres. Rounded up to the next one.'),
      }),
    },
    ({ room, proposal, alternative, path: id, compare, radius, clearance, slack, sold }) =>
      answer(async () => {
        const options = { radiusMetres: radius, clearanceMetres: clearance, slack, soldMetres: sold }
        const at = { alternative, path: id }
        const found = await renderRoute(await scanOf(room), proposal, at, options, compare)
        const short = (route: Extract<Awaited<ReturnType<typeof renderRoute>>, { to: unknown }>['to']) => ({
          path: route.path,
          alternative: route.alternative,
          ...briefRoute(route),
          reference: route.reference,
        })
        return 'comparison' in found
          ? {
              recordingId: found.from.recordingId,
              change: found.comparison.change,
              from: short(found.from),
              to: short(found.to),
            }
          : { recordingId: found.recordingId, ...short(found) }
      }),
  )
}

function overlayTool(server: McpServer) {
  server.registerTool(
    'show_proposal',
    {
      description:
        'Show one revision of a proposal on the room: the plan from above, a 3D view and an original photograph, with the same pink marks and labels. Use it to show where equipment goes and how a path runs. Pink is proposed and not in the room. A thin pale line is behind something, and a hollow one may be. Each picture has its own file, and say tells what is visible, hidden or outside in it. Pass that on. shares are good to within sharesWithin. A mark without a name has a number, the same in every picture, listed below the picture. Kumo chooses the photograph and the angle, and why says how. Pass frame, or view from a view_room reference, to choose. omitted says why a picture is missing. Never describe one that was not returned. Pass a picture reference back as the arguments to draw it again, alone and sharper.',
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
        const { made, answer } = await renderOverlay(await scanOf(room), ask, async (_, count) => ({
          most: count > 1 ? mostSetBytes : mostImageBytes,
        }))
        const { items, pictures } = briefOverlay(made.map(({ picture }) => picture))
        const { recordingId } = answer
        const shown: CallToolResult[] = []
        for (const [i, { kind, shows, brief }] of pictures.entries())
          shown.push(await show(`proposal_${shows}`, kind, made[i].jpeg, { recordingId, ...brief }))
        const result = reply({
          ...answer,
          items,
          pictures: shown.map(({ structuredContent }) => {
            const { recordingId: _, ...one } = structuredContent as Record<string, unknown>
            return one
          }),
        })
        result.content.push(...shown.flatMap(({ content }) => content.filter(({ type }) => type === 'image')))
        return result
      }),
  )
}

function fitTools(server: McpServer) {
  const rules = z
    .record(z.string(), z.number())
    .optional()
    .describe(
      'Change an assumption, in metres: chairMetres, walkMetres, kneeMetres, shelfMetres. The answer lists those it used.',
    )
  server.registerTool(
    'place_products',
    {
      description:
        'Put products in a room as named layouts, save them as a proposal and learn whether each fits. Kumo opens no links: read the page yourself and pass what it prints. products: {key: {name, kind, source: {url or title, read: date}, unit: mm|cm|m|in|ft, size: {width, depth, height}, clearUnder: {height}, inUse: {front}, seated: true if someone sits at it, parts: [{name, at: [right, up, front] from its left bottom back corner, size: [width, height, depth]}], colour: "#c49a6c", material, light: {colour}}}. Width is along the front. Each length is {value, words}: value as printed, such as 62½ in or 5\'2", and words copied exactly from the page, never tidied. When Kumo cannot read the words it says so in notes and takes the value as stated by you. Leave out what the source does not say and needs will tell you what to ask. Add assumed: true to a length only when the person agreed to assume it. layouts: {name, place: [{id, product: key, where}], takeOut: [object IDs]}, or {name, change: [{id, size, where, colour, light, remove}]} for a new revision of a saved one, or with from to change a copy. To move a thing already there, give object: its ID instead of product. where is one of {instead: object ID} (takes it out and uses its place), {wall: ID, near: [x, z]} (back against that wall), {above: id, gap}, {under: id}, {at: [x, z], yawDegrees}. Inside where you can add height above the floor for what hangs, gap from the wall, flush: left|right for a corner, and shift: {right, front, up}, all in metres. Only the replaced thing itself goes. What stands on it stays until its ID is in takeOut too, so ask the person. List what is stood on or hung under first. answer is fits, does not fit or cannot tell. usable covers the chair, the walk, knees, doors and windows. say is ready to pass on, verdict first. settle says what look or tape reading would decide it, most useful first. notes name what Kumo assumed. tryMoving is there only when Kumo checked the moved place: send it back as a change.',
      annotations: writes,
      inputSchema: z.strictObject({
        room,
        proposal: z.string().describe('Name for this question, such as new desk.'),
        products: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
        layouts: z.array(z.record(z.string(), z.unknown())).min(1).max(4),
        rules,
        dryRun: z.boolean().optional(),
      }),
    },
    ({ room, proposal, dryRun, ...ask }) =>
      attempt(async () => {
        const { layouts, ...answer } = await placeLayouts(
          await scanOf(room),
          proposal,
          ask as unknown as Parameters<typeof placeLayouts>[2],
          dryRun,
        )
        return reply({
          ...answer,
          layouts: layouts.map((layout) => ({ ...layout, detail: undefined })),
        })
      }),
  )
  server.registerTool(
    'show_layouts',
    {
      description:
        'Check one saved layout again, or two side by side, and show them: the room before, the same view after, a plan to scale and a marked photograph. Name a layout, or name@revision. Every after picture uses the camera of the before picture. Pass view back to keep that camera after a change. Pink outlines are proposed. Shapes are simple and colours and light are illustrative: say so, and never describe how bright a light is. Hatching was never scanned.',
      annotations,
      inputSchema: z.strictObject({
        room,
        proposal: z.string(),
        layouts: z.array(z.string()).min(1).max(2),
        pictures: z
          .array(z.enum(fitPictures))
          .min(1)
          .optional()
          .describe('All for one layout. Before, after and plan for two.'),
        view: z.record(z.string(), z.unknown()).optional().describe('view from an earlier answer.'),
        frame: z.int().optional().describe('Photograph to use, and to stand where it was taken.'),
        rules,
        detail: z
          .boolean()
          .optional()
          .describe('true adds every side, hit, unseen place and check in words.'),
      }),
    },
    ({ room, proposal, layouts, pictures, view, frame, rules, detail }) =>
      attempt(async () => {
        const wanted = pictures ?? (layouts.length > 1 ? (['before', 'after', 'plan'] as const) : fitPictures)
        const found = await checkLayouts(await scanOf(room), proposal, layouts, rules, {
          pictures: wanted,
          view,
          frame,
          save: async (_, count) => ({ most: Math.min(mostImageBytes, Math.floor(mostFitBytes / count)) }),
        })
        const { pictures: drawn = [], layouts: fits, recordingId, ...answer } = found
        const shown = await Promise.all(
          drawn.map(({ jpeg, kind, width: _, ...one }) => show(`layout_${one.shows}`, kind, jpeg, { recordingId, ...one })),
        )
        const result = reply({
          recordingId,
          ...answer,
          layouts: fits.map(({ detail: all, ...layout }) => ({
            ...layout,
            ...(detail ? { detail: wordedDetail(all) } : {}),
          })),
          pictures: shown.map(({ structuredContent }) => {
            const { recordingId: _, ...one } = structuredContent as Record<string, unknown>
            return one
          }),
        })
        result.content.push(...shown.flatMap(({ content }) => content.filter(({ type }) => type === 'image')))
        return result
      }),
  )
}

type Shown = {
  shows: 'plan' | 'photograph'
  kind: 'drawn' | 'photograph'
  frame: number | null
  jpeg?: string
}

async function withPictures(recordingId: string, answer: Record<string, unknown>, pictures: Shown[]) {
  const shown = await Promise.all(
    pictures.map(({ shows, kind, frame, jpeg }) =>
      show(`things_${shows}`, kind, jpeg, { recordingId, shows, ...(frame === null ? {} : { frame }) }),
    ),
  )
  const result = reply({
    ...answer,
    pictures: shown.map(({ structuredContent }) => {
      const { recordingId: _, ...one } = structuredContent as Record<string, unknown>
      return one
    }),
  })
  result.content.push(...shown.flatMap(({ content }) => content.filter(({ type }) => type === 'image')))
  return result
}

function walkTool(server: McpServer) {
  server.registerTool(
    'walk_home',
    {
      description:
        'Walk through joined rooms along floor a camera saw, as they are and with proposed layouts. Returns one strip of pictures: each stop drawn from the scan and as a simplified model with plain blocks, from the same camera, now and proposed. Give the rooms to join, or a place. Without from and to it visits every room it can reach. Room numbers are those of draw_home for the same rooms. proposed names saved layouts from place_products or create_proposal, up to one of each thing. To see stops larger, pass reference back with station, and looks or states to choose: photograph is the nearest original. page true also writes one offline page the person can step through: give them its file. It takes about 2 seconds more for each stop, so for a long walk ask for the page in a second call with reference. Say its say lines. No picture here is a photograph unless its kind says so. Hatching was never recorded, so never describe what is there. Orange was worked out and not seen. A tan panel is a door that stood open. Violet was seen but left out of the simple drawing. Pink is proposed and not in the home. If it refuses with still_comparing, call it again the same way.',
      annotations,
      inputSchema: z.strictObject({
        place: z.string().optional().describe('Place name or ID from list_places.'),
        rooms: z.array(room).min(1).max(12).optional(),
        from: z.string().optional().describe('A room such as "Room 1", a thing ID from draw_home, or "x,z".'),
        to: z.string().optional(),
        through: z.array(z.string()).min(2).max(12).optional().describe('Several places in order, instead of from and to.'),
        cameras: z
          .array(z.strictObject({ eye: spot, target: spot, fov: z.number().optional(), name: z.string().optional(), recording: z.string().optional() }))
          .min(1)
          .max(24)
          .optional()
          .describe('Your own cameras instead of a path, in the coordinates of draw_home, or of the recording named.'),
        proposed: z
          .array(z.strictObject({ room: room.optional(), proposal: z.string(), layout: z.string().describe('Layout or alternative name, or name@revision.') }))
          .max(4)
          .optional(),
        reference: z.record(z.string(), z.unknown()).optional().describe('Pass the whole reference from walk_home, including any anchors for other floors. Kumo looks up the recordings. Omit the route, cameras and layouts.'),
        station: z.int().optional().describe('One stop, larger, instead of the strip.'),
        looks: z.array(z.enum(stationPictures)).min(1).optional(),
        states: z.array(z.enum(walkStates)).min(1).optional(),
        page: z.boolean().optional(),
      }),
    },
    ({ station, looks, states, page, ...ask }) =>
      attempt(async () => {
        if ((looks || states) && station === undefined) throw new Refusal('invalid_argument', 'Give station with looks or states.', 'request')
        const count = (looks?.length ?? 2) * (states?.length ?? 2)
        const made = await renderWalk(
          { ...ask, cameras: ask.cameras as GivenCamera[] | undefined },
          station === undefined
            ? { strip: { most: mostImageBytes }, page: page || undefined }
            : { strip: false, page: page || undefined, stop: { station, looks, states, most: Math.min(mostImageBytes, Math.floor(mostWalkBytes / count)) } },
          90,
        )
        const answer = briefWalk(made.told, station)
        const { recordingId } = answer
        const drawn = made.strip
          ? [{ look: 'strip', kind: 'rendered' as const, say: 'Every stop, drawn from the scan and simplified. Not photographs.', jpeg: made.strip.jpeg }]
          : made.pictures.map(({ path: _, width: _w, height: _h, ...one }) => one)
        const shown = await Promise.all(drawn.map(({ jpeg, kind, ...one }) => show(`walk_${one.look}`, kind, jpeg, { recordingId, ...one })))
        const result = reply({
          ...answer,
          ...(made.page ? { page: made.page } : {}),
          seconds: made.seconds,
          ...(made.missing.length ? { missing: made.missing } : {}),
          pictures: shown.map(({ structuredContent }) => {
            const { recordingId: _, ...one } = structuredContent as Record<string, unknown>
            return one
          }),
        })
        result.content.push(...shown.flatMap(({ content }) => content.filter(({ type }) => type === 'image')))
        return result
      }),
  )
}

function thingTools(server: McpServer) {
  const pixel = z
    .strictObject({ frame: z.int(), x: z.int(), y: z.int() })
    .describe('Upright original pixels, as in look_closer.')
  server.registerTool(
    'list_things',
    {
      description:
        'List every separate thing Kumo found, with one labelled crop each on a sheet. Kumo does not know what they are: look at the crops, check with look_closer when unsure, and save names with correct_things. Give things with one ID or name for all its details, or two for the distance between them; with frame, also which is in front in that photograph. Give pixel to learn which listed thing a photograph shows. Say sizes as say words them. where is what it stands on or hangs on. mayBeOneWith and why say when an entry may be part of another, or more than one thing: look before you count it. leftOut counts what was too poorly seen or is wall or ceiling. A thing missing here may still be in the room.',
      annotations,
      inputSchema: z.strictObject({
        room,
        things: z.array(z.string()).min(1).max(2).optional().describe('IDs or saved names.'),
        frame: z.int().optional(),
        pixel: pixel.optional(),
        page: z.int().optional(),
      }),
    },
    ({ room, things, frame, pixel, page }) =>
      attempt(async () => {
        if (
          [things, pixel, page].filter((v) => v !== undefined).length > 1 ||
          (frame !== undefined && !things)
        )
          throw new Refusal(
            'invalid_argument',
            'Give things (with frame if you like), pixel or page.',
            'request',
          )
        const path = await scanOf(room)
        if (pixel) return reply(await thingAt(path, pixel))
        if (things) {
          const { pictures, ...answer } = await showThings(path, things, { frame }, mostSetBytes)
          return withPictures(answer.recordingId, answer, pictures)
        }
        const { jpeg, ...list } = await listThings(path, { page })
        return show('things', 'photograph', jpeg, list)
      }),
  )
  server.registerTool(
    'trace_cable',
    {
      description:
        'Follow a cable through every photograph, from a thing or from a pixel on the cable. Each end is contact seen, disappears (hiddenBy says behind what) or lost. A contact with join: lies on it only touches the thing and is not a connection. Only connection: verified means a connection was seen from end to end. Report unproven ones as unproven, with why. notJoined lists cables that look the same with a gap Kumo could not follow: never call them one cable or guess where they go. An end that disappears behind a thing is not known to touch it or to come from it. If nothing is found from a thing, or Kumo refuses with cables_too_tangled, find the cable with look_closer and give a pixel in its middle where it runs alone. From a pixel Kumo can also follow a thin cable in the full photographs: followed.say tells how far and where it stopped. With onlyInPicture its length and place in the room are unknown: give no length. If betterPhotograph is there, try that pixel next. Pass that on even when it is unproven, and check the marked photograph yourself: the cable runs between the two thin blue lines. Otherwise blue lines are cables that were seen. A filled dot is an end at the side of a thing, a ring is where it goes out of sight, a cross is where it was lost or only lies on something.',
      annotations,
      inputSchema: z.strictObject({
        room,
        thing: z.string().optional().describe('ID or saved name.'),
        pixel: pixel.optional(),
      }),
    },
    ({ room, thing, pixel }) =>
      attempt(async () => {
        const { pictures, cables, ...answer } = await traceCable(await scanOf(room), { thing, pixel }, mostSetBytes)
        const short = cables.map(({ path: _, ends, ...cable }) => ({
          ...cable,
          ends: ends.map(({ why: _, photographsThatShow: __, ...end }) => end),
        }))
        return withPictures(answer.recordingId, { ...answer, cables: short }, pictures)
      }),
  )
  server.registerTool(
    'match_things',
    {
      description:
        'Match the things of a later scan to those of an earlier one of the same place: same, moved, uncertain or not listed before, each with its evidence, and what is missing. Position decides first, so both scans must be aligned in one place (list_places). Two things that only look alike are never matched, and one earlier thing never matches two later ones. Pass on uncertain, not seen and why. Give pair as [earlier ID, later ID] to check one match.',
      annotations,
      inputSchema: z.strictObject({
        earlier: room,
        later: room,
        pair: z.array(z.string()).length(2).optional(),
      }),
    },
    ({ earlier, later, pair }) =>
      attempt(async () =>
        reply(
          await matchThings(await scanOf(earlier), await scanOf(later), {
            pair: pair as [string, string] | undefined,
          }),
        ),
      ),
  )
  server.registerTool(
    'correct_things',
    {
      description:
        "Save names and corrections in Kumo's own notes, in one call. They never change the scan or a measured value, are marked as made by an AI app and can be undone. Only name what you recognised in a picture, never a thing for looking like another. edits: {name: ID, as, what}, {merge: [ID, ID]} for one thing listed twice, {split: ID, above: height in scan metres, or box: [x0,y0,z0,x1,y1,z1]}, {reject: ID, recording: full ID of the other scan, other: ID there} for a wrong match, {undo: edit ID}. Add why when it helps.",
      annotations: writes,
      inputSchema: z.strictObject({
        room,
        edits: items,
        revision: z.int().optional().describe('From list_things, to refuse if someone changed it since.'),
        dryRun: z.boolean().optional(),
      }),
    },
    ({ room, edits, revision, dryRun }) =>
      attempt(async () => {
        const by = { kind: 'agent' as const, name: server.server.getClientVersion()?.name ?? null }
        return reply(await correctThings(await scanOf(room), edits, by, { revision, dryRun }))
      }),
  )
}

function createServer() {
  const server = new McpServer({ name: 'kumo', version: '0.1.0' }, { instructions })
  server.registerTool(
    'list_rooms',
    {
      description:
        'Start here. Lists recorded rooms by name, ID and date. Use an ID when names repeat. A room whose source is video has pictures but no scale: only look_closer reads it.',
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
    'read_objects',
    {
      description:
        'List the separate things in a room, such as table-1 and table-2, or describe one by object ID, a box in metres or a photograph pixel. Say sizes as say words them. seen is only what the scan holds, so a hidden side may reach further. unsure says what may or may not belong to it. frames are photographs to check it in with look_closer.',
      annotations,
      inputSchema: z.strictObject({
        room,
        object: z.string().optional().describe('Object ID from this tool or from draw_plan.'),
        box: z.array(z.number()).length(6).optional().describe('[x0, y0, z0, x1, y1, z1] in metres, Y up.'),
        pixel: z
          .strictObject({ frame: z.int(), x: z.int(), y: z.int() })
          .optional()
          .describe('Upright original pixels, as in look_closer.'),
      }),
    },
    ({ room, object, box, pixel }) =>
      attempt(async () => {
        const picks = [
          ...(object === undefined ? [] : [{ id: object }]),
          ...(box === undefined ? [] : [{ box }]),
          ...(pixel === undefined ? [] : [{ pixel }]),
        ]
        if (picks.length > 1)
          throw new Refusal('invalid_argument', 'Pick with one of object, box or pixel.', 'request')
        return reply(await briefObjects(await scanOf(room), picks[0]))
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
        'See photographs from across the recording on one labelled contact sheet. Omit page for an overview. Use pages 1 through pages with the same count (default 40, max 60) to check every stored frame in order. For last seen work backwards, then confirm and box the latest match with look_closer.',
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
        const {
          jpeg,
          path: _,
          frames,
          ...sheet
        } = await renderSheet(await scanOf(room), {
          page: page?.toString(),
          count: count?.toString(),
          from,
          to,
        })
        return show('look_over', 'photograph', jpeg, {
          ...sheet,
          frames: frames.map(({ index, time }) => ({ frame: index, time })),
        })
      }),
  )
  server.registerTool(
    'look_closer',
    {
      description:
        'See one photograph from the recording, by frame or by time in seconds. A room that is only a video takes time alone. Use grid and zoom to locate edges. Read labels in original upright pixels, never displayed pixels. Use box to mark a sighting and return a reference.',
      annotations,
      inputSchema: z.strictObject({
        room,
        frame: z.int().optional(),
        time: z.number().optional(),
        grid: z.boolean().optional(),
        zoom: box.optional(),
        box: box.optional(),
      }),
    },
    ({ room, frame, time, grid, zoom, box }) =>
      attempt(async () => {
        const found = await findRoom(room)
        if (found.source === 'video') {
          if (time === undefined || [frame, grid, zoom, box].some((v) => v !== undefined))
            throw new Refusal(
              'invalid_argument',
              `"${found.name}" is an ordinary video. Give only time, in seconds below ${found.seconds}.`,
              'request',
            )
          const { jpeg, result } = await renderMoment(found.path, time)
          return show('look_closer', 'photograph', jpeg, result)
        }
        const {
          jpeg,
          path: _,
          ...picture
        } = await renderPicture(found.path, {
          frame: frame?.toString(),
          time: time?.toString(),
          grid,
          zoom: zoom?.join(','),
          box: box?.join(','),
        })
        return show('look_closer', 'photograph', jpeg, picture)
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
        'Draw one room from above, to scale, with its measurements: wall lengths, where furniture stands and how big it is. Say each size as say gives it: "at least" means an end was not seen, "up to" that the back was hidden. frames are the photographs it was read from. A walked gap has crossedAtFrame in this recording. It gives no guarantee of clearance. Black walls were seen, orange was worked out and hatching was never seen. A wall end that is open or crossing is not a corner and may go on, so never describe walls that are not listed. Names come from the phone, so an object is something it could not name. Pass on seen_past_wall: a further room, window view or mirror was left out. point is a place on that thing itself, as near its middle as Kumo could find, in metres and ready for points in view_room. It is null for an opening, and where Kumo could not be sure which surface belongs to the thing. inPlan is the pixel of point in this picture, or the middle of the outline when point is null.',
      annotations,
      inputSchema: z.strictObject({ room }),
    },
    ({ room }) =>
      attempt(async () => {
        const { jpeg, brief } = await renderBrief(await scanOf(room))
        return show('plan', 'drawn', jpeg, brief)
      }),
  )
  server.registerTool(
    'show_revisit',
    {
      description:
        'Check for differing heights on return visits and sudden 3D shifts in a walk. Give a recording ID or pass showRevisit from a draw_home join. Pass an ID from views or steps for another comparison. Show the image and say line. A possible_shift or possibleShift is a local estimate between frames. Do not apply it to the walk. A close match here cannot settle other areas and insufficient_overlap means unknown.',
      annotations,
      inputSchema: z.strictObject({ room, view: z.string().optional() }),
    },
    ({room, view}) =>
      attempt(async () => {
        const {jpeg, path: _, ...details} = await renderRevisit(await scanOf(room), view)
        return show('revisit', 'drawn', jpeg, details)
      }),
  )
  server.registerTool(
    'show_overlap',
    {
      description:
        'Compare how two walks or a walk and room pass line up in one small area. Give the two recording IDs from a draw_home join, in the order of the join. Choose view from walk.local.views or pass a join’s showOverlap directly. Returns the same camera views and upright surfaces under the whole placement and the local estimate. Show the image and say line. Use only the coloured ranges inside the crop. Brown ticks flag abrupt camera motion. Red and cyan can reflect a change in light, an occlusion, motion or drift. Never use a local comparison to place the home or to measure across walks.',
      annotations,
      inputSchema: z.strictObject({ from: room, to: room, view: z.string().optional() }),
    },
    ({from, to, view}) =>
      attempt(async () => {
        const {jpeg, path: _, ...details} = await renderOverlap(await scanOf(from), await scanOf(to), view)
        return show('overlap', 'rendered', jpeg, details)
      }),
  )
  const modelSpot = z.tuple([z.number(), z.number(), z.number()]).describe('Position in model metres, Y up.')
  const modelFrame = { recordingId: z.string(), frame: z.int().min(0) }
  const modelOptions = {
    at: z
      .union([z.string().min(1), z.strictObject(modelFrame)])
      .optional()
      .describe(
        'Use a saved label or a camera from viewpoints or a depth example. Omit floor, eye and target.',
      ),
    floor: z
      .int()
      .min(1)
      .nullable()
      .optional()
      .describe('One-based floor, or null for all floors. Defaults to floor 1.'),
    cut: z.boolean().optional().describe('Hide surfaces over 2.1 metres above each floor. Defaults to true.'),
    look: z.enum(modelLooks).optional(),
    eye: modelSpot.optional(),
    target: modelSpot.optional(),
    fov: z.number().optional(),
    probes: z
      .array(z.tuple([z.int(), z.int()]))
      .max(100)
      .optional(),
    page: z.boolean().optional().describe('Save a private, self-contained viewer with the textured model.'),
  }
  server.registerTool(
    'build_home_model',
    {
      description:
        'Build one textured 3D model from connected depth recordings. Give place or rooms as in draw_home. Returns a rendered view and a private GLB in metres. Keep the id for inspect_home_model. Append view.fragment or a hit’s view.probes[].fragment to the matching page URL. Check model.reused and page.reused for verified repeats. See refinement.surface for local camera adjustments checked across joined walks. Extra photos recover colour only. See surface.recoveredTriangles. Use depth for shape. A gap means unknown. Use source measurements for fit.',
      annotations: writes,
      inputSchema: z.strictObject({
        place: z.string().optional(),
        rooms: z.array(room).min(1).max(12).optional(),
        stops: z
          .array(z.strictObject({ ...modelFrame, label: z.string().min(1).max(64) }))
          .max(48)
          .optional()
          .describe(
            'Name exact camera frames and prefer those photos for colour. Check viewpoints[].photoTriangles. One caller-supplied label per frame.',
          ),
        previews: z
          .boolean()
          .optional()
          .describe(
            'Include reduced camera views on the offline page, including surfaces beyond the cutaway.',
          ),
        ...modelOptions,
      }),
    },
    ({ place, rooms, page, ...view }) =>
      attempt(async () => {
        const { result, image } = await renderModel(
          { request: { place, rooms }, output: true },
          { ...view, page: page || undefined, inline: true },
        )
        return show('model', 'rendered', image && Buffer.from(image).toString('base64'), result)
      }),
  )
  server.registerTool(
    'inspect_home_model',
    {
      description:
        'Open a saved build_home_model result by id without reprocessing the scans. Choose a floor and look or a camera. Probe pixels in this 1280 by 800 view for an example of supporting depth, conflicting depth and the separate photo texture. A supplemental texture came from an extra camera. A foreground hit is a patch from one depth image supported at each corner by another frame. Append view.fragment or a hit’s view.probes[].fragment to the matching page URL. Send lookCloser to look_closer. A depth example is at a nearby vertex. Missing surfaces cannot establish clearance.',
      annotations: writes,
      inputSchema: z.strictObject({
        modelId: z.string(),
        ...modelOptions,
      }),
    },
    ({ modelId, page, ...view }) =>
      attempt(async () => {
        const { result, image } = await renderModel(
          { modelId },
          { ...view, page: page || undefined, inline: true },
        )
        return show('model', 'rendered', image && Buffer.from(image).toString('base64'), result)
      }),
  )
  server.registerTool(
    'check_home_model',
    {
      description:
        'Compare a saved home GLB with reserved depth in the original recordings. Append shown.sample.fragment to the matching page URL to open the model hit in 3D. Omit rooms to find the originals by ID. surfaceAdjusted tells whether nearby depth views refined the model cameras. Returns one recorded photo, the model from that camera and a difference map, with separate counts for gaps and missing readings. At the ring, shown.sample.neighbours compares adjacent depths. Read byConfidence and shown.sample.measured.confidence for sensor confidence when depth is available. A possibleOutline warns about different surfaces. Set closeUp to compare the shown point and patch with a local reconstruction in the same picture. Check closeUp.point.sharedMiss when both models agree but miss the sensor. closeUp.crossCheck compares all three depths against other reserved cameras. closeUp.otherViews uses the frames that placed the close-up. Pass samples[].lookCloser from either group to look_closer for the source photo. A missing close-up keeps the home check and explains why. Pass shown.sample.measured.buildDetail to build_detail for the private 3D file. The reuse field reports saved recording hashes and camera corrections used. Uses up to 12 reserved frames per recording by default. This checks agreement with the scans. Use independent measurements for fit.',
      annotations,
      inputSchema: z.strictObject({
        modelId: z.string(),
        rooms: z.array(room).min(1).max(12).optional(),
        at: z.union([z.string().min(1), z.strictObject(modelFrame)]).optional().describe('A label to check a nearby reserved view, or an exact reserved recordingId and frame.'),
        pixel: z.tuple([z.int(), z.int()]).optional().describe('An upright original pixel [x,y] in the selected reserved photo. Requires at.'),
        all: z.boolean().optional().describe('Check every reserved camera. Omit at.'),
        closeUp: z.boolean().optional().describe('Also compare a close-up at the one marked point in shown.'),
      }),
    },
    ({ modelId, rooms, at, all, pixel, closeUp }) =>
      attempt(async () => {
        const paths = rooms && (await Promise.all(rooms.map(scanOf)))
        const { jpeg, result } = await renderCheck({ modelId }, paths, { at, all, pixel, closeUp })
        return show('model-check', 'drawn', jpeg, result)
      }),
  )
  server.registerTool(
    'draw_home',
    {
      description:
        'Draw several recordings of one home on a single plan to scale, with rooms, openings, furniture and floor nobody saw. Kumo computes the joins without saving place mappings. cost.homeReused says whether the combined home was reused after checking the sources and joins. Each placement maps into its own group. For a walked opening or a route through it, pass a crossings entry with room and frame to look_closer. A frame seen from both sides can lack a confirmed crossing. For inferredFrame or sameCrossing the clear width is unknown. Send inferredFrame.observations[].lookCloser or sameCrossing[].lookCloser to look_closer. Count overlapping readings in sameCrossing once. An observation can give its offset along the hall in alongHallMetres. A small room can include walkedEntrance. Pass its lookCloser to look_closer for a photo inside. On a route, through[].recordedPassage cites both crossings. The clear width is unknown. On no_route, pass passageViews[].lookCloser to look_closer to compare views of a blocked turn. For a photo looking through an opening, pass approach.lookCloser to look_closer if present. Its from and to are rooms in the direction of the photo. The camera crossed later at approach.crossedAtFrame. A lower sampleTopMetres means that the top of the opening was outside the depth check. A photo cannot establish headroom. For the other direction use approach.reverse when present, with its own lookCloser and crossedAtFrame. For a room pass, walk.pass.heldOut.pairs identifies the matching frames in the pass and the longer walk. Report any walk.localGap and its two frames before relying on that area. Pass showOverlap to show_overlap for a local comparison. Only walk.local.gapView covers that gap. Report revisit.say and pass showRevisit to show_revisit for differences within a single walk. Give place, or rooms with every recording to join. Set page to true for a local offline 3D file at page.path with recording, floor and camera controls. page.views are checked crops for comparison only, never use their local fits for measurements or routes. Swap from and to for the same route in reverse. They add a route along observed floor and, for two things, a straight distance. Each endpoint is a room such as "Room 1", a thing or opening ID from the answer, or "x,z". Recordings it cannot join are drawn apart: say so, never guess where they go, and pass on refused.nextView. Report contradictions and disagreements; if a wall was looked through, the join may be wrong. join_in_doubt means a route or distance would rest on such a join: say so and pass on nextView. A door seen shut or partly open in one recording does not block a route when another recording looked or walked past it: mention it. door_in_the_way means no recording did: name the recordings and pass on nextView. A route with narrowest is too narrow for a person there. For a distance or route, relativeJoins traces the error at each change of recording. A local view can widen the estimate. Use the range in the answer and keep the original placement. Say sizes and errors as say words them; seenOnlyInPartIn means that recording did not see the whole thing. betterViews says what to film next, numbered as in the picture. A route is not a promise that it is clear at every height. If it refuses with still_comparing, call it again the same way. For one room pass its drawPlan to draw_plan and its viewRoom to view_room; those use that recording own coordinates, not the home ones.',
      annotations,
      inputSchema: z.strictObject({
        place: z.string().optional().describe('Place name or ID from list_places.'),
        rooms: z.array(room).min(1).max(12).optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        page: z.boolean().optional().describe('Save a private offline 3D home for inspection.'),
        refine: z.boolean().optional().describe('With page, compare camera positions adjusted across joined walks. Check page.refinements before using the reconstruction. Original samples, plan and measurements stay unchanged.'),
        previews: z.boolean().optional().describe('With page, include reduced camera views for selected points. Includes areas outside the cutaway.'),
      }),
    },
    (request) =>
      attempt(async () => {
        const { jpeg, path: _, ...home } = await renderHome(request, undefined, 90)
        return show('home', 'drawn', jpeg, home)
      }),
  )
  const site = z
    .union([z.string(), z.strictObject({ recording: z.string(), at: spot })])
    .describe('A thing or room ID from draw_home such as "home-1/table-1", "x,z" in the group of the plan the other places are in, or {recording, at: [x, y, z]} in the coordinates of one recording.')
  const network = {
    targets: z
      .array(z.union([z.string(), z.strictObject({ at: site, name: z.string().optional(), within: z.number().optional() })]))
      .optional()
      .describe('Areas that matter, such as "Room 2", or the floor within metres of a place.'),
    equipment: z
      .strictObject({ band: z.enum(['2.4', '5', '6']).optional(), powerDbm: z.number().optional(), antennaDbi: z.number().optional() })
      .optional()
      .describe('Assumed as 5 GHz, 20 dBm and 0 dBi unless given.'),
    entry: z
      .strictObject({ at: site, height: z.number().optional(), known: z.enum(['seen', 'told', 'assumed']).optional() })
      .optional()
      .describe('Where the internet comes in, and how you know. Leave it out if nobody knows.'),
  }
  server.registerTool(
    'plan_network',
    {
      description:
        'Compare 2 to 4 layouts of routers in a home by estimated coverage, cable length and what is in the way of the cable, with one map each. Everything about coverage is estimated from distance and walls, never measured: use that word. Kumo tries each wall as plasterboard, brick and concrete each door open and shut, and moves computed joins with their parent. targetSamples counts which recording each floor point follows. For a target at recording coordinates, points follow that recording where it saw the floor. For join_loose, placementChecks names the wall and path behind each question mark. Use seenIn[].lookCloser with look_closer to inspect that part of the wall when available. ranking.result is ranked only when one layout wins whatever those are and nothing it rests on is unknown or contradicted, otherwise cannot_rank with the reason, what decides it and how to settle it. Say the say lines. Every layout gets the same targets, equipment and entry, or it is refused. The router without a backhaul is wired to the entry, the others to it by cable or wireless. If several have none, Kumo picks the one that needs least cable. A router on a thing stands on top of it; at a bare point give its height above the floor. Give walls only when a person said or a photograph shows what one is made of. readings are what a phone measured: pass them as given, with the place of the router that was heard. Report each difference, never blend the two. Made-up readings and other bands never confirm anything. proposal saves the places and cables of each layout for show_proposal, listed in saved. Rooms are numbered by the recordings given, so pass the same rooms as to draw_home. If it refuses with still_comparing, call it again the same way.',
      annotations: writes,
      inputSchema: z.strictObject({
        place: z.string().optional().describe('Place name or ID from list_places.'),
        rooms: z.array(room).min(1).max(12).optional(),
        ...network,
        layouts: z.array(
          z.strictObject({
            name: z.string(),
            routers: z.array(
              z.strictObject({ name: z.string().optional(), at: site, height: z.number().optional(), backhaul: z.enum(['cable', 'wireless']).optional() }),
            ),
            ...network,
          }),
        ),
        walls: z
          .array(z.strictObject({ id: z.string().describe('Wall ID, or "all".'), is: z.array(z.enum(wallMaterials)), because: z.string() }))
          .optional()
          .describe('Two statements about one wall that disagree are refused with wall_told_twice: ask the person which is right.'),
        readings: z
          .array(
            z.strictObject({
              at: site,
              height: z.number().optional(),
              router: site,
              routerHeight: z.number().optional(),
              time: z.string(),
              device: z.string(),
              band: z.enum(['2.4', '5', '6']),
              dbm: z.number(),
              synthetic: z.boolean().optional(),
            }),
          )
          .optional(),
        floors: z
          .strictObject({ is: z.array(z.enum(floorMaterials)), because: z.string() })
          .optional()
          .describe('What the floors between storeys are, only when a person said.'),
        enoughDbm: z.number().optional(),
        receiverHeight: z.number().optional().describe('Height of the phone above the floor in metres, 1 unless given.'),
        proposal: z.string().optional().describe('Name to save the layouts under, for show_proposal.'),
      }),
    },
    ({ place, rooms, proposal, ...request }) =>
      attempt(async () => {
        const answer = await renderNetwork({ place, rooms, proposal, network: request }, undefined, 90)
        return show('network', 'drawn', answer.jpeg, briefNetwork(answer))
      }),
  )
  const mark = z.strictObject({ frame: z.int(), x: z.int(), y: z.int() })
  server.registerTool(
    'what_changed',
    {
      description:
        'Compare two recordings of one place: what moved, is gone, is new, is unsure, was not seen again, which walls and doors differ, and which saved names, plans, routes and readings still hold. Give place (its newest recording and the last one before it of the same rooms are taken), or place with earlier and later, or earlier and later alone. Each is a room, or for a place also a time such as 2027-01-05T09:30:00Z. Repeat say in order: what was not looked at comes first. Gone means its place was looked at and is empty. Not seen means nothing is known, so never call it gone or unchanged, and pass on what hid it. Only say that nothing changed about what both recordings saw. Unsure stays unsure: name both candidates, but for changes with stillThere the count in say is enough. standing gives a verdict and a reason for each saved thing. check again means neither confirmed nor broken, so never call that plan fine: pass on which part was not seen. Name everything in notChecked, and when it gives a recording, call this again with that one as earlier. If it refuses with unknown_alignment, do not stop: look_over both rooms, find photographs that show the same wall or door, then look_closer at each with grid and zoom, and call this again with landmarks. Mark sharp corners of fixed things, such as a door frame, a window, a hung picture or a socket, never of furniture, in upright original pixels just inside the edge, spread over at least 0.8 m and at different heights, from two walls if you can. If the rooms clearly are not the same place, say so instead. It names a landmark that does not fit: look again and correct it. The landmarks are used for this answer only: say that you marked them. Nothing saved is changed. IDs belong to the recording they are listed under. The plan is in the coordinates of the earlier room; photographs are pairs, earlier on the left, numbered as in changes. Readings whose clock is unknown have no order: give the possible ones.',
      annotations,
      inputSchema: z.strictObject({
        place: z.string().optional().describe('Place name or ID from list_places.'),
        earlier: z.string().optional(),
        later: z.string().optional(),
        sizes: z.array(z.record(z.string(), z.unknown())).max(10).optional().describe('References from measure in the earlier room.'),
        landmarks: z
          .array(z.strictObject({ earlier: mark, later: mark, name: z.string().optional() }))
          .optional()
          .describe('At least 3, better 5, of the same fixed places in both rooms, when Kumo could not fit them by itself. name says what it is.'),
      }),
    },
    (request) =>
      attempt(async () => {
        for (const key of [request.earlier, request.later])
          if (key?.includes('/')) throw new Refusal('invalid_argument', 'Choose a room name or ID from list_rooms, not a path.', 'request')
        const { jpeg, pairs, unchanged, notCompared, picture: _, ...answer } = await renderChanges(request, { most: mostPairBytes, short: true })
        const data = {
          ...answer,
          unchanged: { things: unchanged.things.length, walls: unchanged.walls, wallsNotSeenAgain: unchanged.wallsNotSeenAgain },
          ...(notCompared ? { notCompared } : {}),
          pairsFile: pairs ? await keepPicture('changes', answer.recordingId, Buffer.from(pairs, 'base64')) : null,
        }
        const shown = await show('changes', 'drawn', jpeg, data)
        if (pairs) shown.content.push({ type: 'image', mimeType: Buffer.from(pairs, 'base64')[0] === 0x89 ? 'image/png' : 'image/jpeg', data: pairs })
        return shown
      }),
  )
  server.registerTool(
    'find_angles',
    {
      description:
        'Find other camera views of a detail. Give an upright original photo pixel. Search this recording or set inRoom to a different recording with overlap. Compare the marked photos. Use lookCloser with look_closer to inspect a crop. Use buildDetail with build_detail only after checking the subject. Matches and alternate depths are search suggestions only. A missing view does not mean a missing object.',
      annotations,
      inputSchema: z.strictObject({
        room,
        pixel: z.strictObject({ frame: z.int(), x: z.int(), y: z.int() }),
        inRoom: room.optional(),
      }),
    },
    ({ room, pixel, inRoom }) =>
      attempt(async () => {
        const { jpeg, result } = await renderAngles(
          await scanOf(room),
          pixel,
          inRoom === undefined ? undefined : await scanOf(inRoom),
        )
        return show('angles', 'drawn', jpeg, result)
      }),
  )
  server.registerTool(
    'build_detail',
    {
      description:
        'Build a textured 3D model from a pixel in an upright photo. For a close-up, holdOut builds from other nearby views and checks the exact depth sample and surrounding patch against the selected frame. Compare anchor.depthId and anchor.patch with check_home_model. The default detail scope covers 1.5 m around the point (up to 3 m). Room scope covers 3 m around the camera (up to 4.5 m), including the point. In room scope, set withRoom to add a second overlapping recording after local depth checks. Coordinates stay in room. Use photo.recordingId and frame together for each source. Rooms can cross a tracking break after independent checks. Read context.correction for the inferred placement. Use tracking recorded to stop at breaks. Room previews may hide surfaces seen from farther away. Use surfaces all to see the full model. Gaps do not prove clearance. Returns a preview and a private GLB in recording metres. Set page to include the original photos in an offline viewer. Set eye and target together for another angle. Reuse context.focus to face the selection. Probe [x,y] on the 1120 by 840 preview to get a reconstructed location, depth support and a source photo pixel. Use the recording for measurements. A visible cable may have no separate depth.',
      annotations: writes,
      inputSchema: z.strictObject({
        room,
        pixel: z.strictObject({ frame: z.int(), x: z.int(), y: z.int() }),
        scope: z.enum(detailScopes).optional(),
        holdOut: z.boolean().optional(),
        withRoom: room.optional(),
        tracking: z.enum(trackingModes).optional(),
        surfaces: z.enum(detailSurfaces).optional(),
        radiusMetres: z.number().min(0.2).max(roomRadius.maximum).optional(),
        page: z.boolean().optional(),
        eye: spot.optional(),
        target: spot.optional(),
        fov: z.number().optional(),
        probes: z
          .array(z.tuple([z.int(), z.int()]))
          .max(100)
          .optional(),
      }),
    },
    ({ room, pixel, scope, withRoom, tracking, holdOut, surfaces, radiusMetres, page, eye, target, fov, probes }) =>
      attempt(async () => {
        const { result, image } = await renderDetail(
          await scanOf(room),
          detailRequest(pixel, scope, radiusMetres, tracking, holdOut),
          {
            withRoom: withRoom === undefined ? undefined : await scanOf(withRoom),
            surfaces,
            eye: eye as XYZ,
            target: target as XYZ,
            fov,
            probes,
            model: true,
            page: page || undefined,
            inline: true,
          },
        )
        return show('detail', 'rendered', image && Buffer.from(image).toString('base64'), result)
      }),
  )
  server.registerTool(
    'view_room',
    {
      description:
        'Render the room in 3D from any place. The picture is made from the scan and is not a photograph. Use preset overview, top or inside, or give eye and target with fov in degrees, in the coordinates of draw_plan. inside stands where the phone stood, which may not be a doorway. look colour draws the depth points, surface draws the labelled mesh. Grey hatching means no scanned surface is there in this look, so never call it empty space. Pale blue with dots means a scanned surface was left out because it faces away or is above the cut. Pass points to learn where known places land and whether something drawn is in front. Read notes. cut hides everything above that many metres from the floor, null keeps the ceiling. Pass reference from an earlier view to draw it again, alone or with another look or points.',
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
        const path = await scanOf(room)
        const shared = { look, points: points as XYZ[] | undefined }
        const { image, result } = await renderView(
          path,
          reference
            ? { ...shared, saved: reference }
            : { ...shared, ...camera, eye: camera.eye as XYZ, target: camera.target as XYZ },
          mostImageBytes,
        )
        const { camera: _, kind, surfaces, clipping, bytes, ...summary } = result
        return show('view', kind, image.toString('base64'), summary)
      }),
  )
  proposalTools(server)
  overlayTool(server)
  fitTools(server)
  walkTool(server)
  thingTools(server)
  return server
}

export function serve() {
  keepScans()
  serveStdio(createServer)
}
