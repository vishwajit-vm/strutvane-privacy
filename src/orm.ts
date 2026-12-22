/**
 * The one bridge from the framework's ORM to the narrow shapes this package uses, plus the
 * helper for the package's few direct statements.
 *
 * **Why a bridge?** `Model(table)` is typed against the app's generated `TableRegistry`, which a
 * package can't see (and must not augment). So the package calls `Model` through this one
 * audited cast and describes only the members it calls. At runtime it is the real ORM: tenant
 * scope, row-level security on PostgreSQL, casts, hidden and secret columns, the connection of
 * the current app.
 *
 * **Why direct statements at all?** The ORM on 0.4.2 has no bulk update or delete (RFC §11 gap
 * 5), and ORM writes fire model events: an erasure done through `save()` would hand the erased
 * values to every listener (an activity log stores them as the "before" side). So claims,
 * erasure and pruning run `UPDATE` / `DELETE` statements built with the framework's `sql` tag
 * (identifiers through `sql.id`, values bound) and marked with `unsafeRaw` and a reason. Each one
 * names its tenant explicitly and runs with the tenant set for the transaction, so PostgreSQL's
 * row-level security sees it (ADR-0007): see {@link tenantCondition}.
 *
 * @module
 */
import {
  type Connection,
  Model,
  type QueryResult,
  type SqlFragment,
  sql,
  unsafeRaw,
} from '@strutvane/framework/database'

/** A row as a model instance: its columns as properties, plus `save()` and `toJSON()`. */
export interface ModelRow {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  /** The row as the model serialises it: hidden and secret columns are left out. */
  toJSON?(): unknown
}

/**
 * The query-builder members this package uses.
 *
 * @example
 * await Requests.query().where('user_id', '7').orderBy('id', 'desc').limit(50).get()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: '<' | '<=' | '>' | '>=' | '=' | '!=', value: unknown): RowQuery
  whereIn(column: string, values: readonly unknown[]): RowQuery
  whereNull(column: string): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  get(): Promise<ModelRow[]>
  first(): Promise<ModelRow | undefined>
}

/**
 * The model-class members this package uses.
 *
 * @example
 * await Requests.forceCreate({ kind: 'export' })
 */
export interface RowModel {
  readonly table: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<ModelRow>
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** The connection the model uses right now (the current app's). */
  connection(): Connection
  /** The table's facts from the app's schema snapshot (its columns; `tenant` marks the tenant column). */
  info(): { readonly columns: ReadonlyMap<string, { readonly tenant?: true }> }
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => RowModel

/**
 * A model class for `table` (the real ORM `Model`), described by {@link RowModel}.
 *
 * @example
 * const Requests = rowModel('privacy_requests')
 */
export function rowModel(table: string): RowModel {
  return (Model as unknown as UntypedModel)(table)
}

/**
 * The table's tenant column (`t.tenant()`), from the app's schema snapshot: the same source the
 * ORM's tenant scope uses (its own `tenantColumn()` is internal on 0.4.2, RFC §11 gap 7).
 *
 * @example
 * tenantColumnOf(rowModel('privacy_requests')) // 'tenant_id' in a tenancy app
 */
export function tenantColumnOf(model: RowModel): string | undefined {
  for (const [name, column] of model.info().columns) if (column.tenant === true) return name
  return undefined
}

/**
 * In a tenancy app, the package's own tables must carry the tenant column: without it the ORM
 * applies no tenant scope and one team's admin would read and change every team's requests. A
 * table migrated before teams were switched on (or with `--no-tenancy`) is refused, with the fix.
 *
 * @throws Error `privacy_tables_not_tenant_scoped`, naming the table.
 * @example
 * requireTenantColumn(rowModel('privacy_requests'), true)
 */
export function requireTenantColumn(model: RowModel, tenancy: boolean): RowModel {
  if (tenancy && tenantColumnOf(model) === undefined)
    throw Object.assign(
      new Error(
        `${model.table} has no tenant column, but tenancy is on: add t.tenant() to it in a migration (the privacy tables must be per tenant).`,
      ),
      { name: 'PrivacyTablesNotTenantScoped', code: 'privacy_tables_not_tenant_scoped' },
    )
  return model
}

/**
 * The tenant condition of a direct statement on `model`'s table: `tenant_col = ? AND ` and the
 * tenant set for the transaction, or nothing when the table has no tenant column (the statement
 * still runs in the active tenant when there is one, so any hand-written row-level security
 * sees it). A tenant column and no active tenant fails closed with the ORM's error shape.
 *
 * @example
 * const tenant = tenantCondition(model, currentTenant())
 * await run(model, 'reason', sql`DELETE FROM t WHERE ${tenant.where}id = ${1}`, tenant.options)
 */
export function tenantCondition(
  model: RowModel,
  tenant: string | undefined,
): { readonly where: SqlFragment; readonly options: { readonly tenantId?: string } } {
  const column = tenantColumnOf(model)
  if (column === undefined)
    return { where: sql``, options: tenant === undefined ? {} : { tenantId: tenant } }
  if (tenant === undefined)
    throw Object.assign(new Error(`A tenant is required for the ${model.table} table.`), {
      name: 'TenantRequiredError',
      code: 'tenant_required',
    })
  return { where: sql`${sql.id(column)} = ${tenant} AND `, options: { tenantId: tenant } }
}

/**
 * Run one direct statement on `model`'s connection, marked with `reason` (the framework's audit
 * of raw SQL).
 *
 * @example
 * await runStatement(model, 'privacy: claim a request', statement, tenant.options)
 */
export function runStatement(
  model: RowModel,
  reason: string,
  statement: SqlFragment,
  options: { readonly tenantId?: string },
): Promise<QueryResult> {
  return model.connection().run(unsafeRaw(reason, statement), options)
}

/**
 * A JSON column's value: parsed on some engines, text on others.
 *
 * @example
 * jsonValue('{"a":1}') // { a: 1 }
 */
export function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/**
 * A nullable text column as `string | undefined`.
 *
 * @example
 * textValue(null) // undefined
 */
export function textValue(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

/**
 * A nullable integer column (epoch ms, ids, counts) as `number | undefined`; engines return
 * `bigint` or text for `BIGINT`.
 *
 * @example
 * numberValue('1765620000000') // 1765620000000
 */
export function numberValue(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}
