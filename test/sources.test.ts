/**
 * The source registry and `tableSource`: definitions that don't say what erasure does are
 * refused, duplicate names are refused, every erase strategy on a real table (SQLite and PGlite),
 * retention by every time unit, and the plain-data rules (fuzzed with fast-check).
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { SourceDataError, toPlainData } from '../src/json.ts'
import { definePrivacySource, PrivacyRegistry } from '../src/source.ts'
import { tableSource } from '../src/table-source.ts'
import { type EngineName, HOUR, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const subject = { type: 'user', id: '1', ref: 'p1_test' }

describe('definePrivacySource', () => {
  it('requires a name, collect and an erase rule', () => {
    const ok = definePrivacySource({
      name: 'x',
      collect: () => [],
      erase: { strategy: 'retain', reason: 'tax law' },
    })
    expect(ok).toMatchObject({ scope: 'tenant', order: 100, description: '' })
    const bad: [string, unknown][] = [
      ['name', { name: 'Bad Name', collect: () => [], erase: { strategy: 'retain', reason: 'r' } }],
      ['collect', { name: 'x', erase: { strategy: 'retain', reason: 'r' } }],
      ['erasure', { name: 'x', collect: () => [] }],
      ['strategy', { name: 'x', collect: () => [], erase: { strategy: 'shred', run: () => 0 } }],
      ['strategy', { name: 'x', collect: () => [], erase: { strategy: 'delete' } }],
      ['reason', { name: 'x', collect: () => [], erase: { strategy: 'retain', reason: ' ' } }],
      [
        'scope',
        { name: 'x', collect: () => [], erase: { strategy: 'retain', reason: 'r' }, scope: 'all' },
      ],
      [
        'order',
        { name: 'x', collect: () => [], erase: { strategy: 'retain', reason: 'r' }, order: 1.5 },
      ],
      [
        'description',
        {
          name: 'x',
          collect: () => [],
          erase: { strategy: 'retain', reason: 'r' },
          description: 'x'.repeat(501),
        },
      ],
      [
        'retention',
        {
          name: 'x',
          collect: () => [],
          erase: { strategy: 'retain', reason: 'r' },
          retention: { days: 0, prune: () => 0 },
        },
      ],
    ]
    for (const [what, definition] of bad)
      expect(() => definePrivacySource(definition as never), what).toThrow(TypeError)
  })

  it('refuses duplicate names and lists in erasure order', () => {
    const registry = new PrivacyRegistry()
    const make = (name: string, order?: number) =>
      definePrivacySource({
        name,
        collect: () => [],
        erase: { strategy: 'retain', reason: 'r' },
        ...(order === undefined ? {} : { order }),
      })
    registry.register(make('b'), make('a'), make('last', 1000), make('first', -5))
    expect(registry.list().map((source) => source.name)).toEqual(['first', 'a', 'b', 'last'])
    expect(() => registry.register(make('a'))).toThrow(/already registered/)
    expect(registry.has('a')).toBe(true)
  })
})

describe('tableSource: definition checks', () => {
  it('refuses bad names, empty sets and bad limits', () => {
    const base = { name: 'n', table: 'notes', match: () => ({ user_id: '1' }) }
    for (const options of [
      { ...base, table: 'notes; drop table users', erase: { strategy: 'delete' } },
      { ...base, key: 'id"', erase: { strategy: 'delete' } },
      { ...base, columns: [], erase: { strategy: 'delete' } },
      { ...base, columns: ['Text'], erase: { strategy: 'delete' } },
      { ...base, maxRows: 0, erase: { strategy: 'delete' } },
      { ...base, erase: { strategy: 'anonymise', set: {} } },
      { ...base, erase: { strategy: 'anonymise', set: { text: { $ne: 1 } } } },
      { ...base, erase: { strategy: 'pseudonymise', columns: [] } },
      { ...base, erase: { strategy: 'burn' } },
      {
        ...base,
        erase: { strategy: 'delete' },
        retention: { column: 'x', days: 1, unit: 'weeks' },
      },
      { ...base, match: 'user_id', erase: { strategy: 'delete' } },
    ])
      expect(() => tableSource(options as never)).toThrow(TypeError)
  })
})

async function rowsOf(fx: PrivacyApp, table: string) {
  return (await fx.rows(table)).map((row) => ({ ...row }))
}

for (const engine of ['sqlite', 'pglite'] as const satisfies readonly EngineName[]) {
  describe(`tableSource on ${engine}`, () => {
    it('collects only matching rows, projected, and refuses bad match values at run time', async () => {
      const fx = await privacyApp({ engine })
      await seed(fx)
      const notes = tableSource({
        name: 'notes',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        columns: ['text'],
        erase: { strategy: 'delete' },
      })
      const ctx = {
        requestId: '1',
        kind: 'export' as const,
        tenantId: undefined,
        signal: new AbortController().signal,
        now: 0,
        maxBytes: 100_000_000,
      }
      expect(await fx.inApp(async () => notes.collect(subject, ctx))).toEqual([
        { text: 'Ada private note' },
      ])
      for (const value of ['', null, { x: 1 }, Number.NaN, 'x'.repeat(300)]) {
        const odd = tableSource({
          name: 'odd',
          table: 'notes',
          match: () => ({ user_id: value as never }),
          erase: { strategy: 'delete' },
        })
        await expect(fx.inApp(async () => odd.collect(subject, ctx))).rejects.toThrow(TypeError)
      }
      const none = tableSource({
        name: 'none',
        table: 'notes',
        match: () => ({}),
        erase: { strategy: 'delete' },
      })
      await expect(fx.inApp(async () => none.collect(subject, ctx))).rejects.toThrow(
        /1 to 8 columns/,
      )
    })

    it('pages through many rows in key order', async () => {
      const fx = await privacyApp({ engine })
      for (let i = 0; i < 1_203; i += 1)
        await fx.create('notes', { user_id: '1', text: `n${i}`, written_ms: i })
      const notes = tableSource({
        name: 'notes',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        columns: ['written_ms'],
        erase: { strategy: 'delete' },
      })
      const ctx = {
        requestId: '1',
        kind: 'export' as const,
        tenantId: undefined,
        signal: new AbortController().signal,
        now: 0,
        maxBytes: 100_000_000,
      }
      const rows = (await fx.inApp(async () => notes.collect(subject, ctx))) as {
        written_ms: number
      }[]
      expect(rows).toHaveLength(1_203)
      expect(rows.at(-1)?.written_ms).toBe(1_202)
    }, 60_000)

    it('anonymises, pseudonymises and deletes only the subject, idempotently', async () => {
      const fx = await privacyApp({ engine })
      await seed(fx)
      const ctx = {
        requestId: '1',
        kind: 'erasure' as const,
        tenantId: undefined,
        signal: new AbortController().signal,
        now: 0,
        maxBytes: 100_000_000,
      }
      const run = async (source: ReturnType<typeof tableSource>) => {
        const erase = source.erase
        if (erase.strategy === 'retain') throw new Error('retain')
        return fx.inApp(async () => erase.run(subject, ctx))
      }
      const anonymise = tableSource({
        name: 'a',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        erase: { strategy: 'anonymise', set: { text: '[erased]', written_ms: 0 } },
      })
      expect(await run(anonymise)).toBe(1)
      expect((await rowsOf(fx, 'notes')).map((row) => row['text'])).toEqual([
        '[erased]',
        'Bo private note',
      ])
      expect(await run(anonymise)).toBe(1)
      const pseudonymise = tableSource({
        name: 'p',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        erase: { strategy: 'pseudonymise', columns: ['user_id'] },
      })
      expect(await run(pseudonymise)).toBe(1)
      expect((await rowsOf(fx, 'notes')).map((row) => row['user_id'])).toEqual(['p1_test', '2'])
      expect(await run(pseudonymise)).toBe(0)
      await fx.create('notes', { user_id: '1', text: 'again', written_ms: 1 })
      const remove = tableSource({
        name: 'd',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        erase: { strategy: 'delete' },
      })
      expect(await run(remove)).toBe(1)
      expect(await run(remove)).toBe(0)
      expect((await rowsOf(fx, 'notes')).length).toBe(2)
      const retain = tableSource({
        name: 'r',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        erase: { strategy: 'retain', reason: 'kept by law' },
      })
      expect(retain.erase).toEqual({ strategy: 'retain', reason: 'kept by law' })
    })

    it('a value that looks like SQL is just a value', async () => {
      const fx = await privacyApp({ engine })
      await seed(fx)
      const ctx = {
        requestId: '1',
        kind: 'erasure' as const,
        tenantId: undefined,
        signal: new AbortController().signal,
        now: 0,
        maxBytes: 100_000_000,
      }
      const source = tableSource({
        name: 'x',
        table: 'notes',
        match: () => ({ user_id: "1' OR '1'='1" }),
        erase: { strategy: 'delete' },
      })
      const erase = source.erase
      if (erase.strategy === 'retain') throw new Error('retain')
      expect(await fx.inApp(async () => erase.run(subject, ctx))).toBe(0)
      expect((await rowsOf(fx, 'notes')).length).toBe(2)
    })

    it('prunes by retention in every time unit, and a global source refuses a tenant table', async () => {
      const fx = await privacyApp({ engine })
      const now = fx.clock.now()
      await fx.create('notes', { user_id: '1', text: 'old', written_ms: now - 40 * 24 * HOUR })
      await fx.create('notes', { user_id: '1', text: 'new', written_ms: now - HOUR })
      const counts = await fx.inApp(() => fx.service().prune(undefined))
      expect(counts.sources['notes']).toBe(1)
      expect((await rowsOf(fx, 'notes')).map((row) => row['text'])).toEqual(['new'])
      const seconds = tableSource({
        name: 's',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        erase: { strategy: 'delete' },
        retention: { column: 'written_ms', days: 1, unit: 'seconds' },
      })
      // written_ms read as seconds is far in the future: nothing is older than a day.
      expect(
        await fx.inApp(
          () =>
            seconds.retention?.prune(now - 24 * HOUR, { tenantId: undefined, now }) ??
            Promise.resolve(-1),
        ),
      ).toBe(0)
    })

    it('prunes by a date column', async () => {
      const fx = await privacyApp({ engine })
      const now = fx.clock.now()
      await fx.create('notes', {
        user_id: '1',
        text: 'old',
        written_ms: 0,
        written_at: new Date(now - 40 * 24 * HOUR),
      })
      await fx.create('notes', {
        user_id: '1',
        text: 'new',
        written_ms: 0,
        written_at: new Date(now - HOUR),
      })
      const byDate = tableSource({
        name: 'dated',
        table: 'notes',
        match: (s) => ({ user_id: s.id }),
        erase: { strategy: 'delete' },
        retention: { column: 'written_at', days: 30, unit: 'date' },
      })
      const pruned = await fx.inApp(
        () =>
          byDate.retention?.prune(now - 30 * 24 * HOUR, { tenantId: undefined, now }) ??
          Promise.resolve(-1),
      )
      expect(pruned).toBe(1)
      expect((await rowsOf(fx, 'notes')).map((row) => row['text'])).toEqual(['new'])
    })

    it('honours a config override, and null turns a rule off', async () => {
      const fx = await privacyApp({ engine, settings: { retention: { sources: { notes: null } } } })
      await fx.create('notes', { user_id: '1', text: 'old', written_ms: 0 })
      const counts = await fx.inApp(() => fx.service().prune(undefined))
      expect(counts.sources).toEqual({})
      expect((await rowsOf(fx, 'notes')).length).toBe(1)
    })
  })
}

describe('tableSource with tenancy', () => {
  it('a global source over a tenant table is refused when it runs', async () => {
    const fx = await privacyApp({ tenancy: true })
    const wrong = tableSource({
      name: 'w',
      table: 'notes',
      scope: 'global',
      match: (s) => ({ user_id: s.id }),
      erase: { strategy: 'delete' },
    })
    const ctx = {
      requestId: '1',
      kind: 'export' as const,
      tenantId: undefined,
      signal: new AbortController().signal,
      now: 0,
      maxBytes: 100_000_000,
    }
    await expect(fx.inApp(async () => wrong.collect(subject, ctx))).rejects.toThrow(
      /scope must be 'tenant'/,
    )
  })

  it('prunes only the named tenant', async () => {
    const fx = await privacyApp({ tenancy: true })
    const { TENANT_A, TENANT_B } = await import('./helpers/app.ts')
    await fx.create('notes', { user_id: '1', text: 'a', written_ms: 0 }, TENANT_A)
    await fx.create('notes', { user_id: '1', text: 'b', written_ms: 0 }, TENANT_B)
    await fx.inApp(() => fx.service().prune(TENANT_A), TENANT_A)
    expect((await rowsOf(fx, 'notes')).map((row) => row['text'])).toEqual(['b'])
  })
})

describe('toPlainData', () => {
  it('converts dates and bigints, drops undefined members, and refuses everything else', () => {
    expect(
      toPlainData({ at: new Date(0), id: 7n, skip: undefined, list: [1, 'a', null, true] }),
    ).toEqual({
      at: '1970-01-01T00:00:00.000Z',
      id: '7',
      list: [1, 'a', null, true],
    })
    const cycle: Record<string, unknown> = {}
    cycle['self'] = cycle
    let deep: unknown = 1
    for (let i = 0; i < 70; i += 1) deep = [deep]
    for (const bad of [
      () => 1,
      Symbol('x'),
      new Map(),
      Buffer.from('x'),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(Number.NaN),
      cycle,
      deep,
      [undefined],
    ])
      expect(() => toPlainData(bad), String(typeof bad)).toThrow(SourceDataError)
    // The same object twice (not a cycle) is fine.
    const shared = { a: 1 }
    expect(toPlainData([shared, shared])).toEqual([{ a: 1 }, { a: 1 }])
  })

  it('keeps __proto__ as data, never as a prototype', () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as unknown
    const copy = toPlainData(parsed) as Record<string, unknown>
    expect(Object.getPrototypeOf(copy)).toBeNull()
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(JSON.parse(JSON.stringify(copy))).toEqual({ ['__proto__']: { polluted: true }, a: 1 })
  })

  it('round-trips any JSON value (fuzzed)', async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const copy = toPlainData(value)
        expect(JSON.parse(JSON.stringify(copy))).toEqual(JSON.parse(JSON.stringify(value)))
      }),
      { numRuns: 300 },
    )
  })

  it('never throws anything but SourceDataError (fuzzed)', async () => {
    await fc.assert(
      fc.property(
        fc.anything({
          withMap: true,
          withSet: true,
          withBigInt: true,
          withDate: true,
          withTypedArray: true,
        }),
        (value) => {
          try {
            toPlainData(value)
          } catch (error) {
            expect(error).toBeInstanceOf(SourceDataError)
          }
        },
      ),
      { numRuns: 300 },
    )
  })
})
