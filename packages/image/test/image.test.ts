import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { image } from '../src/index.ts'

/** A 400x300 PNG, red on the left half and blue on the right. */
const photo = async (): Promise<Uint8Array> => {
  const width = 400
  const height = 300
  const pixels = Buffer.alloc(width * height * 3)
  for (let i = 0; i < width * height; i++) {
    const left = i % width < width / 2
    pixels[i * 3] = left ? 255 : 0
    pixels[i * 3 + 2] = left ? 0 : 255
  }
  return new Uint8Array(
    await sharp(pixels, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer()
  )
}

describe('sampleSize', () => {
  it('makes a placeholder at any size thumbhash takes', async () => {
    const buffer = await photo()
    for (const sampleSize of [1, 32, 100]) {
      const placeholder = await image({ sampleSize }).placeholder(buffer)
      expect(placeholder?.dataUri).toMatch(/^data:image\/png;base64,/)
    }
  })

  it('refuses a size thumbhash cannot take, instead of dropping every placeholder', () => {
    // thumbhash throws above 100x100, and the throw was swallowed: every image
    // simply had no placeholder, and nothing said why.
    for (const sampleSize of [0, 101, 400, 1.5, Number.NaN]) {
      expect(() => image({ sampleSize })).toThrow(/sampleSize must be a whole number from 1 to 100/)
    }
  })
})

describe('a photo stored on its side', () => {
  // A phone writes the pixels as the sensor had them and an EXIF tag that says
  // how to turn them. A browser turns them; image-size reports what is stored.
  // Every portrait photo came out with its width and height swapped, so the
  // page reserved a landscape box for it, and its blur lay on its side.
  const sideways = async (format: 'jpeg' | 'png'): Promise<Uint8Array> =>
    new Uint8Array(
      await sharp(await photo())
        .withMetadata({ orientation: 6 })
        [format]()
        .toBuffer()
    )

  it('is measured the way a browser shows it', async () => {
    for (const format of ['jpeg', 'png'] as const) {
      expect(await image().measure(await sideways(format), '/photo')).toMatchObject({
        width: 300,
        height: 400
      })
    }
  })

  it('is left alone when the tag does not swap the sides', async () => {
    // 3 is upside down: turned, but still landscape.
    const upsideDown = await sharp(await photo())
      .withMetadata({ orientation: 3 })
      .jpeg()
      .toBuffer()
    expect(await image().measure(new Uint8Array(upsideDown), '/photo')).toMatchObject({
      width: 400,
      height: 300
    })
  })

  it('has a placeholder turned the same way', async () => {
    const placeholder = await image().placeholder!(await sideways('jpeg'), '/photo')
    const blur = sharp(Buffer.from(placeholder!.dataUri.split(',')[1]!, 'base64'))
    const { data, info } = await blur.removeAlpha().raw().toBuffer({ resolveWithObject: true })

    expect(info.height).toBeGreaterThan(info.width)
    // Turned a quarter clockwise, the red left half is the top.
    const [topRed, , topBlue] = data.subarray(0, 3)
    const [bottomRed, , bottomBlue] = data.subarray(data.length - 3)
    expect(topRed).toBeGreaterThan(topBlue!)
    expect(bottomBlue).toBeGreaterThan(bottomRed!)
  })
})
