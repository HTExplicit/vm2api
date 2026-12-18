import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import fc from 'fast-check'
import { PlatformAdapter, platformIdentityObservation } from '../../src/lib/openai-api/platform-adapter.mjs'

const prefix = 'https://api.openai.com/v1/dashboard'
const id = fc.integer({ min: 0, max: 30 })
const project = (n) => 'proj_' + n
const owner = (n) => 'org-' + n
const select = (n, org, name = 'old') => ({ id: project(n), organizationId: owner(org), name })
const adapter = () => new PlatformAdapter({ page: new EventEmitter(), email: 'fixture@example.invalid' })

function observe(instance, route, payload, header) {
  return instance.observe({
    url: () => prefix + route,
    ok: () => true,
    headers: () => ({ 'content-type': 'application/json' }),
    request: () => ({ method: () => 'GET', headers: () => ({ 'openai-organization': header }) }),
    json: async () => payload,
  })
}

test('one metadata GET parses its URL once and preserves the public projection', async () => {
  const URLClass = globalThis.URL
  const route = fc.constantFrom(
    '/me',
    '/profile?next=/projects',
    '/organizations/org-1/projects/',
    '/projects',
    '/orgs',
  )
  await fc.assert(
    fc.asyncProperty(route, id, fc.boolean(), async (path, n, hasHeader) => {
      const instance = adapter()
      const header = hasHeader ? ' org-2 ' : undefined
      const payload = {
        user: { email: ' invalid ' },
        profile: { email: ' First@example.invalid ' },
        email: 'second@example.invalid',
        orgs: [{ id: owner(n) }],
        projects: [{ id: project(n) }],
      }
      const expected = platformIdentityObservation(prefix + path, payload, header)
      let parsed = 0
      try {
        globalThis.URL = class extends URLClass {
          constructor(...args) {
            super(...args)
            if (this.href === prefix + path) parsed++
          }
        }
        await observe(instance, path, payload, header)
        assert.equal(parsed, 1)
        const { projectOrganizationIds, email, ...rest } = expected
        assert.deepEqual(instance.identity, { ...rest, email: email?.toLowerCase() || null })
        assert.deepEqual([...instance.projectLists], projectOrganizationIds)
      } finally {
        globalThis.URL = URLClass
        instance.dispose()
      }
    }),
    { seed: 1250451, numRuns: 60, examples: [['/me', 0, false]] },
  )
})

test('single metadata updates select the first live pair after reorder, replacement or duplication', async () => {
  const action = fc.constantFrom('reverse', 'replace', 'duplicate', 'drop', 'rename')
  await fc.assert(
    fc.asyncProperty(id, id, fc.array(action, { minLength: 1, maxLength: 12 }), async (n, org, actions) => {
      const instance = adapter()
      const path = '/organizations/' + owner(org) + '/projects'
      const patch = (name) => observe(instance, path, [{ id: project(n), name }])
      try {
        instance.identity.projects = [select(n, org + 1), select(n + 1, org)]
        await patch('first')
        for (const [index, edit] of actions.entries()) {
          const rows = instance.identity.projects
          if (edit === 'replace') instance.identity.projects = rows.map((row) => ({ ...row }))
          if (edit === 'reverse') rows.reverse()
          if (edit === 'duplicate') rows[0] = select(n, org)
          if (edit === 'drop') rows.splice(0, rows.length, select(n, org + 1))
          if (edit === 'rename') rows.at(-1).id = project(n + 1)
          const live = instance.identity.projects
          const refs = live.slice()
          const expected = structuredClone(live)
          const next = select(n, org, 'revision-' + index)
          const hit = expected.find((row) => row.id === next.id && row.organizationId === next.organizationId)
          if (hit) hit.name = next.name
          else expected.push(next)
          const detached = edit === 'replace' ? structuredClone(rows) : null
          await patch(next.name)
          assert.equal(instance.identity.projects, live)
          assert.deepEqual(live, expected)
          refs.forEach((value, i) => assert.equal(live[i], value))
          if (detached) assert.deepEqual(rows, detached)
        }
      } finally {
        instance.dispose()
      }
    }),
    { seed: 1250452, numRuns: 120, examples: [[0, 0, ['duplicate', 'reverse', 'replace', 'drop', 'rename']]] },
  )
})

test('a malformed stored ID cannot impersonate an owner and project pair in a batch', async () => {
  await fc.assert(
    fc.asyncProperty(id, id, fc.boolean(), async (n, org, existing) => {
      const instance = adapter()
      const lookalike = { id: owner(org) + ':' + project(n), organizationId: null, name: 'unrelated' }
      const original = { ...lookalike }
      try {
        const match = select(n, org)
        instance.identity.projects = existing ? [lookalike, match] : [lookalike]
        const rows = [select(n, org, 'one'), select(n + 1, org, 'two')]
        await observe(instance, '/projects', rows, owner(org))
        assert.deepEqual(lookalike, original)
        assert.deepEqual(instance.identity.projects, [original, ...rows])
        if (existing) assert.equal(instance.identity.projects[1], match)
      } finally {
        instance.dispose()
      }
    }),
    { seed: 1250453, numRuns: 80, examples: [[0, 0, false]] },
  )
})

test('a single update reads each local project ID at most once even when owners share it', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 8, max: 128 }), async (size) => {
      const instance = adapter()
      let reads = 0
      try {
        instance.identity.projects = Array.from(
          { length: size },
          (_, i) =>
            new Proxy(select(0, i), {
              get(row, key) {
                if (key === 'id') reads++
                return row[key]
              },
            }),
        )
        await observe(instance, '/projects', [{ id: project(0), title: 'selected' }], owner(size - 1))
        assert.ok(reads <= size, `${reads} ID reads for ${size} rows`)
        assert.deepEqual(
          instance.identity.projects,
          Array.from({ length: size }, (_, i) => select(0, i, i === size - 1 ? 'selected' : 'old')),
        )
      } finally {
        instance.dispose()
      }
    }),
    { seed: 1250454, numRuns: 50, examples: [[8]] },
  )
})
