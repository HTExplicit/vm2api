/** Insert or patch a row with creation and modification times. Identifiers and expressions come from the calling repository. */
export function upsertTimestampedRow(db, table, idColumn, id, entries, updates = {}) {
  const stamp = new Date().toISOString()
  const fields = entries.map(([column]) => column)
  const columns = [idColumn, ...fields, 'created_at', 'updated_at']
  const assignments = {
    ...Object.fromEntries([...fields, 'updated_at'].map((column) => [column, 'excluded.' + column])),
    ...updates,
  }
  const placeholders = columns.map(() => '?').join(', ')
  const set = Object.entries(assignments)
    .map(([column, expression]) => column + ' = ' + expression)
    .join(', ')
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})
    ON CONFLICT(${idColumn}) DO UPDATE SET ${set}`
  return db.prepare(sql).run(id, ...entries.map(([, value]) => value), stamp, stamp)
}
