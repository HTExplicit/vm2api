// Consecutive byte writes form one UTF-8 stream. An already decoded string
// starts after any pending bytes. Empty writes leave a partial scalar intact.
export function createUtf8ChunkDecoder({ stripBOM = false } = {}) {
  let decoder
  let atByteStart = stripBOM
  function decoded(text) {
    if (!atByteStart || !text) return text
    atByteStart = false
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  }
  function endBytes() {
    const tail = decoder?.decode() || ''
    decoder = undefined
    return decoded(tail)
  }
  return {
    write(chunk) {
      if (chunk == null || chunk === '') return ''
      if (typeof chunk === 'string') return decoder ? endBytes() + chunk : chunk
      // When no prefix is pending, an ASCII suffix guarantees a complete decode.
      if (!decoder && Buffer.isBuffer(chunk) && chunk[chunk.length - 1] < 0x80) {
        return decoded(chunk.toString('utf8'))
      }
      const bytes = ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer ? chunk : Buffer.from(chunk)
      if (!bytes.byteLength) return ''
      decoder ??= new TextDecoder('utf-8', { ignoreBOM: true })
      return decoded(decoder.decode(bytes, { stream: true }))
    },
    end() {
      const tail = endBytes()
      atByteStart = stripBOM
      return tail
    },
  }
}

// Complete lines exclude LF and retain CR. Search only the new text, even
// when a single long line arrives in thousands of writes.
export function createUtf8LineReader({ stripBOM = false, eventStream = false } = {}) {
  let decoder
  let first = true
  let afterCR = false
  let tail = ''
  function* completeLines(text, end) {
    let start = 0
    while (end !== -1) {
      const line = tail + text.slice(start, end)
      tail = ''
      start = end + 1
      yield line
      end = text.indexOf('\n', start)
    }
    tail = text.slice(start)
  }
  return {
    push(chunk) {
      let text =
        typeof chunk === 'string' && !decoder
          ? chunk
          : (decoder ??= createUtf8ChunkDecoder({ stripBOM: stripBOM && !eventStream })).write(chunk)
      if (eventStream && text) {
        // SSE accepts CR, LF and CRLF. A CR terminates the line immediately,
        // even if its optional LF does not arrive until the next nonempty write.
        if (first && text.charCodeAt(0) === 0xfeff) text = text.slice(1)
        first = false
        if (afterCR && text.charCodeAt(0) === 10) text = text.slice(1)
        afterCR = text.endsWith('\r')
        if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n')
      }
      const end = text.indexOf('\n')
      if (end === -1) {
        tail += text
        return []
      }
      // A complete line, often followed by its event's blank line, fits in one array.
      // Larger reads retain lazy iteration so a caller can stop after its first line.
      if (end === text.length - 1 || (end === text.length - 2 && text.endsWith('\n\n'))) {
        const line = tail + text.slice(0, end)
        tail = ''
        return end === text.length - 1 ? [line] : [line, '']
      }
      return completeLines(text, end)
    },
    finish() {
      const last = tail + (decoder?.end() || '')
      tail = ''
      first = true
      afterCR = false
      return last
    },
  }
}

// Gemini's public splitter recognizes LF LF and CRLF CRLF. A mixed LF CRLF
// stays inside the frame. Only the last three characters can start a boundary
// across writes. Decoded strings do not interrupt the parallel byte decoder.
const frameBoundary = /\r\n\r\n|\n\n/
export function createSseFrameSplitter(onFrame) {
  const decoder = createUtf8ChunkDecoder({ stripBOM: true })
  let frame = ''
  let unread = ''
  function consume(text) {
    unread += text
    while (unread) {
      const index = unread.search(frameBoundary)
      if (index < 0) {
        const carry = unread.endsWith('\n') || unread.endsWith('\r') ? Math.min(3, unread.length) : 0
        const end = unread.length - carry
        frame += unread.slice(0, end)
        unread = unread.slice(end)
        return
      }
      const end = index + (unread[index] === '\r' ? 4 : 2)
      const ready = frame + unread.slice(0, end)
      frame = ''
      unread = unread.slice(end)
      onFrame(ready)
    }
  }
  return {
    push(chunk) {
      consume(typeof chunk === 'string' ? chunk : decoder.write(chunk))
    },
    flush() {
      consume(decoder.end())
      const last = (frame + unread).trim()
      frame = unread = ''
      if (last) onFrame(last + '\n\n')
    },
  }
}
