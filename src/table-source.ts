/**
 * `tableSource`: a privacy source for one table, the common case (RFC §3).
 *
 * - **Export** reads the matching rows through the ORM (tenant scope, row-level security, the
 *   model's hidden and secret columns left out), in key order, in pages, up to `maxRows` (more
 *   fails the export rather than cutting it short).
 * - **Erasure** runs one direct `DELETE` or `UPDATE` (no model events: an activity log listening
 *   to `*.updated` must not store the erased values as the "before" side), with the tenant named
 *   explicitly and set for the transaction (RLS). Idempotent: a second run changes nothing.
 * - **Retention** deletes rows older than `days` by a time column, for every user.
 *
 * Column names are checked when the source is defined; the values `match` returns are checked on
 * every call and always bound as parameters.
 *
 * @module
 */
import { currentTenant, type SqlFragment, sql } from '@strutvane/framework/database'
import { type PlainData, toPlainData } from './json.ts'
import {
  type ModelRow,
  type RowModel,
  rowModel,
  runStatement,
  tenantColumnOf,
  tenantCondition,
} from './orm.ts'
import { IDENTIFIER } from './settings.ts'
import {
  definePrivacySource,
  type PrivacySource,
  type PrivacySubject,
  type RetentionRule,
} from './source.ts'

/** Rows read per query while exporting. */
const PAGE = 500

/** A value a column may be matched against or set to. */
export type ColumnValue = string | number | boolean | null

/**
 * What erasure does to the table's matching rows.
 *
 * @example
 * const erase: TableErase = { strategy: 'anonymise', set: { body: '', author_id: '[erased]' } }
 */
export type TableErase =
  | { readonly strategy: 'delete' }
  | { readonly strategy: 'anonymise'; readonly set: Readonly<Record<string, ColumnValue>> }
  | { readonly strategy: 'pseudonymise'; readonly columns: readonly string[] }
  | { readonly strategy: 'retain'; readonly reason: string }

/**
 * A retention rule by a time column.
 *
 * @example
 * const retention: TableRetention = { column: 'posted_at', days: 730, unit: 'ms' }
 */
export interface TableRetention {
  readonly column: string
  readonly days: number
  /** How the column stores time: epoch milliseconds, epoch seconds, or a date/timestamp column. */
  readonly unit: 'ms' | 'seconds' | 'date'
}

/**
 * Options for {@link tableSource}.
 *
 * @example
 * tableSource({ name: 'comments', table: 'comments', match: (u) => ({ author_type: 'user', author_id: u.id }), erase: { strategy: 'anonymise', set: { body: '' } } })
 */
export interface TableSourceOptions {
  readonly name: string
  readonly description?: string
  readonly table: string
  readonly scope?: 'tenant' | 'global'
  readonly order?: number
  /** The key column, for order and paging (default `id`). */
  readonly key?: string
  /** The columns that identify the subject's rows: equality on each (1 to 8 columns). */
  match(subject: PrivacySubject): Readonly<Record<string, string | number>>
  /** The exported columns (default: everything the model serialises). */
  readonly columns?: readonly string[]
  /** The most rows one export takes (default 10,000; more fails the export). */
  readonly maxRows?: number
  readonly erase: TableErase
  readonly retention?: TableRetention
}

/**
 * A table holds more of the subject's rows than `maxRows`.
 *
 * @example
 * throw new ExportTooLargeError('comments')
 */
export class ExportTooLargeError extends Error {
  override readonly name = 'ExportTooLargeError'
  /** A stable code for reports and logs. */
  readonly code = 'export_too_large'
}

/**
 * A privacy source over one table (see the module docs).
 *
 * @throws TypeError on a bad table, key or column name, an empty `set`/`columns`, or a bad limit.
 * @example
 * registry.register(tableSource({ name: 'profile', table: 'users', scope: 'global', order: 1000, match: (u) => ({ id: u.id }), erase: { strategy: 'delete' } }))
 */
export function tableSource(options: TableSourceOptions): PrivacySource {
  const where = `Table source "${String(options.name)}"`
  const table = identifier(options.table, `${where}: table`)
  const key = identifier(options.key ?? 'id', `${where}: key`)
  const columns = options.columns?.map((column) => identifier(column, `${where}: columns`))
  if (columns !== undefined && columns.length === 0)
    throw new TypeError(`${where}: columns must list at least one column, or be left out.`)
  const maxRows = options.maxRows ?? 10_000
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 1_000_000)
    throw new TypeError(`${where}: maxRows must be a whole number from 1 to 1000000.`)
  if (typeof options.match !== 'function')
    throw new TypeError(
      `${where} needs match(subject), returning the columns that identify the subject's rows.`,
    )
  const scope = options.scope ?? 'tenant'
  let model: RowModel | undefined
  const modelOf = (tenant: string | undefined): RowModel => {
    model ??= rowModel(table)
    const column = tenantColumnOf(model)
    // A global source runs outside any tenant: on a tenant table it would see nothing (or fail).
    if (scope === 'global' && column !== undefined)
      throw new TypeError(`${where}: ${table} has a tenant column, so its scope must be 'tenant'.`)
    // A tenant source running in a tenant over a table without a tenant column would reach
    // every tenant's rows (a team admin erasing a global profile): refused, fail closed.
    if (scope === 'tenant' && tenant !== undefined && column === undefined)
      throw new TypeError(
        `${where}: ${table} has no tenant column, so it holds data of every tenant: give the source scope: 'global'.`,
      )
    return model
  }
  const conditions = (subject: PrivacySubject): Readonly<Record<string, string | number>> =>
    checkMatch(options.match(subject), where)

  const erase = options.erase
  const statement = eraseStatement(erase, where)
  return definePrivacySource({
    name: options.name,
    ...(options.description === undefined ? {} : { description: options.description }),
    scope,
    ...(options.order === undefined ? {} : { order: options.order }),
    async collect(subject, ctx) {
      const target = modelOf(currentTenant())
      const match = conditions(subject)
      const out: PlainData[] = []
      let budget = ctx.maxBytes
      let after: unknown
      for (;;) {
        ctx.signal.throwIfAborted()
        let query = target.query()
        for (const [column, value] of Object.entries(match)) query = query.where(column, value)
        if (after !== undefined) query = query.where(key, '>', after)
        const rows = await query.orderBy(key, 'asc').limit(PAGE).get()
        for (const row of rows) {
          if (out.length >= maxRows)
            throw new ExportTooLargeError(
              `${table} holds more than ${maxRows} rows for one subject`,
            )
          const item = project(row, columns)
          // Measured row by row: a huge table fails early instead of filling the worker's memory.
          budget -= Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
          if (budget < 0) throw new ExportTooLargeError(`${table} is larger than the export may be`)
          out.push(item)
        }
        if (rows.length < PAGE) return out
        after = rows.at(-1)?.[key]
      }
    },
    erase:
      erase.strategy === 'retain'
        ? { strategy: 'retain', reason: erase.reason }
        : {
            strategy: erase.strategy,
            async run(subject) {
              const active = scope === 'global' ? undefined : currentTenant()
              const target = modelOf(active)
              const tenant = tenantCondition(target, active)
              const match = conditions(subject)
              const filter = sql.join(
                Object.entries(match).map(([column, value]) => sql`${sql.id(column)} = ${value}`),
                ' AND ',
              )
              const result = await runStatement(
                target,
                `privacy: erase ${options.name} (${erase.strategy})`,
                statement(target, subject, sql`${tenant.where}${filter}`),
                tenant.options,
              )
              return result.rowsAffected
            },
          },
    ...(options.retention === undefined
      ? {}
      : { retention: retentionRule(options.retention, where, modelOf, scope, options.name) }),
  })
}

/** The statement builder for an erase strategy (checked once, at definition). */
function eraseStatement(
  erase: TableErase,
  where: string,
): (model: RowModel, subject: PrivacySubject, filter: SqlFragment) => SqlFragment {
  switch (erase.strategy) {
    case 'retain':
      return () => sql``
    case 'delete':
      return (model, _subject, filter) => sql`DELETE FROM ${sql.id(model.table)} WHERE ${filter}`
    case 'anonymise': {
      const set = Object.entries(erase.set ?? {})
      if (set.length === 0)
        throw new TypeError(
          `${where}: anonymise needs set: { column: value }, with at least one column.`,
        )
      for (const [column, value] of set) {
        identifier(column, `${where}: erase.set`)
        if (!isColumnValue(value))
          throw new TypeError(
            `${where}: erase.set.${column} must be a string, number, boolean or null.`,
          )
      }
      return (model, _subject, filter) =>
        sql`UPDATE ${sql.id(model.table)} SET ${sql.join(
          set.map(([column, value]) => sql`${sql.id(column)} = ${value}`),
          ', ',
        )} WHERE ${filter}`
    }
    case 'pseudonymise': {
      const columns = (erase.columns ?? []).map((column) =>
        identifier(column, `${where}: erase.columns`),
      )
      if (columns.length === 0)
        throw new TypeError(
          `${where}: pseudonymise needs columns: ['author_id', …], set to the subject's pseudonym.`,
        )
      return (model, subject, filter) =>
        sql`UPDATE ${sql.id(model.table)} SET ${sql.join(
          columns.map((column) => sql`${sql.id(column)} = ${subject.ref}`),
          ', ',
        )} WHERE ${filter}`
    }
    default:
      throw new TypeError(
        `${where}: erase.strategy must be delete, anonymise, pseudonymise or retain.`,
      )
  }
}

function retentionRule(
  retention: TableRetention,
  where: string,
  modelOf: (tenant: string | undefined) => RowModel,
  scope: 'tenant' | 'global',
  name: string,
): RetentionRule {
  const column = identifier(retention.column, `${where}: retention.column`)
  if (retention.unit !== 'ms' && retention.unit !== 'seconds' && retention.unit !== 'date')
    throw new TypeError(`${where}: retention.unit must be ms, seconds or date.`)
  const unit = retention.unit
  return {
    days: retention.days,
    async prune(cutoff, ctx) {
      const active = scope === 'global' ? undefined : ctx.tenantId
      const target = modelOf(active)
      const tenant = tenantCondition(target, active)
      const bound =
        unit === 'ms' ? cutoff : unit === 'seconds' ? Math.floor(cutoff / 1000) : new Date(cutoff)
      const result = await runStatement(
        target,
        `privacy: retention of ${name}`,
        sql`DELETE FROM ${sql.id(target.table)} WHERE ${tenant.where}${sql.id(column)} < ${bound}`,
        tenant.options,
      )
      return result.rowsAffected
    },
  }
}

function project(row: ModelRow, columns: readonly string[] | undefined): PlainData {
  const json = toPlainData(typeof row.toJSON === 'function' ? row.toJSON() : { ...row })
  if (columns === undefined || typeof json !== 'object' || json === null || Array.isArray(json))
    return json
  const record = json as Readonly<Record<string, PlainData>>
  const out = Object.create(null) as Record<string, PlainData>
  for (const column of columns)
    if (Object.hasOwn(record, column)) out[column] = record[column] ?? null
  return out
}

function checkMatch(value: unknown, where: string): Readonly<Record<string, string | number>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(`${where}: match(subject) must return { column: value }.`)
  const entries = Object.entries(value)
  if (entries.length === 0 || entries.length > 8)
    throw new TypeError(`${where}: match(subject) must name 1 to 8 columns.`)
  for (const [column, item] of entries) {
    identifier(column, `${where}: match`)
    // A subject's rows are never "where the column is null" or a non-scalar: fail closed.
    if (
      !(typeof item === 'string' && item.length > 0 && item.length <= 256) &&
      !(typeof item === 'number' && Number.isFinite(item))
    )
      throw new TypeError(
        `${where}: match(subject).${column} must be a non-empty string or a number.`,
      )
  }
  return value as Readonly<Record<string, string | number>>
}

function isColumnValue(value: unknown): value is ColumnValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function identifier(value: unknown, where: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value))
    throw new TypeError(
      `${where}: "${String(value).slice(0, 64)}" is not a table or column name (lowercase, digits, _).`,
    )
  return value
}
