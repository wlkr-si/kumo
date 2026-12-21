export const ProtobufErrorCodes = {
  TRUNCATED: 'truncated',
  INVALID_OFFSET: 'invalid_offset',
  INVALID_VARINT: 'invalid_varint',
  INVALID_FIELD: 'invalid_field',
  UNSUPPORTED_WIRE_TYPE: 'unsupported_wire_type',
  WRONG_WIRE_TYPE: 'wrong_wire_type',
  INVALID_UTF8: 'invalid_utf8',
  INVALID_PACKED: 'invalid_packed',
  VALUE_OVERFLOW: 'value_overflow',
} as const

export type ProtobufErrorCode = (typeof ProtobufErrorCodes)[keyof typeof ProtobufErrorCodes]

export class ProtobufError extends Error {
  readonly code: ProtobufErrorCode
  readonly offset: number | undefined

  constructor(code: ProtobufErrorCode, message: string, offset?: number) {
    super(message)
    this.name = 'ProtobufError'
    this.code = code
    this.offset = offset
  }
}

export type ProtoField =
  | { number: number; wireType: 0; value: bigint; offset: number; valueOffset: number }
  | { number: number; wireType: 1; value: bigint; offset: number; valueOffset: number }
  | { number: number; wireType: 2; value: Uint8Array; offset: number; valueOffset: number }
  | { number: number; wireType: 5; value: number; offset: number; valueOffset: number }

export type WireType = ProtoField['wireType']

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = -MAX_SAFE
const MAX_FIELD_NUMBER = 536870911n
const decoder = new TextDecoder('utf-8', { fatal: true })

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
}

function requireOffset(offset: number, label: string): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new ProtobufError(
      ProtobufErrorCodes.INVALID_OFFSET,
      `Invalid ${label} offset ${offset}.`,
      Number.isSafeInteger(offset) ? offset : undefined,
    )
  }
}

export function readVarint(bytes: Uint8Array, offset = 0): { value: bigint; offset: number } {
  requireOffset(offset, 'varint')
  let value = 0n
  let pos = offset
  for (let i = 0; i < 10; i++) {
    if (pos >= bytes.length) {
      throw new ProtobufError(
        ProtobufErrorCodes.TRUNCATED,
        `Truncated varint at byte ${offset}.`,
        offset,
      )
    }
    const byte = bytes[pos]
    pos++
    if (i === 9 && byte > 1) {
      throw new ProtobufError(
        ProtobufErrorCodes.INVALID_VARINT,
        `Varint at byte ${offset} exceeds 64 bits.`,
        offset,
      )
    }
    value |= BigInt(byte & 0x7f) << BigInt(7 * i)
    if ((byte & 0x80) === 0) return { value, offset: pos }
  }
  throw new ProtobufError(
    ProtobufErrorCodes.INVALID_VARINT,
    `Varint at byte ${offset} has no terminating byte.`,
    offset,
  )
}

export function readFixed32(bytes: Uint8Array, offset = 0): number {
  requireOffset(offset, 'fixed32')
  if (offset + 4 > bytes.length) {
    throw new ProtobufError(
      ProtobufErrorCodes.TRUNCATED,
      `Truncated fixed32 at byte ${offset}.`,
      offset,
    )
  }
  return view(bytes).getUint32(offset, true)
}

export function readFixed64(bytes: Uint8Array, offset = 0): bigint {
  requireOffset(offset, 'fixed64')
  if (offset + 8 > bytes.length) {
    throw new ProtobufError(
      ProtobufErrorCodes.TRUNCATED,
      `Truncated fixed64 at byte ${offset}.`,
      offset,
    )
  }
  return view(bytes).getBigUint64(offset, true)
}

export function readFloat(bytes: Uint8Array, offset = 0): number {
  requireOffset(offset, 'float')
  if (offset + 4 > bytes.length) {
    throw new ProtobufError(ProtobufErrorCodes.TRUNCATED, `Truncated float at byte ${offset}.`, offset)
  }
  return view(bytes).getFloat32(offset, true)
}

export function readDouble(bytes: Uint8Array, offset = 0): number {
  requireOffset(offset, 'double')
  if (offset + 8 > bytes.length) {
    throw new ProtobufError(ProtobufErrorCodes.TRUNCATED, `Truncated double at byte ${offset}.`, offset)
  }
  return view(bytes).getFloat64(offset, true)
}

export function decodeFields(bytes: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = []
  let pos = 0
  while (pos < bytes.length) {
    const tagOffset = pos
    const tag = readVarint(bytes, pos)
    pos = tag.offset
    const numberValue = tag.value >> 3n
    const wireType = Number(tag.value & 7n)
    if (numberValue < 1n || numberValue > MAX_FIELD_NUMBER) {
      throw new ProtobufError(
        ProtobufErrorCodes.INVALID_FIELD,
        `Invalid field number ${numberValue} at byte ${tagOffset}.`,
        tagOffset,
      )
    }
    const number = Number(numberValue)
    const valueOffset = pos
    if (wireType === 0) {
      const varint = readVarint(bytes, pos)
      pos = varint.offset
      fields.push({ number, wireType: 0, value: varint.value, offset: tagOffset, valueOffset })
    } else if (wireType === 1) {
      if (pos + 8 > bytes.length) {
        throw new ProtobufError(
          ProtobufErrorCodes.TRUNCATED,
          `Truncated fixed64 field ${number} at byte ${valueOffset}.`,
          valueOffset,
        )
      }
      fields.push({
        number,
        wireType: 1,
        value: view(bytes).getBigUint64(pos, true),
        offset: tagOffset,
        valueOffset,
      })
      pos += 8
    } else if (wireType === 2) {
      const length = readVarint(bytes, pos)
      pos = length.offset
      if (length.value > BigInt(bytes.length - pos)) {
        throw new ProtobufError(
          ProtobufErrorCodes.TRUNCATED,
          `Length-delimited field ${number} at byte ${valueOffset} extends past input.`,
          valueOffset,
        )
      }
      const size = Number(length.value)
      fields.push({
        number,
        wireType: 2,
        value: bytes.subarray(pos, pos + size),
        offset: tagOffset,
        valueOffset,
      })
      pos += size
    } else if (wireType === 5) {
      if (pos + 4 > bytes.length) {
        throw new ProtobufError(
          ProtobufErrorCodes.TRUNCATED,
          `Truncated fixed32 field ${number} at byte ${valueOffset}.`,
          valueOffset,
        )
      }
      fields.push({
        number,
        wireType: 5,
        value: view(bytes).getUint32(pos, true),
        offset: tagOffset,
        valueOffset,
      })
      pos += 4
    } else {
      throw new ProtobufError(
        ProtobufErrorCodes.UNSUPPORTED_WIRE_TYPE,
        `Unsupported wire type ${wireType} for field ${number} at byte ${tagOffset}.`,
        tagOffset,
      )
    }
  }
  return fields
}

export function fieldsByNumber(fields: ProtoField[], number: number): ProtoField[] {
  return fields.filter((field) => field.number === number)
}

export function lastField(
  fields: ProtoField[],
  number: number,
  wireType?: WireType,
): ProtoField | undefined {
  for (let i = fields.length - 1; i >= 0; i--) {
    const field = fields[i]
    if (field.number === number && (wireType === undefined || field.wireType === wireType)) return field
  }
  return undefined
}

function requireWireType(field: ProtoField, wireType: WireType, label: string) {
  if (field.wireType !== wireType) {
    throw new ProtobufError(
      ProtobufErrorCodes.WRONG_WIRE_TYPE,
      `${label} field ${field.number} has wire type ${field.wireType}, expected ${wireType}.`,
      field.offset,
    )
  }
}

export function decodeVarintField(field: ProtoField): bigint {
  requireWireType(field, 0, 'Varint')
  return (field as Extract<ProtoField, { wireType: 0 }>).value
}

export function decodeFixed64Field(field: ProtoField): bigint {
  requireWireType(field, 1, 'Fixed64')
  return (field as Extract<ProtoField, { wireType: 1 }>).value
}

export function decodeBytesField(field: ProtoField): Uint8Array {
  requireWireType(field, 2, 'Length-delimited')
  return (field as Extract<ProtoField, { wireType: 2 }>).value
}

export function decodeStringField(field: ProtoField): string {
  const bytes = decodeBytesField(field)
  try {
    return decoder.decode(bytes)
  } catch {
    throw new ProtobufError(
      ProtobufErrorCodes.INVALID_UTF8,
      `Invalid UTF-8 in string field ${field.number} at byte ${field.valueOffset}.`,
      field.valueOffset,
    )
  }
}

export function decodeFixed32Field(field: ProtoField): number {
  requireWireType(field, 5, 'Fixed32')
  return (field as Extract<ProtoField, { wireType: 5 }>).value
}

export function decodeFloatField(field: ProtoField): number {
  requireWireType(field, 5, 'Float')
  const value = (field as Extract<ProtoField, { wireType: 5 }>).value
  const bytes = new Uint8Array(4)
  view(bytes).setUint32(0, value, true)
  return view(bytes).getFloat32(0, true)
}

export function decodeDoubleField(field: ProtoField): number {
  requireWireType(field, 1, 'Double')
  const value = (field as Extract<ProtoField, { wireType: 1 }>).value
  const bytes = new Uint8Array(8)
  view(bytes).setBigUint64(0, value, true)
  return view(bytes).getFloat64(0, true)
}

export function toSafeNumber(value: bigint, offset?: number): number {
  if (value < MIN_SAFE || value > MAX_SAFE) {
    throw new ProtobufError(
      ProtobufErrorCodes.VALUE_OVERFLOW,
      `Integer ${value} exceeds safe integer range.`,
      offset,
    )
  }
  return Number(value)
}

export function packedVarints(bytes: Uint8Array): bigint[] {
  const values: bigint[] = []
  let pos = 0
  while (pos < bytes.length) {
    const item = readVarint(bytes, pos)
    values.push(item.value)
    pos = item.offset
  }
  return values
}

export function packedFixed32(bytes: Uint8Array): number[] {
  if (bytes.length % 4 !== 0) {
    throw new ProtobufError(
      ProtobufErrorCodes.INVALID_PACKED,
      `Packed fixed32 length ${bytes.length} is not a multiple of 4.`,
    )
  }
  const dv = view(bytes)
  const values: number[] = []
  for (let pos = 0; pos < bytes.length; pos += 4) values.push(dv.getUint32(pos, true))
  return values
}

export function packedFloat32(bytes: Uint8Array): number[] {
  if (bytes.length % 4 !== 0) {
    throw new ProtobufError(
      ProtobufErrorCodes.INVALID_PACKED,
      `Packed float length ${bytes.length} is not a multiple of 4.`,
    )
  }
  const dv = view(bytes)
  const values: number[] = []
  for (let pos = 0; pos < bytes.length; pos += 4) values.push(dv.getFloat32(pos, true))
  return values
}

export function packedFixed64(bytes: Uint8Array): bigint[] {
  if (bytes.length % 8 !== 0) {
    throw new ProtobufError(
      ProtobufErrorCodes.INVALID_PACKED,
      `Packed fixed64 length ${bytes.length} is not a multiple of 8.`,
    )
  }
  const dv = view(bytes)
  const values: bigint[] = []
  for (let pos = 0; pos < bytes.length; pos += 8) values.push(dv.getBigUint64(pos, true))
  return values
}

export function packedDouble(bytes: Uint8Array): number[] {
  if (bytes.length % 8 !== 0) {
    throw new ProtobufError(
      ProtobufErrorCodes.INVALID_PACKED,
      `Packed double length ${bytes.length} is not a multiple of 8.`,
    )
  }
  const dv = view(bytes)
  const values: number[] = []
  for (let pos = 0; pos < bytes.length; pos += 8) values.push(dv.getFloat64(pos, true))
  return values
}
