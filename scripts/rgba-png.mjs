import { deflateSync, crc32 } from 'node:zlib'

export function png(pixels, size, flip = true) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]),
      result = Buffer.alloc(data.length + 12)
    result.writeUInt32BE(data.length, 0)
    body.copy(result, 4)
    result.writeUInt32BE(crc32(body), result.length - 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  const scan = Buffer.alloc(size * (size * 4 + 1)),
    data = Buffer.from(pixels)
  for (let y = 0; y < size; y++)
    data.copy(
      scan,
      y * (size * 4 + 1) + 1,
      (flip ? size - y - 1 : y) * size * 4,
      (flip ? size - y : y + 1) * size * 4,
    )
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
