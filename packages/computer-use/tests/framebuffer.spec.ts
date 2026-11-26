import { crc32, inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { xwdToPng } from '../src/desktop.ts'

/** An XWD image as Xvfb writes it: big-endian header, server-order pixels. */
function xwd(width: number, height: number, pixels: number[], options: { bytesPerLine?: number; littleEndian?: boolean } = {}) {
  const name = Buffer.from('Xvfb main window\0')
  const bytesPerLine = options.bytesPerLine ?? width * 4
  const header = Buffer.alloc(100)
  const fields = [100 + name.length, 7, 2, 24, width, height, 0, options.littleEndian === false ? 1 : 0, 32, 0, 32, 32,
    bytesPerLine, 4, 0xff0000, 0x00ff00, 0x0000ff, 8, 256, 0, width, height, 0, 0, 0]
  fields.forEach((value, index) => header.writeUInt32BE(value, index * 4))
  const data = Buffer.alloc(bytesPerLine * height)
  pixels.forEach((pixel, index) => {
    const at = Math.floor(index / width) * bytesPerLine + (index % width) * 4
    if (options.littleEndian === false) data.writeUInt32BE(pixel, at)
    else data.writeUInt32LE(pixel, at)
  })
  return Buffer.concat([header, name, data])
}

function decode(png: Buffer) {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const chunks: { type: string; data: Buffer }[] = []
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at)
    const type = png.subarray(at + 4, at + 8)
    const data = png.subarray(at + 8, at + 8 + length)
    expect(png.readUInt32BE(at + 8 + length)).toBe(crc32(data, crc32(type)))
    chunks.push({ type: type.toString('latin1'), data })
    at += 12 + length
  }
  expect(chunks.map(({ type }) => type)).toEqual(['IHDR', 'IDAT', 'IEND'])
  const ihdr = chunks[0]!.data
  return {
    width: ihdr.readUInt32BE(0),
    height: ihdr.readUInt32BE(4),
    depth: ihdr[8],
    colour: ihdr[9],
    raw: inflateSync(chunks[1]!.data),
  }
}

describe('xwdToPng', () => {
  it('encodes the framebuffer as an RGB PNG, honouring row padding', async () => {
    const image = decode(await xwdToPng(xwd(2, 2, [0xff0000, 0x00ff00, 0x0000ff, 0x123456], { bytesPerLine: 12 })))
    expect(image).toMatchObject({ width: 2, height: 2, depth: 8, colour: 2 })
    expect([...image.raw]).toEqual([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0x12, 0x34, 0x56])
  })

  it('reads big-endian pixels', async () => {
    const image = decode(await xwdToPng(xwd(1, 1, [0xabcdef], { littleEndian: false })))
    expect([...image.raw]).toEqual([0, 0xab, 0xcd, 0xef])
  })

  it('rejects anything that is not a 32-bit TrueColor framebuffer', async () => {
    await expect(xwdToPng(Buffer.alloc(10))).rejects.toThrow('not a valid XWD image')
    const truncated = xwd(4, 4, [])
    await expect(xwdToPng(truncated.subarray(0, truncated.length - 1))).rejects.toThrow('32-bit TrueColor')
  })
})
