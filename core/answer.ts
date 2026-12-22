import { metadata, type Scan } from './capture.ts'
import type { OpenedScan } from './recording.ts'
import { Refusal } from './select.ts'
import { type Along, axes, measureSize, type PickAt, samePick } from './size.ts'

export type SizeRequest = { along: Along; a: PickAt[]; b: PickAt[]; fit?: number }
export type SizeReference = SizeRequest & { kind: 'size'; recordingId: string }

function malformed(message: string): never {
  throw new Refusal('invalid_reference', message, 'request')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pickList(value: unknown): PickAt[] {
  if (!Array.isArray(value) || !value.length) malformed('A size reference needs at least one a and b pick.')
  return value.map((pick) => {
    if (!record(pick) || ![pick.frame, pick.x, pick.y].every(Number.isSafeInteger))
      malformed('Each pick in a size reference needs whole frame, x and y numbers.')
    return { frame: pick.frame as number, x: pick.x as number, y: pick.y as number }
  })
}

export function readSizeReference(value: unknown): SizeReference {
  const ref = record(value) && record(value.reference) ? value.reference : value
  if (!record(ref) || ref.kind !== 'size')
    malformed('Give the reference from a size answer, or the whole answer containing it.')
  const { recordingId, along, fit } = ref
  if (typeof recordingId !== 'string' || !/^kumo1-[0-9a-f]{64}$/.test(recordingId))
    malformed('The size reference has no valid recordingId.')
  if (!axes.includes(along as Along)) malformed(`The size reference needs along as ${axes.join(', ')}.`)
  if (fit !== undefined && !(typeof fit === 'number' && Number.isFinite(fit) && fit > 0))
    malformed('The size reference fit must be a positive number of metres.')
  const a = pickList(ref.a),
    b = pickList(ref.b)
  if (a.length !== b.length) malformed('The size reference needs as many a picks as b picks.')
  return { kind: 'size', recordingId, along: along as Along, a, b, ...(fit === undefined ? {} : { fit }) }
}

const samePicks = (a: PickAt[], b: PickAt[]) =>
  a.length === b.length && a.every((pick, i) => samePick(pick, b[i]))

export function sameSizeReference(a: SizeReference, b: SizeReference) {
  return (
    a.recordingId === b.recordingId &&
    a.along === b.along &&
    a.fit === b.fit &&
    samePicks(a.a, b.a) &&
    samePicks(a.b, b.b)
  )
}

export function requireRecording(reference: SizeReference, recordingId: string) {
  if (reference.recordingId !== recordingId)
    throw new Refusal(
      'wrong_recording',
      'This answer belongs to another recording. Open its original scan.',
      'request',
      { expected: reference.recordingId, actual: recordingId },
    )
}

export async function answerSize(opened: OpenedScan, scan: Scan, { a, b, along, fit }: SizeRequest) {
  const result = await measureSize(scan, { a, b, along, fit })
  const reference: SizeReference = {
    kind: 'size',
    recordingId: opened.recordingId,
    along,
    a,
    b,
    ...(fit === undefined ? {} : { fit }),
  }
  return { recordingId: opened.recordingId, source: metadata(scan).source, ...result, reference }
}

export type SizeAnswer = Awaited<ReturnType<typeof answerSize>>

export async function reopenSize(opened: OpenedScan, scan: Scan, value: unknown): Promise<SizeAnswer> {
  const reference = readSizeReference(value)
  requireRecording(reference, opened.recordingId)
  return answerSize(opened, scan, reference)
}
