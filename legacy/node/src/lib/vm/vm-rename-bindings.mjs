import { encodeBoundVmIds, parseBoundVmIds } from './proxy-pool.mjs'

const lists = {
  proxies: {
    column: 'bound_vm_id',
    single: (id) => id,
    read: parseBoundVmIds,
    write: encodeBoundVmIds,
  },
  api_keys: {
    column: 'allowed_vms',
    single: (id) => JSON.stringify([id]),
    read: JSON.parse,
    write: (ids) => JSON.stringify([...new Set(ids)]),
  },
}

function statements(table, fromId, toId, postgres) {
  const { column, single } = lists[table]
  const param = (n) => (postgres ? '$' + n : '?')
  // Key strings can use JSON escapes. Old proxy arrays also coerce values to
  // strings, so [1e3] can reference slot "1000" without containing its spelling.
  const literal = '%' + String(fromId).replace(/[!%_]/g, '!$&') + '%'
  const encoded = table === 'proxies' ? '%[%' : '%\\%'
  return {
    singleSql: `UPDATE ${table} SET ${column} = ${param(1)} WHERE ${column} = ${param(2)}`,
    singleArgs: [single(toId), single(fromId)],
    selectSql: `SELECT id, ${column} AS value FROM ${table}
      WHERE ${column} <> ${param(1)} AND (${column} LIKE ${param(2)} ESCAPE '!' OR ${column} LIKE ${param(3)} ESCAPE '!')
      ORDER BY id${postgres ? ' FOR UPDATE' : ''}`,
    selectArgs: [single(toId), literal, encoded],
  }
}

function* changedBatches(table, rows, fromId, toId) {
  const { read, write } = lists[table]
  let values = []
  for (const row of rows) {
    let ids
    try {
      ids = read(row.value)
    } catch {
      continue
    }
    if (!Array.isArray(ids) || !ids.includes(fromId)) continue
    values.push(row.id, write(ids.map((id) => (id === fromId ? toId : id))))
    if (values.length === 256) {
      yield values
      values = []
    }
  }
  if (values.length) yield values
}

function batchUpdate(table, values, postgres) {
  const column = lists[table].column
  const pairs = Array.from({ length: values.length / 2 }, (_, i) =>
    postgres ? `($${i * 2 + 1}, $${i * 2 + 2})` : '(?, ?)',
  )
  return `UPDATE ${table} SET ${column} = patch.column2 FROM (VALUES ${pairs.join(', ')}) AS patch
    WHERE ${table}.id = patch.column1`
}

// Both variants run inside the caller's reference transaction.
export function retargetBindingList(db, table, fromId, toId) {
  const postgres = db.engine === 'postgres'
  const { singleSql, singleArgs, selectSql, selectArgs } = statements(table, fromId, toId, postgres)
  db.prepare(singleSql).run(...singleArgs)
  const rows = db.prepare(selectSql).all(...selectArgs)
  for (const values of changedBatches(table, rows, fromId, toId)) {
    db.prepare(batchUpdate(table, values, postgres)).run(...values)
  }
}

export async function retargetBindingListPg(client, table, fromId, toId) {
  const { singleSql, singleArgs, selectSql, selectArgs } = statements(table, fromId, toId, true)
  let changed = (await client.query(singleSql, singleArgs)).rowCount
  const { rows } = await client.query(selectSql, selectArgs)
  for (const values of changedBatches(table, rows, fromId, toId)) {
    changed += (await client.query(batchUpdate(table, values, true), values)).rowCount
  }
  return changed
}
