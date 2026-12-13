/**
 * Turning what a source returns into plain JSON data, safely.
 *
 * A source is the app's (or a package's) own code, but its answer ends up in a file handed to a
 * person, so it is checked like input: plain objects, arrays, strings, finite numbers, booleans
 * and `null`; a `Date` becomes its ISO string and a `bigint` its decimal text (ids, epoch values);
 * an ORM row becomes what its `toJSON()` gives (hidden and secret columns left out). Anything else
 * (functions, symbols, class instances such as `Map` or `Buffer`, `NaN`, cycles, more than 64
 * levels) fails the export: silently dropping a value would hand someone an incomplete copy of
 * their data. Keys are copied onto null-prototype objects, so `__proto__` in data stays data.
 *
 * @module
 */

/** How deep a source's data may nest. */
export const MAX_DEPTH = 64

/**
 * A source returned something that is not plain data.
 *
 * @example
 * throw new SourceDataError('a function at data.0.callback')
 */
export class SourceDataError extends Error {
  override readonly name = 'SourceDataError'
  /** A stable code for reports and logs. */
  readonly code = 'source_invalid_data'
}

/**
 * Plain JSON data, as {@link toPlainData} returns it.
 *
 * @example
 * const value: PlainData = { name: 'Ada', tags: ['a'] }
 */
export type PlainData =
  | null
  | boolean
  | number
  | string
  | readonly PlainData[]
  | { readonly [key: string]: PlainData }

/**
 * A plain-data copy of `value` (see the module docs).
 *
 * @throws SourceDataError naming where the offending value is (a path of keys, never a value).
 * @example
 * toPlainData({ at: new Date(0), id: 7n }) // { at: '1970-01-01T00:00:00.000Z', id: '7' }
 */
export function toPlainData(value: unknown): PlainData {
  return copy(value, 'data', 0, new Set())
}

function copy(value: unknown, where: string, depth: number, seen: Set<object>): PlainData {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new SourceDataError(`a non-finite number at ${where}`)
    return value
  }
  if (typeof value === 'bigint') return value.toString()
  if (value === undefined) throw new SourceDataError(`undefined at ${where}`)
  if (typeof value !== 'object') throw new SourceDataError(`a ${typeof value} at ${where}`)
  if (depth >= MAX_DEPTH) throw new SourceDataError(`more than ${MAX_DEPTH} levels at ${where}`)
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new SourceDataError(`an invalid date at ${where}`)
    return value.toISOString()
  }
  if (seen.has(value)) throw new SourceDataError(`a cycle at ${where}`)
  seen.add(value)
  try {
    if (Array.isArray(value))
      return value.map((item, index) => copy(item, `${where}.${index}`, depth + 1, seen))
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      const json = (value as { readonly toJSON?: unknown }).toJSON
      // ORM rows serialise themselves (hidden and secret columns left out); other classes don't.
      if (typeof json === 'function' && isModelLike(value))
        return copy(json.call(value), where, depth + 1, seen)
      throw new SourceDataError(`a class instance at ${where}`)
    }
    const out = Object.create(null) as Record<string, PlainData>
    for (const key of Object.keys(value)) {
      const item = (value as Readonly<Record<string, unknown>>)[key]
      // `undefined` members are left out, as JSON.stringify does: an optional field not set.
      if (item === undefined) continue
      out[key] = copy(item, `${where}.${key.slice(0, 64)}`, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** An ORM model instance: it has `save()` and `toJSON()`. */
function isModelLike(value: object): boolean {
  return typeof (value as { readonly save?: unknown }).save === 'function'
}

/**
 * The UTF-8 size of `text` in bytes.
 *
 * @example
 * byteLength('é') // 2
 */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}
