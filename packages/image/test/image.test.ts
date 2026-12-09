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
