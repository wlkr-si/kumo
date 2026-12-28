import { constants, copyFileSync } from 'node:fs'
import { type FileHandle, lstat, mkdir, open, stat, writeFile } from 'node:fs/promises'
import { join, resolve, extname } from 'node:path'
import { parseArgs } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import { classes, metadata, observations, photo, requireValue, type Source } from '../core/capture.ts'
import {
  annexBFrames,
  companionAt,
  companionPayload,
  type CompanionStreamId,
  companionStreams,
  continuousOperations,
  continuousSamples,
  continuousUnavailable,
  describeContinuous,
  type Directory,
  imageAt,
  imageMovieTime,
  type OpenedContinuous,
  plainName,
  selectSensorTime,
} from '../core/continuous.ts'
import { cloud, dimensions, glb, grouped, obj, ply, surface, type Box } from '../core/index.ts'
import { lengthReport, pickPoint } from '../core/measure.ts'
import {
  describeRecording,
  openRecording,
  operationAvailability,
  RecordingError,
  Refusal,
  type Opened,
  type OpenedVideo,
  unavailableFor,
} from '../core/recording.ts'
import { heldFactor, requestTime, selectTime } from '../core/select.ts'
import { quality } from '../core/quality.ts'
import { decodeFrame, decodeImage } from './decode.ts'
import { exists, fileRefusal, fileSource, requireInput, requireOutputFolder, save } from './files.ts'
import { open as openRoom } from './open.ts'
import { overlap } from './overlap.ts'
import { revisit } from './revisit.ts'
import { overlay } from './overlay.ts'
import { picture } from './picture.ts'
import { align } from './align.ts'
import { changes, readings } from './changes.ts'
import { home } from './home.ts'
import { inspectModel, model } from './model.ts'
import { modelCheck } from './modelcheck.ts'
import { walk } from './walk.ts'
import { network } from './network.ts'
import { plan } from './plan.ts'
import { places } from './places.ts'
import { proposal } from './proposal.ts'
import { inventory } from './inventory.ts'
import { object } from './object.ts'
import { resolveInput, resolveScan, rooms } from './rooms.ts'
import { route } from './route.ts'
import { fit } from './fit.ts'
import { sheet } from './sheet.ts'
import { size } from './size.ts'
import { withTemporaryDirectory } from './temporary.ts'
import { detail } from './detail.ts'
import { angles } from './angles.ts'
import { view } from './view.ts'

const usage = [
  'kumo 0.1  /  metric Y-up geometry, JSON output',
  '  ./kumo rooms                             Scans in the watched folders as rooms, newest first',
  '  ./kumo rooms rename ROOM NEW_NAME        ROOM is a name, part of a name or an ID',
  '  ./kumo rooms folder add|remove PATH      Watched folders, ~/Downloads to start. See docs/rooms.md.',
  '  ./kumo rooms folder add PATH --videos    Also offer the ordinary videos in that folder',
  '          Wherever a command reads a scan, give its path or its room name or ID.',
  '  ./kumo places [create NAME | show PLACE [RECORDING] | link|unlink PLACE RECORDING',
  '          | map-clock|map-space PLACE RECORDING | history PLACE | combine PLACE A B]',
  '          Recordings of one place, with versioned time and space mappings. map-space takes',
  '          --pivot X,Y,Z and combine takes --point X,Y,Z for a bound at that point. See docs/places.md.',
  '  ./kumo places align PLACE RECORDING --to RECORDING [--save [--dry-run] [--mapping ID]]',
  '          Fit overlapping rooms, long walks or a room pass within a walk. Check walk.pass for matching',
  '          details on separate views. Writes nothing without --save. See docs/align.md for refusals (exit 1).',
  '  ./kumo describe FILE [--frame N | --time S]  Streams, issues and available operations',
  '  ./kumo frame FILE NEW_IMAGE --time S  Save the image shown at S seconds (.jpg for KUMO, .png for video)',
  '  ./kumo companion RECORDING STREAM NEW_FILE --time S  Save the pose, calibration, tracking, depth or',
  '          confidence sample in effect at S seconds: depth Float32LE metres, confidence UInt8 levels,',
  '          the others the original JSON message. The JSON result gives the sample ID, capture time,',
  '          offset from the image and whether it shares the image capture timestamp.',
  '  ./kumo inspect SCAN [filters]',
  '  ./kumo quality SCAN [--stride 4] [--confidence 1] [--near 0.12] [--far 5]',
  '  ./kumo points SCAN OUT.ply [filters]',
  '  ./kumo mesh SCAN OUT.glb|OUT.obj [--class wall] [--crop BOX]',
  '  ./kumo extract SCAN NEW_DIRECTORY [--frame N]',
  '  ./kumo picture SCAN NEW.png [--frame N | --time S] [--a frame,x,y --b frame,x,y]',
  '          [--box x0,y0,x1,y1] [--zoom x0,y0,x1,y1] [--grid]',
  '  ./kumo picture SCAN NEW.png --ref JSON_OR_FILE',
  '          Box and zoom corners are inclusive pixels from the top left of the upright image.',
  '          Points use the measure depth grid. Without a frame or time, the points select the frame.',
  '  ./kumo plan ROOM [NEW.svg|NEW.png] [--json]  Measured plan from above, drawn to scale. See docs/plan.md.',
  '          --ref JSON_OR_FILE draws a saved plan again from its reference.',
  '          A gap has crossedAtFrame only when the camera path went through that opening.',
  '  ./kumo revisit WALK [NEW.png|NEW.svg] [--view ID] [--json]     Check return visits and sudden shifts in a walk.',
  '  ./kumo overlap FROM TO [NEW.png|NEW.svg] [--view ID] [--json]  Compare whole-walk and local alignment.',
  '          Give two long scans or their room IDs. Omit the output to list frame ranges. No mapping changes. See docs/align.md.',
  '  ./kumo model PLACE|ROOM... NEW.glb [--page NEW.html [--previews]] [--picture NEW.png] [--json]',
  '          See refinement.surface for small camera corrections checked on separate views of joined walks.',
  '          Extra photos can fill missing colour. See surface.recoveredTriangles and texture.supplemental.',
  '          See surface.foregroundTriangles for added depth patches and foreground on a hit for its origin.',
  '          Repeated builds verify existing exports. The JSON reports model.reused and page.reused.',
  '  ./kumo model-view MODEL.glb [NEW.png] [--page NEW.html] [--json]',
  '          Both accept --floor N|all or --at RECORDING_ID,FRAME, --height cut|full, --probe X,Y,',
  '          --look colour|shape|support, --eye X,Y,Z --target X,Y,Z and --fov DEG. On model, repeat',
  '          --stop RECORDING_ID,FRAME,LABEL to name views and favour those photos for colour.',
  '          See viewpoints[].photoTriangles. Revisit with --at LABEL. To mark a hit offline, append',
  '          view.probes[].fragment to the matching page URL. Gaps are unknown. See docs/model.md.',
  '  ./kumo model-check MODEL.glb [ROOM...] [--at LABEL|RECORDING_ID,FRAME | --all] [--pixel X,Y] [--close-up] [--picture NEW.png|NEW.svg] [--json]',
  '          Compare the saved surface against reserved camera views. Omit rooms to use the original IDs.',
  '          Use --pixel for a location in the upright reserved photo after choosing a viewpoint with --at.',
  '          --close-up compares the marked point and its neighbours in the home, a local model and the reserved view.',
  '          Read byConfidence for high and medium sensor readings. closeUp.otherViews traces nearby observations.',
  '          closeUp.crossCheck compares all three depths with additional reserved cameras. Follow samples[].lookCloser to a photo.',
  '          Inspect shown.sample.neighbours and possibleOutline for a jump in the model or recorded depth.',
  '          Append shown.sample.fragment to the matching page URL to open a checked surface in 3D.',
  '          reuse reports the number of cached recording hashes and whether saved camera corrections were used.',
  '          A label looks nearby. An exact frame must be reserved. Default sampling takes up to 12 per recording.',
  '  ./kumo home PLACE|ROOM... [NEW.svg|NEW.png] [--from SPOT --to SPOT] [--page NEW.html [--previews] [--refine]] [--json]',
  '          Join recordings on a plan. SPOT is a room, a thing ID or X,Z. The optional offline 3D page',
  '          shows measured samples, storeys, sources and checked local fits. It never changes the plan.',
  '          Use --refine to compare camera corrections across automatically joined walks on the page.',
  '          Add --previews to include private camera views for the points, even outside the cutaway.',
  '          Swap --from and --to to follow the same path back with the same distance and range.',
  '          For a walked opening, crossings lists a room ID and frame per recording. Use them with picture.',
  '          An inferredFrame lists photos and any confirmed crossings. sameCrossing groups overlapping readings.',
  '          An opening may include approach.lookCloser for an earlier photo looking through it.',
  '          Check approach.reverse for a verified view in the other direction.',
  '          alongHallMetres gives a frame offset. sampleTopMetres marks a lower depth check in a photo.',
  '          A small room can include walkedEntrance with entry, exit and a lookCloser photo inside.',
  '          A route can cite the same recording in through[].recordedPassage. Check the clear width on site.',
  '          On no_route, passageViews[].lookCloser can point to photos at a blocked turn.',
  '          For a route or distance, relativeJoins lists the fits used in the estimate at each change of recording.',
  '          JSON cost reports plans built, plans reused, pairs compared and homeReused for follow-ups.',
  '          Exit 1 no_route or rooms_not_joined.',
  '          See docs/home.md.',
  '  ./kumo network PLACE|ROOM... --file NETWORK.json [NEW.svg|NEW.png] [--proposal NAME] [--json]  Compare layouts of',
  '          routers by estimated coverage and cable. For uncertain joins see placementChecks for the wall, path and',
  '          source frames. targetSamples counts the floor points that move with each recording. See docs/network.md.',
  '  ./kumo walk PLACE|ROOM... [--from SPOT --to SPOT | --through SPOT...] [--proposed [ROOM/]PROPOSAL/LAYOUT[@N]]...',
  '          [--cameras JSON_OR_FILE] [--pictures NEW_FOLDER [--station N]] [--page NEW.html] [--open]  Walk through a',
  '          home as it is and as proposed, drawn from the scan and simplified, from the same cameras.',
  '          --ref JSON_OR_FILE finds the original recordings, including other floors that place the walk. See docs/walk.md.',
  '  ./kumo mcp  Serve room tools to an AI app over stdio. See docs/connect.md.',
  '  ./kumo sheet SCAN NEW.png [--from S] [--to S] [--count 40] [--page N]',
  '          Use --page 1 through pages to cover all stored pictures in consecutive groups.',
  '          One contact sheet of upright thumbnails evenly spread in time. First and last frames',
  '          in an unpaged span are included. The maximum count is 60. See docs/ask.md.',
  '  ./kumo measure SCAN --a frame,x,y --b frame,x,y [--known metres]',
  '  ./kumo size SCAN --a frame,x,y --b frame,x,y [--a ... --b ...]  Length with a likely range',
  '          [--along line|up|level] [--fit METRES] [--picture NEW.png]',
  '          x,y are upright full-resolution picture pixels, unlike measure. Repeat --a and --b to add',
  '          picks and views; each end may use its own frame. --fit answers yes, no or too_close.',
  '          Pick at the edge but on the object. A pick over both surfaces (behindMetres) widens the range to',
  '          cover both surfaces, and range.plusMinus is left out because the range is lopsided.',
  '  ./kumo size SCAN --ref JSON_OR_FILE [--picture NEW.png]  Measure a saved answer again from its reference',
  '  ./kumo blend SCAN NEW_DIRECTORY [--class floor] [--crop BOX]',
  '  ./kumo open ROOM [--answer JSON_OR_FILE]... [--page NEW.html]  See the room in 3D in the browser',
  '          Each answer is a reference or a whole size result, drawn where it was measured. The offline page',
  '          is kept in ~/Library/Caches/Kumo and replaced each time. --page writes it and opens nothing.',
  '  ./kumo detail ROOM [NEW.glb] --pixel FRAME,X,Y [--hold-out] [--scope detail|room] [--surfaces nearby|all] [--radius METRES]',
  '          [--tracking checked|recorded] [--with OTHER] [--picture NEW.png] [--page NEW.html]',
  '          [--eye X,Y,Z --target X,Y,Z] [--fov DEG] [--probe X,Y]... [--json]  Reconstruct a textured area.',
  '          Detail covers 1.5 m around the point (up to 3 m). Room covers 3 m around the camera (up to 4.5 m).',
  '          --hold-out builds a close-up from other views. Compare anchor.check and anchor.patch with model-check.',
  '          Room previews can hide surrounding surfaces. Use --surfaces all to see the full model.',
  '          For a room, --with OTHER checks a second recording locally. Coordinates stay in ROOM.',
  '          Rooms can cross a tracking break after independent checks. See context.correction for the fit.',
  '          Use --tracking recorded to stop at every break. Omit tracking for a close-up.',
  '          Pick in an upright photo. Probe the rendered picture. The private page includes original photos.',
  '  ./kumo angles ROOM [NEW.png|NEW.svg] --pixel FRAME,X,Y [--in ROOM] [--json]  Find other camera angles.',
  '          Choose an upright photo pixel. Search this recording or another overlapping one. Check the crops.',
  '  ./kumo view ROOM NEW.png [--preset overview|top|inside | --eye x,y,z --target x,y,z]  Draw the room',
  '          [--fov DEGREES] [--look colour|surface] [--cut METRES|none] [--size 960x720] [--point x,y,z]...',
  '  ./kumo view ROOM NEW.png --ref JSON_OR_FILE  Draw the same view again. No window opens. See docs/view.md.',
  '          Places are metres in the scan, Y up. The cut is metres above the floor. Each --point reports',
  '          where that place lands and whether something is in front of it. Grey hatching means no scanned surface.',
  '  ./kumo viewer',
  '  ./kumo sample NEW_FILE.kumo',
  '  ./kumo proposal list|create|show|revise|move|compare|hide|unhide|delete|restore SCAN PROPOSAL',
  '          Proposed equipment and paths in metres, Y up, kept beside the settings. The scan is never',
  '          changed. Changes take --dry-run, revise and move take --revision N. See docs/proposals.md.',
  '  ./kumo route ROOM PROPOSAL ALT[@REVISION] PATH [--compare ALT[@REVISION][/PATH]]  Length, what to buy',
  '          and what is in the way  [--slack METRES|PERCENT%] [--sold 1,2,3,5] [--radius METRES] [--clearance METRES]',
  '          Stretches are clear, touching, blocked or unknown. See docs/routes.md.',
  '  ./kumo fit place ROOM PROPOSAL --file LAYOUTS.json  Put products in the room and say whether they fit.',
  '  ./kumo fit check ROOM PROPOSAL LAYOUT[@REVISION] [OTHER] [--pictures NEW_FOLDER]  Compare one or two layouts',
  '          before and after, on the plan and on a photograph. fit rules lists the assumptions. See docs/fit.md.',
  '  ./kumo object list|show|export|layout ROOM  Pick one object, export it and read back where it was moved.',
  '          Pick by ID, --box, --pixel or --ref. export takes --at room|base, --close and --whole-room.',
  '          layout ROOM ID MOVED.glb PROPOSAL ALTERNATIVE saves the move as a proposal. See docs/objects.md.',
  '  ./kumo overlay SCAN PROPOSAL ALTERNATIVE NEW_FOLDER [--revision N] [--only plan|view|photograph]...',
  '          Mark one revision on the plan, a 3D view and an original photograph. --frame N picks the',
  '          photograph and --view JSON_OR_FILE the 3D view. See docs/overlays.md.',
  '  ./kumo inventory list|show|which|trace|match ROOM  Every separate thing with its size, place and photographs,',
  '          what it stands on, the distance between two, and where a cable goes with trace --pixel or --thing.',
  '          name, merge, split, reject, undo and edit correct it with --by person|agent. The scan and its',
  '          measurements never change. history lists the corrections. See docs/inventory.md.',
  '  ./kumo changes PLACE [EARLIER LATER] | EARLIER LATER  What moved, went, came or was not looked at, and which',
  '          saved plans still hold  [--plan NEW.png] [--photographs NEW.png] [--size JSON_OR_FILE]... [--json]',
  '          --landmark FRAME,X,Y/FRAME,X,Y three times or more marks fixed places both show, when Kumo cannot fit',
  '          the two by itself. --save [--dry-run] keeps that fit in the place.',
  '  ./kumo readings list|add|show|clock|remove|restore  Sensor readings from a CSV or JSON file, with their',
  '          place and clock. readings add PLACE FILE --source NAME. See docs/changes.md.',
  '  Filters   --confidence 0|1|2  --near 0.12  --far 5  --voxel 0.02  --stride 1  --frame N',
  '            --crop xmin,ymin,zmin,xmax,ymax,zmax  (metres)  --limit 2500000',
  `  Classes   ${classes.join(' ')}`,
  '  Pixel coordinates are zero-based in the native depth grid. Output paths must be new.',
  '  FILE is a KUMO/1 scan or an H.264 MP4/MOV clip, detected from its content. SCAN commands need depth.',
  '  RECORDING is a continuous NAME.kumoc package folder or NAME.mcap file. describe, frame and companion',
  '          also accept it as FILE. Its times count from the first video sample in nanosecond ticks.',
  '          describe --time reports every companion stream in effect at that time with its own sample',
  '          ID and whether it shares the image capture timestamp. frame reads H.264 from either layout.',
  '  Frames  --frame N is zero-based in presentation order. --time S is seconds from the start of the',
  '          recording, read as an exact decimal. Video times round to the nearest tick of the track',
  '          time base, halves rounding up, and the rounded time is checked against the span and',
  '          boundaries. A sample is shown from its time until the next sample starts, so a time',
  '          exactly on a boundary selects the later sample, and of samples sharing a timestamp the',
  '          last one wins. The last sample ends after its duration (video) or 1/hz (KUMO). If a',
  `          sample is held longer than ${heldFactor} × the typical step (KUMO 1/hz, video median`,
  '          duration) or a hole follows it, a time inside the gap selects the preceding sample and',
  '          reports gap start, end and distance (requested minus actual seconds, to the nanosecond).',
  '          Times before the first sample or at or after the end are out_of_range.',
  '  Errors  Structured reasons print {"error":{"kind","code","message"}} on stdout. Exit 1 operation',
  '          unavailable (missing_metric_reference), 2 invalid_argument or output_exists, 3 out_of_range,',
  '          4 unsupported_codec or other unsupported input, 5 missing_decoder, 6 invalid or truncated',
  '          recording, 7 decode_failed, missing_reference or exact_frame_unavailable, 8 input_not_found, input_unreadable',
  '          or output_unwritable. File errors never repeat the path. Continuous recordings add exit 1',
  '          missing_STREAM, missing_image and missing_video, 4 unsupported_format, mcap_image_unsupported,',
  '          unsupported_recording, 6 missing_manifest, invalid_manifest, missing_package_file.',
  '          Rooms add exit 8 room_not_found and room_file_missing, and exit 2 ambiguous_room,',
  '          name_taken and invalid_name.',
  '          Places add exit 8 place_not_found, recording_not_linked, mapping_not_found and version_not_found,',
  '          exit 1 no_recording_frame and unknown_alignment, exit 2 recording_conflict and exit 4 places_newer.',
].join('\n')

const flags = [
  'confidence',
  'near',
  'far',
  'voxel',
  'frame',
  'stride',
  'class',
  'crop',
  'limit',
  'a',
  'b',
  'known',
  'time',
]
const options = Object.fromEntries(flags.map((k) => [k, { type: 'string' as const }]))
const print = (data: unknown) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
const exitCodes: Record<string, number> = {
  invalid_argument: 2,
  output_exists: 2,
  out_of_range: 3,
  frame_out_of_range: 3,
  sample_out_of_range: 3,
  missing_decoder: 5,
  input_not_found: 8,
  input_unreadable: 8,
  output_unwritable: 8,
  room_not_found: 8,
  room_file_missing: 8,
  folder_not_found: 8,
  place_not_found: 8,
  recording_not_linked: 8,
  mapping_not_found: 8,
  version_not_found: 8,
  places_unreadable: 8,
  places_unwritable: 8,
  settings_unreadable: 8,
  settings_unwritable: 8,
  settings_busy: 8,
  file_error: 8,
  proposal_not_found: 8,
  alternative_not_found: 8,
  revision_not_found: 8,
  proposals_unreadable: 8,
  proposals_unwritable: 8,
  proposals_busy: 8,
  corrections_unreadable: 8,
  corrections_unwritable: 8,
  corrections_busy: 8,
  readings_not_found: 8,
  readings_unreadable: 8,
  readings_unwritable: 8,
  decode_failed: 7,
  missing_reference: 7,
  exact_frame_unavailable: 7,
}
const kindExits: Record<string, number> = { unavailable: 1, request: 2, unsupported: 4 }
function refuse(issue: RecordingError['issue'], extra: Record<string, unknown> = {}) {
  print({ error: issue, ...extra })
  process.exitCode = exitCodes[issue.code] ?? kindExits[issue.kind] ?? 6
}
function argument(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Refusal('invalid_argument', message, 'request')
}
const structuredActions = ['describe', 'frame', 'companion']
const valueOptions = ['--time', '--frame']
function normalise(argv: string[]) {
  if (!structuredActions.includes(argv[0])) return argv
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (valueOptions.includes(argv[i]) && next !== undefined && /^-(\d|\.\d)/.test(next)) {
      out.push(`${argv[i]}=${next}`)
      i++
    } else out.push(argv[i])
  }
  return out
}
async function isFolder(path: string) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}
function folderInput(path: string, handles: FileHandle[]): Directory {
  return {
    kind: 'directory',
    entry: async (name) => {
      if (!plainName(name))
        throw new Refusal(
          'invalid_manifest',
          'A package member must be a plain file name inside the package.',
          'invalid',
          { file: 'manifest.json' },
        )
      const target = join(path, name)
      let info: Awaited<ReturnType<typeof lstat>>
      try {
        info = await lstat(target)
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        throw fileRefusal(e, 'input')
      }
      if (info.isSymbolicLink())
        throw new Refusal(
          'invalid_manifest',
          `The package member ${name} is a symbolic link. Kumo reads only files stored inside the package.`,
          'invalid',
          { file: name },
        )
      if (!info.isFile()) return null
      let file: FileHandle
      try {
        file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
      } catch (e) {
        throw fileRefusal(e, 'input')
      }
      handles.push(file)
      return fileSource(file, (await file.stat()).size)
    },
  }
}
async function decodeContinuous(opened: OpenedContinuous, index: number, out: string) {
  const units = await annexBFrames(opened, index)
  return withTemporaryDirectory('kumo-frame-', async (dir) => {
    const path = join(dir, 'input.h264')
    const png = join(dir, 'frame.png')
    await writeFile(path, units, { flag: 'wx', mode: 0o600 })
    const frame = units.length - 1
    const args = ['--annexb', path, '--frame', String(frame)]
    const video = opened.continuous.video
    if (video) args.push('--rotation', String(video.track.rotation ?? 0))
    const result = await decodeImage(png, { frame }, args)
    try {
      copyFileSync(png, out, constants.COPYFILE_EXCL)
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
    return result
  })
}

function scalar(input: string | undefined, def: number) {
  if (input === undefined) return def
  requireValue(input.trim() !== '' && Number.isFinite(Number(input)), 'Expected a number.')
  return Number(input)
}
function list(input: string | undefined, len: number) {
  const parts = input?.split(',')
  requireValue(parts?.length === len, `Expected ${len} comma-separated numbers.`)
  return parts.map((v) => scalar(v, 0))
}

async function run() {
  const argv = normalise(process.argv.slice(2))
  const structured = structuredActions.includes(argv[0])
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true })
  } catch (e) {
    if (!structured) throw e
    throw new Refusal(
      'invalid_argument',
      `${String((e as Error).message)
        .split('\n')[0]
        .replace(/\.?$/, '.')} Run ./kumo --help for usage.`,
      'request',
    )
  }
  const { values, positionals } = parsed
  const [action, named] = positionals
  const out = positionals[action === 'companion' ? 3 : 2]
  if (!action || action === 'help') {
    console.log(usage)
    return
  }
  const filters = ['near', 'far', 'confidence', 'voxel', 'frame', 'crop', 'stride', 'limit']
  const allowed: Record<string, string[]> = {
    describe: ['frame', 'time'],
    frame: ['time'],
    companion: ['time'],
    inspect: filters,
    quality: ['near', 'far', 'confidence', 'stride'],
    points: filters,
    mesh: ['class', 'crop'],
    extract: ['frame'],
    measure: ['a', 'b', 'known'],
  }
  const check: (ok: unknown, message: string) => asserts ok = structured ? argument : requireValue
  check(
    Object.hasOwn(allowed, action) &&
      named &&
      positionals.length ===
        (action === 'companion' ? 4 : ['points', 'mesh', 'extract', 'frame'].includes(action) ? 3 : 2),
    structured
      ? action === 'frame'
        ? 'Use ./kumo frame FILE NEW_IMAGE --time S.'
        : action === 'companion'
          ? 'Use ./kumo companion RECORDING STREAM NEW_FILE --time S.'
          : 'Use ./kumo describe FILE [--frame N | --time S].'
      : usage,
  )
  for (const key of Object.keys(values))
    check(allowed[action].includes(key), `Unsupported option for ${action} --${key}`)
  if (structured && values.frame !== undefined)
    argument(
      values.frame.trim() !== '' && Number.isInteger(Number(values.frame)),
      'Give --frame as a zero-based whole number.',
    )
  const frame = values.frame !== undefined ? scalar(values.frame, 0) : undefined
  const time = values.time
  if (time !== undefined) requestTime(time, null)
  if (action === 'companion') {
    argument(
      (companionStreams as readonly string[]).includes(positionals[2]),
      `Choose a stream: ${companionStreams.join(', ')}.`,
    )
    argument(time !== undefined, 'Give --time S in seconds.')
  }
  const crop = values.crop !== undefined ? (list(values.crop, 6) as Box) : undefined
  if (crop)
    requireValue(
      crop.slice(0, 3).every((v, i) => v < crop[i + 3]),
      'Crop minima must be less than maxima.',
    )
  const input = await (structured ? resolveInput : resolveScan)(named)
  const folder = structured ? await requireInput(input) : await isFolder(input)
  const handles: FileHandle[] = []
  let file: FileHandle | null = null
  if (!folder) {
    try {
      file = await open(input, 'r')
    } catch (e) {
      if (structured) throw fileRefusal(e, 'input')
      throw e
    }
    handles.push(file)
  }
  try {
    const source = file ? fileSource(file, (await file.stat()).size) : null
    const opened = await openRecording(source ?? folderInput(input, handles), {
      video: true,
      continuous: true,
    })
    if ('continuous' in opened) {
      await runContinuous(opened, action, out, positionals[2], frame, time)
      return
    }
    if (!source)
      throw new Refusal('invalid_magic', 'Choose a KUMO/1 recording or an MP4 or MOV video.', 'invalid')
    if (action === 'companion') {
      throw opened.format === 'KUMO'
        ? new Refusal(
            'unsupported_format',
            'companion reads continuous recordings. Use ./kumo extract SCAN NEW_DIRECTORY --frame N for a KUMO/1 scan.',
            'unsupported',
          )
        : new Refusal(
            `missing_${positionals[2]}`,
            `This clip has no ${positionals[2]} samples. A clip carries images only.`,
            'unavailable',
          )
    }
    if (action === 'describe') {
      argument(frame === undefined || time === undefined, 'Choose --frame or --time, not both.')
      const selection = time === undefined ? null : selectTime(opened.timeline, time)
      const description = describeRecording(opened, selection ? selection.sample.index : frame)
      print(selection ? { ...description, selection } : description)
      return
    }
    if (action === 'frame') {
      await saveFrame(opened, source, input, out, time)
      return
    }
    if (opened.format !== 'KUMO') {
      refuseVideo(opened, action)
      return
    }
    const { index, ...recording } = opened
    const scan = { ...index, source }
    const operations = operationAvailability(recording, frame)
    const meta = metadata(scan)
    if (action === 'quality') {
      print({
        ...meta,
        agreement: await quality(scan, {
          near: scalar(values.near, 0.12),
          far: scalar(values.far, 5),
          confidence: scalar(values.confidence, 1),
          pixelStep: scalar(values.stride, 4),
        }),
      })
      return
    }
    if (action === 'measure') {
      const a = await pickPoint(scan, list(values.a, 3)),
        b = await pickPoint(scan, list(values.b, 3))
      const known = scalar(values.known, 0)
      if (values.known !== undefined) requireValue(known > 0, 'Known length must be positive.')
      print(lengthReport(meta.source, a, b, known))
      return
    }
    if (action === 'extract') {
      await mkdir(out, { mode: 0o700 })
      const sequence = frame === undefined ? scan.frames.map((_, i) => i) : [frame]
      for (const i of sequence) {
        const f = scan.frames[i],
          { depth, confidence, rgba } = await observations(scan, f)
        const base = join(out, String(i).padStart(6, '0'))
        await save(`${base}.depth.f32`, new Uint8Array(depth.buffer, depth.byteOffset, depth.byteLength))
        await save(`${base}.confidence.u8`, confidence)
        await save(`${base}.rgba`, rgba)
        await save(`${base}.jpg`, await photo(scan, f))
      }
      if (frame === undefined && scan.meshes.length) {
        const model = await surface(scan)
        if (model.indices.length) await save(join(out, 'scene.glb'), glb(model))
      }
      await save(
        join(out, 'manifest.json'),
        JSON.stringify(
          {
            info: scan.info,
            capture: meta,
            frames: sequence.map((i) => ({ index: i, ...scan.frames[i] })),
            end: scan.end,
          },
          null,
          2,
        ),
      )
      print({ directory: resolve(out), frames: sequence.length, source: meta.source })
      return
    }
    if (action === 'mesh') {
      const ext = extname(out).toLowerCase()
      requireValue(['.obj', '.glb'].includes(ext), 'Choose .glb or .obj.')
      const model = await surface(scan, values.class, crop)
      requireValue(
        model.indices.length,
        'No mesh triangles for this selection. Try points for incomplete scans.',
      )
      await save(out, ext === '.obj' ? obj(model) : glb(model))
      print({
        path: resolve(out),
        source: meta.source,
        triangles: model.indices.length / 3,
        vertices: model.positions.length / 3,
        bounds: model.bounds,
        spanMetres: dimensions(model.bounds),
        groups: [...grouped(model).keys()],
      })
      return
    }
    const opts = {
      frame,
      crop,
      confidence: scalar(values.confidence, 1),
      near: scalar(values.near, 0.12),
      far: scalar(values.far, 5),
      voxel: scalar(values.voxel, 0.02),
      pixelStep: scalar(values.stride, 1),
      limit: scalar(values.limit, 2500000),
    }
    requireValue(
      Number.isInteger(opts.limit) && opts.limit > 0 && opts.limit <= 10000000,
      'Use a limit between 1 and 10000000.',
    )
    const points = operations.pointCloud.available ? await cloud(scan, opts) : null
    if (action === 'points') {
      requireValue(extname(out).toLowerCase() === '.ply', 'Choose a .ply file.')
      requireValue(points && points.hits.length > 0, 'No visible points.')
      requireValue(
        !points.stats.limited,
        'Point limit reached. Increase voxel size or --limit, crop the selection, or use --stride.',
      )
      await save(out, ply(points))
    }
    const report = {
      ...meta,
      filters: opts,
      points: points?.hits.length ?? 0,
      observations: points?.stats,
      bounds: points?.bounds,
      spanMetres: points?.hits.length ? dimensions(points.bounds) : null,
      quality: points
        ? {
            highFraction: points.stats.high / Math.max(1, points.stats.valid),
            repeatedVoxels: points.hits.reduce((n, v) => n + Number(v > 1), 0),
          }
        : null,
    }
    if (action === 'inspect' && operations.meshExport.available) {
      const { categories } = await surface(scan, undefined, crop)
      const labels: Record<string, number> = {}
      for (const c of categories) {
        const name = classes[c] ?? 'unknown'
        labels[name] = (labels[name] ?? 0) + 1
      }
      print({ ...report, trianglesByClass: labels })
    } else print({ ...report, ...(out ? { path: resolve(out) } : {}) })
  } catch (e) {
    if (e instanceof Refusal) refuse(e.issue, e.details)
    else if (e instanceof RecordingError && structured) refuse(e.issue)
    else if (structured && /^E[A-Z]+$/.test(String((e as NodeJS.ErrnoException)?.code)))
      refuse({
        kind: 'request',
        code: 'file_error',
        message: `A file operation failed (${(e as NodeJS.ErrnoException).code}).`,
      })
    else throw e
  } finally {
    for (const handle of handles) await handle.close()
  }
}

async function runContinuous(
  opened: OpenedContinuous,
  action: string,
  out: string,
  stream: string,
  frame: number | undefined,
  time: string | undefined,
) {
  if (action === 'describe') {
    argument(frame === undefined || time === undefined, 'Choose --frame or --time, not both.')
    const chosen = time === undefined ? null : continuousSelection(opened, time)
    const at = chosen
      ? { index: chosen.index, timeNs: chosen.timeNs }
      : frame === undefined
        ? undefined
        : { index: frame, timeNs: opened.timeline.starts[frame] ?? 0 }
    const description = await describeContinuous(opened, at)
    print(chosen ? { ...description, selection: chosen.selection } : description)
    return
  }
  if (action === 'frame') {
    await saveContinuousFrame(opened, out, time)
    return
  }
  if (action === 'companion') {
    await saveCompanion(opened, stream, out, time)
    return
  }
  const refusal = continuousUnavailable(opened, action)
  refuse(refusal.issue, refusal.details)
}

function continuousSelection(opened: OpenedContinuous, time: string) {
  if (opened.frameTimes.length) {
    const selection = selectTime(opened.timeline, time)
    return {
      selection,
      index: selection.sample.index as number | null,
      timeNs: selection.ticks ? selection.ticks.requested : 0,
    }
  }
  const selection = selectSensorTime(opened, time)
  return { selection, index: null, timeNs: selection.ticks.requested }
}

async function saveContinuousFrame(opened: OpenedContinuous, out: string, time: string | undefined) {
  argument(time !== undefined, 'Give --time S in seconds. Use describe --frame N to inspect by index.')
  argument(extname(out).toLowerCase() === '.png', 'Choose a new .png path for a video frame.')
  const image = opened.streams.find((s) => s.streamId === 'image')
  if (image?.unavailable === 'missing_image')
    throw new Refusal(
      'missing_image',
      'This recording has no video images. Read its sensor samples with describe --time and companion.',
      'unavailable',
    )
  if (image?.unavailable === 'missing_video')
    throw new Refusal(
      'missing_video',
      'This is the sensor log of a .kumoc package. Its image channel indexes video.mp4, which is not in this file. Open the whole NAME.kumoc folder.',
      'unavailable',
    )
  if (image?.unavailable === 'mcap_image_unsupported')
    throw new Refusal(
      'mcap_image_unsupported',
      'Use a Kumo MCAP with H.264 images encoded as foxglove.CompressedVideo.',
      'unsupported',
      { encoding: image.encoding },
    )
  if (image?.unavailable)
    throw new Refusal(
      image.unavailable,
      `Images in this recording cannot be decoded (${image.unavailable}).`,
      'unsupported',
      { encoding: image.encoding },
    )
  const selection = selectTime(opened.timeline, time)
  if (await exists(out))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  const movie = imageMovieTime(opened, selection.sample.index)
  const movieTime = movie && { value: movie.value, scale: movie.scale }
  const saved = await decodeContinuous(opened, selection.sample.index, out)
  const t = selection.ticks ? selection.ticks.requested : 0
  const selected = imageAt(opened, selection.sample.index, t)
  const samples = await continuousSamples(opened, selection.sample.index, t)
  print({
    path: resolve(out),
    recordingId: opened.recordingId,
    format: opened.format,
    ...selection,
    captureNs: String(selected.captureNs),
    movieTime,
    captureExact: selected.exact,
    captureBoundNs: selected.boundNs,
    image: movieTime ? { ...saved, decoderTime: movieTime } : saved,
    operations: continuousOperations(opened, samples),
  })
}

async function saveCompanion(
  opened: OpenedContinuous,
  stream: string,
  out: string,
  time: string | undefined,
) {
  argument(time !== undefined, 'Give --time S in seconds.')
  const streamId = stream as CompanionStreamId
  const { selection, index, timeNs } = continuousSelection(opened, time)
  const image = index === null ? null : imageAt(opened, index, timeNs)
  const imageNs = image?.captureNs ?? null
  const found = await companionAt(opened, streamId, timeNs, image, false)
  if (found.index === null || found.gap) {
    const detail = found.gap
      ? `The ${streamId} stream has a gap from ${found.gap.start} s to ${found.gap.end} s. The last sample before it is at ${found.time} s.`
      : found.reason === 'after_last_sample'
        ? `The ${streamId} stream ended before this time.`
        : `No ${streamId} sample is at or before this time.`
    throw new Refusal(`missing_${streamId}`, detail, 'unavailable', {
      recordingId: opened.recordingId,
      selection,
      companion: found,
    })
  }
  if (await exists(out))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  const payload = await companionPayload(opened, streamId, found.index)
  try {
    await save(out, payload.bytes)
  } catch (e) {
    throw fileRefusal(e, 'output')
  }
  print({
    path: resolve(out),
    recordingId: opened.recordingId,
    format: opened.format,
    ...found,
    file: payload.file,
    ...('value' in payload ? { value: payload.value } : {}),
    image:
      'sampleId' in selection && imageNs !== null
        ? { sampleId: selection.sampleId, time: selection.actual, captureNs: String(imageNs) }
        : null,
    selection,
  })
}

function refuseVideo(opened: OpenedVideo, action: string) {
  const refusal = unavailableFor(opened, action as Parameters<typeof unavailableFor>[1])
  refuse(refusal.issue, refusal.details)
}

async function saveFrame(
  opened: Opened,
  source: Source,
  input: string,
  out: string,
  time: string | undefined,
) {
  argument(time !== undefined, 'Give --time S in seconds. Use describe --frame N to inspect by index.')
  const video = opened.format !== 'KUMO'
  const ext = video ? '.png' : '.jpg'
  argument(
    extname(out).toLowerCase() === ext,
    video ? 'Choose a new .png path for a video frame.' : 'Choose a new .jpg path for a KUMO frame.',
  )
  const image = opened.streams.find((s) => s.streamId === 'image')
  if (image?.unavailable) {
    const issue = opened.issues.find((i) => i.code === image.unavailable)
    throw new Refusal(
      image.unavailable,
      issue?.message ?? `Images in this recording cannot be decoded (${image.unavailable}).`,
      'unsupported',
      { encoding: image.encoding },
    )
  }
  const selection = selectTime(opened.timeline, time)
  const operations = operationAvailability(opened, selection.sample.index)
  if (await exists(out))
    throw new Refusal('output_exists', 'Output already exists. Choose a new path.', 'request')
  await requireOutputFolder(out)
  let saved: Record<string, unknown>
  if (opened.format === 'KUMO') {
    if (!operations.image.available)
      throw new Refusal(operations.image.reason, 'This frame has no stored image.', 'unavailable')
    const f = opened.index.frames[selection.sample.index]
    const bytes = await photo({ ...opened.index, source }, f)
    try {
      await save(out, bytes)
    } catch (e) {
      throw fileRefusal(e, 'output')
    }
    saved = {
      format: 'jpeg',
      width: f.imageWidth,
      height: f.imageHeight,
      rotation: 0,
      transformApplied: false,
    }
  } else
    saved = await decodeFrame(
      input,
      out,
      selection.ticks && { value: selection.ticks.actual, scale: selection.ticks.scale },
      opened.format === 'MOV' ? 'mov' : 'mp4',
    )
  print({
    path: resolve(out),
    recordingId: opened.recordingId,
    format: opened.format,
    ...selection,
    image: saved,
    operations,
  })
}
function fail(error: unknown) {
  process.stderr.write(`${JSON.stringify({ error })}\n`)
  process.exitCode = 1
}
async function mcp(argv: string[]) {
  if (argv.length)
    throw new Error('Use ./kumo mcp without arguments. Connect over standard input and output.')
  const { serve } = await import('../mcp/server.ts')
  serve()
}
const tools: Record<string, (argv: string[]) => Promise<unknown>> = {
  open: openRoom,
  home,
  model,
  'model-view': inspectModel,
  'model-check': modelCheck,
  overlap,
  revisit,
  network,
  overlay,
  picture,
  plan,
  places: (argv) => (argv[0] === 'align' ? align(argv.slice(1)) : places(argv)),
  proposal,
  inventory,
  changes,
  readings,
  object,
  rooms,
  route,
  fit,
  sheet,
  size,
  detail,
  angles,
  view,
  walk,
  mcp,
}
async function start() {
  const [action, ...rest] = process.argv.slice(2)
  if (!Object.hasOwn(tools, action ?? '')) return run()
  try {
    const result = await tools[action](rest)
    if (result !== undefined) print(result)
  } catch (e) {
    if (e instanceof RecordingError && !(e instanceof Refusal)) refuse(e.issue)
    else throw e
  }
}
if (isMainThread) start().catch((e) => (e instanceof Refusal ? refuse(e.issue, e.details) : fail(e.message)))
