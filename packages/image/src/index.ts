import { imageSize } from 'image-size'
import { rgbaToThumbHash, thumbHashToDataURL, thumbHashToAverageRGBA } from 'thumbhash'
import type { ImageMeasurement, ImagePlaceholder, ImageProcessor } from 'contentmap'

export interface ImageOptions {
  /**
   * Generate a placeholder. Requires `sharp`, which is an optional dependency:
   * without it, dimensions still work and the placeholder is simply absent.
   * Default true.
   */
  placeholder?: boolean
  /**
   * Longest edge of the image decoded for the hash: a whole number from 1 to
   * 100, the most thumbhash takes. Default 100.
   */
  sampleSize?: number
}

/**
 * Dimensions via image-size, placeholders via thumbhash.
 *
 * image-size is one package with no dependencies and reads only a capped head
 * slice of the file, so measuring a corpus never loads it into memory. sharp is
 * 28.6 MB and ships an unused wasm build on every platform, which is why it is
 * optional and used solely to decode pixels for the hash.
 *
 * thumbhash over blurhash: the payload is 21 bytes, `thumbHashToDataURL`
 * reconstitutes a PNG data URI at BUILD time so the client ships no decoder at
 * all, and it carries alpha and an average colour for free.
 */
export function image(options: ImageOptions = {}): ImageProcessor {
  const wantPlaceholder = options.placeholder ?? true
  const sampleSize = options.sampleSize ?? 100
  // thumbhash throws above 100x100, and the throw lands in the catch below:
  // every image silently lost its placeholder. Said once, here, instead.
  if (!Number.isInteger(sampleSize) || sampleSize < 1 || sampleSize > 100) {
    throw new RangeError(
      `image(): sampleSize must be a whole number from 1 to 100 (got ${sampleSize}). ` +
        'thumbhash encodes at most 100x100.'
    )
  }
  let decoder: Decoder | null | undefined

  return {
    name: 'image-size+thumbhash',

    measure(buffer: Uint8Array): ImageMeasurement | undefined {
      try {
        const size = imageSize(buffer)
        if (!size.width || !size.height) return undefined
        const format = size.type ?? 'unknown'
        // image-size reports the pixels as stored. A phone stores a portrait
        // photo on its side with a tag saying so, and a browser turns it, so
        // the page needs the sides swapped. Orientations 5 to 8 are the
        // quarter turns.
        return (size.orientation ?? 1) >= 5
          ? { width: size.height, height: size.width, format }
          : { width: size.width, height: size.height, format }
      } catch {
        // Not a decodable image, or a format image-size does not know. The
        // asset is still copied; it just carries no dimensions.
        return undefined
      }
    },

    async placeholder(buffer: Uint8Array): Promise<ImagePlaceholder | undefined> {
      if (!wantPlaceholder) return undefined
      decoder ??= await loadDecoder()
      if (!decoder) return undefined
      try {
        const raw = await decoder(buffer, sampleSize, imageSize(buffer).orientation !== undefined)
        if (!raw) return undefined
        const hash = rgbaToThumbHash(raw.width, raw.height, raw.data)
        const { r, g, b, a } = thumbHashToAverageRGBA(hash)
        return {
          dataUri: thumbHashToDataURL(hash),
          color: toHex(r, g, b),
          opaque: a >= 0.99
        }
      } catch {
        return undefined
      }
    }
  }
}

type Decoder = (
  buffer: Uint8Array,
  sampleSize: number,
  /** Turn the image as its orientation tag says, as `measure` does. */
  oriented: boolean
) => Promise<{ width: number; height: number; data: Uint8Array } | undefined>

/**
 * Load sharp if it is installed.
 *
 * `npm i --omit=optional` is a supported deployment, and so is any platform
 * sharp has no binary for. Both must degrade to "no placeholder", never to a
 * failed build.
 */
async function loadDecoder(): Promise<Decoder | null> {
  try {
    const sharp = (await import('sharp')).default
    return async (buffer, sampleSize, oriented) => {
      const source = sharp(buffer)
      // Not always: sharp would also turn a WebP by its EXIF tag, which
      // Chrome does not and image-size does not report.
      if (oriented) source.autoOrient()
      // thumbhash requires at most 100x100.
      const { data, info } = await source
        .resize(sampleSize, sampleSize, { fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      return { width: info.width, height: info.height, data: new Uint8Array(data) }
    }
  } catch {
    return null
  }
}

function toHex(r: number, g: number, b: number): string {
  const channel = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value * 255)))
      .toString(16)
      .padStart(2, '0')
  return `#${channel(r)}${channel(g)}${channel(b)}`
}

export default image
