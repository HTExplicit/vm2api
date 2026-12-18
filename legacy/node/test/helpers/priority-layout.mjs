import assert from 'node:assert/strict'
import fc from 'fast-check'

// Fork 80eac9947. Extra horizontal space must not stretch any of the ten
// numeric choices. The table originally used segments; the editor uses chips.
export async function checkPriorityLayout(group, historicalTargetWidth) {
  await group.waitFor()
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 550, max: 800 }),
      fc.integer({ min: 70, max: 420 }),
      fc.constantFrom(1, 1.25, 1.5, 2),
      async (width, extra, zoom) => {
        const measures = await group.evaluate(
          (node, { width, extra, zoom }) => {
            const host = node.parentElement
            const saved = host.style.cssText
            try {
              host.style.zoom = String(zoom)
              const choices = [...node.querySelectorAll('button, input[type="radio"]')].filter((el) =>
                /(?:^|\s)(?:10|[1-9])$/.test(
                  el.getAttribute('aria-label') || (el.closest('label') || el).textContent.trim(),
                ),
              )
              return [width, width + extra].map((w) => {
                host.style.width = w + 'px'
                return choices.map((el) => (el.closest('label') || el).getBoundingClientRect().width / zoom)
              })
            } finally {
              host.style.cssText = saved
            }
          },
          { width, extra, zoom },
        )
        assert.equal(measures[0].length, 10)
        for (let i = 0; i < 10; i++) {
          const [before, after] = measures.map((row) => row[i])
          assert.ok(
            before >= 23.9 && Math.abs(before - after) < 0.1,
            'numeric priority choice stretched with its host: ' + [before, after],
          )
          if (historicalTargetWidth) assert.ok(Math.abs(before - historicalTargetWidth) < 0.1)
        }
      },
    ),
    { numRuns: 12, seed: 125032 },
  )
}
