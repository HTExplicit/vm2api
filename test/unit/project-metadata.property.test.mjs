import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import fc from 'fast-check'
import { PlatformAdapter, platformIdentityObservation } from '../../src/lib/openai-api/platform-adapter.mjs'

const observation = (path, data, header) => platformIdentityObservation('https://metadata.invalid' + path, data, header)
const wrap = (rows, boxed) => (boxed ? { data: rows } : rows)
const id = fc.integer({ min: 0, max: 9999 })
const label = fc.string({ maxLength: 18 }).map((value) => 'name-' + value.trim())
const marker = fc.constantFrom(true, false, 1, 'true', null, undefined)

test('fork ff6aa40a26 preserves only literal default markers and public project metadata', () => {
  fc.assert(
    fc.property(id, label, marker, fc.boolean(), (n, name, flag, boxed) => {
      const row = Object.freeze({ id: 'proj_' + n, name, is_default: flag, private_note: 'discard' })
      const payload = wrap([row, { ...row, name: 'duplicate', is_default: !flag }], boxed)
      const result = observation('/organizations/org-a/projects', payload)
      assert.deepEqual(result.projects, [
        {
          id: row.id,
          name,
          ...(flag === true && { is_default: true }),
          organizationId: 'org-a',
        },
      ])
      assert.equal(result.organizationId, 'org-a')
    }),
    { seed: 1250431, numRuns: 160, examples: [[0, 'renamed', true, true]] },
  )
})

test('fork a825ce53bc preserves nested owners, titles and initial flags without inventing a selected organization', () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(id, { minLength: 1, maxLength: 14 }),
      fc.boolean(),
      fc.boolean(),
      marker,
      (ids, outer, inner, flag) => {
        const orgs = ids.map((n) => ({
          id: 'org-' + n,
          title: 'team-' + n,
          name: 'internal',
          projects: wrap([{ id: 'proj_' + n, title: 'title-' + n, name: 'other', is_initial: flag, extra: 7 }], inner),
        }))
        orgs.push({ id: 'org-empty', projects: wrap([], inner) }, { id: 'org-unseen' })
        const result = observation('/onboarding', { user: { orgs: wrap(orgs, outer) } })
        assert.equal(result.organizationId, null)
        assert.deepEqual(result.projectOrganizationIds, [...ids.map((n) => 'org-' + n), 'org-empty'])
        assert.deepEqual(
          result.organizations.slice(0, ids.length),
          ids.map((n) => ({ id: 'org-' + n, name: 'team-' + n })),
        )
        assert.deepEqual(
          result.projects,
          ids.map((n) => ({
            id: 'proj_' + n,
            name: 'title-' + n,
            ...(flag === true && { is_initial: true }),
            organizationId: 'org-' + n,
          })),
        )
        const unrelated = observation('/projects/proj_0/permissions', [{ id: 'proj_0' }], 'org-0')
        assert.deepEqual(unrelated.projectOrganizationIds, [])
        assert.deepEqual(unrelated.projects, [])
      },
    ),
    { seed: 1250432, numRuns: 140, examples: [[[0], true, true, true]] },
  )
})

function group(n, name, own) {
  const first = Object.freeze({ id: 'proj_common', name, ...(own && { is_initial: true }) })
  return Object.freeze({ id: 'org-' + n, projects: Object.freeze([first, { ...first, name: 'duplicate' }]) })
}
const view = (n, name, own) => ({
  id: 'proj_common',
  name,
  ...(own && { is_initial: true }),
  organizationId: 'org-' + n,
})

test('repeated local project IDs retain one independent first occurrence per organization', () => {
  fc.assert(
    fc.property(fc.uniqueArray(id, { minLength: 2, maxLength: 20 }), fc.boolean(), (ids, boxed) => {
      const rows = ids.map((n, i) => group(n, 'p-' + n, i % 2 === 0))
      const result = observation('/onboarding', { orgs: wrap([...rows, ...rows.toReversed()], boxed) })
      assert.deepEqual(
        result.projects,
        ids.map((n, i) => view(n, 'p-' + n, i % 2 === 0)),
      )
      assert.deepEqual(
        result.projectOrganizationIds,
        rows.map((row) => row.id),
      )
    }),
    { seed: 1250433, numRuns: 180, examples: [[[0, 1], false]] },
  )
})

// A local response object exercises only metadata ingestion. No browser or connection is opened.
function observe(adapter, payload, path = '/onboarding') {
  return adapter.observe({
    url: () => 'https://api.openai.com/v1/dashboard' + path,
    ok: () => true,
    headers: () => ({ 'content-type': 'application/json' }),
    request: () => ({ method: () => 'GET', headers: () => ({}) }),
    json: async () => payload,
  })
}

test('an observation for another owner cannot move a project or inherit its earlier flags', async () => {
  await fc.assert(
    fc.asyncProperty(label, label, fc.boolean(), async (first, last, marked) => {
      const adapter = new PlatformAdapter({ page: new EventEmitter(), email: 'test@example.invalid' })
      try {
        await observe(adapter, { orgs: [group(1, first, marked)] })
        const prior = adapter.identity.projects[0]
        await observe(adapter, { orgs: [group(2, 'other', !marked)] })
        assert.deepEqual(prior, view(1, first, marked))
        await observe(adapter, { orgs: [group(1, last, false)] })
        assert.equal(adapter.identity.projects[0], prior)
        assert.deepEqual(adapter.identity.projects, [view(1, last, marked), view(2, 'other', !marked)])
        assert.deepEqual([...adapter.projectLists], ['org-1', 'org-2'])
      } finally {
        adapter.dispose()
      }
    }),
    { seed: 1250434, numRuns: 80, examples: [['a', 'b', true]] },
  )
})

test('a bulk update reads existing metadata IDs a bounded number of times per row', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 12, max: 96 }), async (count) => {
      const adapter = new PlatformAdapter({ page: new EventEmitter(), email: 'test@example.invalid' })
      try {
        let reads = 0
        adapter.identity.organizations = Array.from(
          { length: count },
          (_, n) =>
            new Proxy(
              { id: 'org-' + n },
              {
                get(target, key) {
                  if (key === 'id') reads++
                  return target[key]
                },
              },
            ),
        )
        const orgs = Array.from({ length: count }, (_, n) => ({ id: 'org-' + n, name: 'team-' + n }))
        await observe(adapter, { orgs: orgs.toReversed() })
        assert.ok(reads <= count * 3, `${reads} existing ID reads for ${count} rows`)
        assert.deepEqual(adapter.identity.organizations, orgs)
      } finally {
        adapter.dispose()
      }
    }),
    { seed: 1250435, numRuns: 40, examples: [[12]] },
  )
})

test('consuming the first owner leaves every later owner reachable, including the unscoped one', async () => {
  const owners = fc.uniqueArray(id, { minLength: 2, maxLength: 10 })
  await fc.assert(
    fc.asyncProperty(owners, fc.boolean(), fc.boolean(), async (ids, reversed, boxed) => {
      const adapter = new PlatformAdapter({ page: new EventEmitter(), email: 'test@example.invalid' })
      const fresh = ids.map((n) => view(n, 'new-' + n, false))
      const unscoped = { id: 'proj_common', name: 'outside', organizationId: null }
      const before = (reversed ? fresh.toReversed() : fresh).slice(0, -1).map((row) => ({ ...row, name: 'old' }))
      const duplicate = { ...before[0], name: 'leave-me' }
      const originals = [before[0], duplicate, ...before.slice(1), { ...unscoped, name: 'old' }]
      adapter.identity.projects = originals.slice()
      try {
        const orgs = ids.map((n) => group(n, 'new-' + n, false))
        const payload = { orgs: wrap(orgs, boxed), projects: wrap([unscoped], !boxed) }
        await observe(adapter, payload, '/organizations/projects')
        const ordered = reversed ? fresh.toReversed() : fresh
        assert.deepEqual(adapter.identity.projects, [
          ordered[0],
          { ...ordered[0], name: 'leave-me' },
          ...ordered.slice(1, -1),
          unscoped,
          ordered.at(-1),
        ])
        originals.forEach((value, i) => assert.equal(adapter.identity.projects[i], value))
      } finally {
        adapter.dispose()
      }
    }),
    {
      seed: 1250457,
      numRuns: 120,
      examples: [
        [[0, 1, 2], false, false],
        [[0, 1, 2], true, true],
      ],
    },
  )
})
