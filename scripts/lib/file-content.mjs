import { createHash } from 'node:crypto'
import fs from 'node:fs'

const BLOCK_BYTES = 256 * 1024

export function createFileReadBuffer(size = BLOCK_BYTES) {
  return Buffer.allocUnsafe(Math.min(BLOCK_BYTES, size || 4096))
}

/** Hash to EOF and keep a copy of the requested prefix, including after a short read. */
export function readFileDigest(file, { headBytes = 0, scratch, expectedSize } = {}) {
  const fd = fs.openSync(file, 'r')
  try {
    const block = Buffer.isBuffer(scratch) && scratch.length ? scratch : createFileReadBuffer(fs.fstatSync(fd).size)
    const hash = createHash('sha256')
    const head = Buffer.alloc(headBytes)
    let size = 0
    for (;;) {
      const read = fs.readSync(fd, block, 0, block.length, null)
      if (expectedSize !== undefined && (size + read > expectedSize || (!read && size !== expectedSize)))
        throw new Error('file size changed while hashing')
      if (!read) break
      const bytes = read === block.length ? block : block.subarray(0, read)
      if (size < head.length) bytes.copy(head, size, 0, head.length - size)
      hash.update(bytes)
      size += read
    }
    return { digest: hash.digest('hex'), size, head: head.subarray(0, Math.min(size, head.length)) }
  } finally {
    fs.closeSync(fd)
  }
}

function readBlock(fd, block) {
  let filled = 0
  while (filled < block.length) {
    const n = fs.readSync(fd, block, filled, block.length - filled, null)
    if (!n) break
    filled += n
  }
  return filled
}

/** Compare file bytes, including virtual files with a reported size of zero. */
export function equalFileContents(left, right) {
  const a = fs.openSync(left, 'r')
  try {
    const b = fs.openSync(right, 'r')
    try {
      const leftSize = fs.fstatSync(a).size
      const rightSize = fs.fstatSync(b).size
      const sizesKnown = leftSize > 0 && rightSize > 0
      if (sizesKnown && leftSize !== rightSize) return false
      const size = leftSize || rightSize
      const first = createFileReadBuffer(size)
      const second = Buffer.allocUnsafe(first.length)
      let compared = 0
      do {
        const n = readBlock(a, first)
        if (n !== readBlock(b, second) || first.compare(second, 0, n, 0, n) !== 0) return false
        compared += n
        if (n < first.length) break
      } while (!sizesKnown || compared < size)
      if (size && compared !== size) return false
      return fs.fstatSync(a).size === leftSize && fs.fstatSync(b).size === rightSize
    } finally {
      fs.closeSync(b)
    }
  } finally {
    fs.closeSync(a)
  }
}
