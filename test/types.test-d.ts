/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { PrivacyProblem, type PrivacyProblemCode } from '../src/errors.ts'
import type { RequestView } from '../src/service.ts'
import { definePrivacySource, type PrivacySubject } from '../src/source.ts'
import type { RequestKind, RequestStatus } from '../src/store.ts'
import { tableSource } from '../src/table-source.ts'

describe('public types', () => {
  it('kinds, statuses and codes are closed unions', () => {
    expectTypeOf<RequestKind>().toEqualTypeOf<'export' | 'erasure'>()
    // @ts-expect-error: not a status
    const status: RequestStatus = 'done'
    expectTypeOf(status).not.toBeAny()
    // @ts-expect-error: not a problem code
    const bad = new PrivacyProblem('privacy_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<PrivacyProblemCode>()
  })

  it('a source must say what erasure does', () => {
    // @ts-expect-error: no erase rule
    definePrivacySource({ name: 'x', collect: () => [] })
    // @ts-expect-error: retain needs a reason
    definePrivacySource({ name: 'x', collect: () => [], erase: { strategy: 'retain' } })
    // @ts-expect-error: delete needs run
    definePrivacySource({ name: 'x', collect: () => [], erase: { strategy: 'delete' } })
    definePrivacySource({
      name: 'x',
      collect: () => [],
      // @ts-expect-error: unknown strategy
      erase: { strategy: 'shred', run: async () => 0 },
    })
    definePrivacySource({
      name: 'x',
      collect: () => [],
      erase: { strategy: 'delete', run: async () => undefined },
    })
  })

  it('table sources match on columns and set plain values', () => {
    tableSource({
      name: 'x',
      table: 't',
      // @ts-expect-error: match values are strings or numbers
      match: (user: PrivacySubject) => ({ user_id: [user.id] }),
      erase: { strategy: 'delete' },
    })
    tableSource({
      name: 'x',
      table: 't',
      match: (user) => ({ user_id: user.id }),
      // @ts-expect-error: anonymise values are scalars
      erase: { strategy: 'anonymise', set: { body: { nested: true } } },
    })
  })

  it('views are read-only', () => {
    const view = {} as RequestView
    // @ts-expect-error: readonly
    view.status = 'completed'
  })
})
