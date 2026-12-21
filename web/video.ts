import {
  decodeRange,
  type Movie,
  Mp4Error,
  Mp4ErrorCodes,
  presentationOrder,
  type RotationDegrees,
  requireVideoTrack,
  type VideoSample,
} from '../core/mp4.ts'

export type VideoDecodeResult =
  | { ok: true; bitmap: ImageBitmap; presentationSeconds: number; rotation: RotationDegrees | null }
  | {
      ok: false
      code: 'missing_decoder' | 'unsupported_codec' | 'decode_failed' | 'sample_out_of_range'
      message: string
    }

export async function decodeVideoSample(
  file: Blob,
  movie: Movie,
  presentationIndex: number,
): Promise<VideoDecodeResult> {
  let decoder: VideoDecoder | undefined
  const output: { frame?: VideoFrame; error?: DOMException } = {}
  try {
    const track = requireVideoTrack(movie)
    const ordered = presentationOrder(track)
    const range = decodeRange(track, ordered, presentationIndex)
    const target = ordered[presentationIndex]
    const { codec, avcC, width, height } = range.description
    if (range.mixedDescriptions || (codec !== 'avc1' && codec !== 'avc3')) {
      return {
        ok: false,
        code: 'unsupported_codec',
        message: `Cannot decode ${codec} with this sample layout. Use a single H.264 configuration.`,
      }
    }
    if (!avcC || avcC.length < 7 || !width || !height) {
      return { ok: false, code: 'decode_failed', message: 'Missing or incomplete H.264 configuration.' }
    }
    if (
      typeof VideoDecoder === 'undefined' ||
      typeof VideoDecoder.isConfigSupported !== 'function' ||
      typeof EncodedVideoChunk === 'undefined' ||
      typeof createImageBitmap === 'undefined'
    ) {
      return { ok: false, code: 'missing_decoder', message: 'Open the viewer in a browser with WebCodecs.' }
    }

    const profile = Array.from(avcC.subarray(1, 4), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const config: VideoDecoderConfig = {
      codec: `${codec}.${profile}`,
      codedWidth: width,
      codedHeight: height,
      description: avcC.slice(),
    }
    if (!(await VideoDecoder.isConfigSupported(config)).supported) {
      return {
        ok: false,
        code: 'unsupported_codec',
        message: `Use a browser with support for ${config.codec}.`,
      }
    }

    const timestamp = (sample: VideoSample) =>
      Math.round((sample.mediaPresentationTime / track.timescale) * 1_000_000)
    const wanted = timestamp(target)
    if (range.samples.some((s) => s.index !== target.index && timestamp(s) === wanted)) {
      return {
        ok: false,
        code: 'decode_failed',
        message: 'Cannot distinguish samples with the same timestamp.',
      }
    }
    decoder = new VideoDecoder({
      output(frame) {
        if (frame.timestamp === wanted && !output.frame) output.frame = frame
        else frame.close()
      },
      error(error) {
        output.error = error
      },
    })
    decoder.configure(config)
    for (const sample of range.samples) {
      const data = await file.slice(sample.offset, sample.offset + sample.size).arrayBuffer()
      if (data.byteLength !== sample.size) throw new Error(`Incomplete video sample ${sample.index}.`)
      decoder.decode(
        new EncodedVideoChunk({ type: sample.sync ? 'key' : 'delta', timestamp: timestamp(sample), data }),
      )
    }
    await decoder.flush()
    if (!output.frame) throw new Error(`Decoder did not return presentation sample ${presentationIndex}.`)
    return {
      ok: true,
      bitmap: await createImageBitmap(output.frame),
      presentationSeconds: target.presentationSeconds,
      rotation: track.rotation,
    }
  } catch (error) {
    if (error instanceof Mp4Error && error.code === Mp4ErrorCodes.SAMPLE_NOT_FOUND) {
      return { ok: false, code: 'sample_out_of_range', message: error.message }
    }
    return {
      ok: false,
      code: 'decode_failed',
      message: output.error?.message ?? (error instanceof Error ? error.message : 'Could not decode video.'),
    }
  } finally {
    output.frame?.close()
    if (decoder && decoder.state !== 'closed') decoder.close()
  }
}
