import assert from 'node:assert/strict'
import fc from 'fast-check'

/** Fork 101e7db6a: identity survives dashboard updates until the selected slot is removed. */
export async function checkOnboardSelection({ page, selectSlot, publish }) {
  const receipt = page.getByRole('button', { name: '换一台', exact: true })
  const update = fc.record({
    present: fc.boolean(),
    saved: fc.boolean(),
    otherSlots: fc.nat(4),
    targetFirst: fc.boolean(),
  })
  const empty = { present: true, saved: false, otherSlots: 0, targetFirst: true }
  await fc.assert(
    fc.asyncProperty(fc.array(update, { minLength: 1, maxLength: 7 }), async (updates) => {
      await publish(empty)
      await selectSlot()
      let selected = true
      try {
        for (const update of updates) {
          await publish(update)
          selected = selected && update.present
          assert.equal(
            await receipt.count(),
            Number(selected),
            'selection belongs to the slot until its first deletion',
          )
        }
      } finally {
        await publish({ ...empty, present: false })
      }
    }),
    {
      seed: 12529,
      numRuns: 16,
      examples: [[[{ ...empty, saved: true }]], [[{ ...empty, present: false }, empty]]],
    },
  )
  await publish(empty)
}
