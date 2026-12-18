import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createSseFrameSplitter } from '../../src/lib/protocol/gemini-convert.mjs'

function reference(text, flush = false) {
  const frames = []
  let start = 0
  for (const match of text.matchAll(/\r\n\r\n|\n\n/g)) {
    const end = match.index + match[0].length
    frames.push(text.slice(start, end))
    start = end
  }
  const tail = text.slice(start).trim()
  if (flush && tail) frames.push(tail + '\n\n')
  return frames
}

test('Gemini frames retain the exact LF or CRLF delimiter, even across byte and string writes', () => {
  const bytes = fc.uint8Array({ maxLength: 10 })
  const string = fc
    .array(fc.constantFrom('x', '🍐', '\ufeff', ' ', '\r', '\n', '\n\n', '\n\r\n', '\r\n\r\n'), { maxLength: 8 })
    .map((chars) => chars.join(''))
  const writes = fc.array(
    fc.oneof(
      bytes,
      string,
      string.map((text) => Buffer.from(text)),
    ),
    { maxLength: 35 },
  )
  fc.assert(
    fc.property(writes, (input) => {
      const decoder = new TextDecoder()
      const actual = []
      const splitter = createSseFrameSplitter((frame) => actual.push(frame))
      let text = ''
      for (const chunk of input) {
        text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        splitter.push(chunk)
        assert.deepEqual(actual, reference(text))
      }
      splitter.flush()
      splitter.flush()
      assert.deepEqual(actual, reference(text + decoder.decode(), true))
    }),
    {
      seed: 1250412,
      numRuns: 220,
      examples: [
        [['a\n', '\r', '\nb', '\r\n', '\r', '\nc']],
        [[Buffer.from([0xef]), '', Buffer.from([0xbb, 0xbf, 0xf0]), 'middle', Buffer.from([0x9f, 0x8d, 0x90]), '\n\n']],
        [['\n\n\r\n\r\n', Buffer.from([0xc3])]],
      ],
    },
  )
})

test('a resumed or reentrant Gemini consumer receives the unread suffix before new bytes', () => {
  for (const interrupt of ['throw', 'push']) {
    const actual = []
    const splitter = createSseFrameSplitter((frame) => {
      actual.push(frame)
      if (actual.length === 1) {
        if (interrupt === 'throw') throw new Error('pause')
        splitter.push('d\n\n')
      }
    })
    if (interrupt === 'throw') {
      assert.throws(() => splitter.push('a\n\nb\r\n\r\nc'), /pause/)
      splitter.push('d\n\n')
    } else splitter.push('a\n\nb\r\n\r\nc')
    splitter.flush()
    assert.deepEqual(actual, ['a\n\n', 'b\r\n\r\n', 'cd\n\n'])
  }
})
