/** Preserve the first matching row for each key. Consume the inventory only as far as each lookup needs. */
export function firstMatchLookup(rows, keysOf) {
  const found = new Map()
  let cursor = 0
  return (key) => {
    if (Number.isNaN(key)) return undefined // Array.find with strict equality never matches NaN.
    while (cursor < rows.length && !found.has(key)) {
      const row = rows[cursor++]
      if (!row) continue
      for (const candidate of keysOf(row)) if (!found.has(candidate)) found.set(candidate, row)
    }
    return found.get(key)
  }
}
