/**
 * The route handlers of the privacy API (RFC §9). They parse the request and call
 * {@link PrivacyService}, which does every authorization and state check.
 *
 * **Order of checks:** signed in (`401`) → rate limit for writes and downloads (`429`, before any
 * database work or body parsing, so a flood costs a counter, not queries) → the body (`415`,
 * `413`, `422`) → the service (`404`, `403`, `409`, `410`).
 *
 * **Failure:** a `PrivacyProblem` is its own answer; an ORM refusal for a missing tenant is
 * `403 privacy_tenant_required`; anything else (a database outage, a missing table) is logged by
 * error name and code only (a message can quote personal data) and answered
 * `503 privacy_unavailable`.
 *
 * @module
 */
import type { HttpContext } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { errorFields, isPrivacyProblem, isTenantRequired, PrivacyProblem } from '../errors.ts'
import type { LimitKind, PrivacyLimiter } from '../limiter.ts'
import { actorOf, type PrivacyService } from '../service.ts'
import type { PrivacySettings } from '../settings.ts'
import { REQUEST_KINDS, REQUEST_STATUSES, type RequestKind, type RequestStatus } from '../store.ts'
import { invalid, issue, readJsonObject, unknownMembers } from './request.ts'
import { BASE_HEADERS, exportResponse, json, problemResponse } from './respond.ts'

/**
 * What the handlers need.
 *
 * @example
 * createHandlers({ settings, service: () => service, limiter, logger, now: () => Date.now() })
 */
export interface HandlerOptions {
  readonly settings: PrivacySettings
  readonly service: () => PrivacyService
  readonly limiter: PrivacyLimiter
  readonly logger: Logger
  readonly now: () => number
}

/** A route handler. */
type Handler = (ctx: HttpContext) => Promise<Response>

/**
 * The route handlers, by route.
 *
 * @example
 * router.get('/requests', (ctx) => handlers.list(ctx))
 */
export interface PrivacyHandlers {
  readonly list: Handler
  readonly create: Handler
  readonly show: Handler
  readonly confirm: Handler
  readonly cancel: Handler
  readonly download: Handler
  readonly consents: Handler
  readonly setConsent: Handler
  readonly adminList: Handler
  readonly adminCreate: Handler
  readonly adminShow: Handler
  readonly adminConfirm: Handler
  readonly adminCancel: Handler
}

const ID = /^[1-9][0-9]{0,18}$/
const USER_ID = /^[A-Za-z0-9_.:@-]{1,128}$/

/**
 * Build the handlers (see the module docs).
 *
 * @example
 * const handlers = createHandlers(options)
 */
export function createHandlers(options: HandlerOptions): PrivacyHandlers {
  const catalog = options.settings.messages

  const serve =
    (work: (ctx: HttpContext) => Promise<Response>): Handler =>
    async (ctx) => {
      try {
        return await work(ctx)
      } catch (error) {
        if (isPrivacyProblem(error)) return problemResponse(error, catalog)
        if (isTenantRequired(error))
          return problemResponse(new PrivacyProblem('privacy_tenant_required'), catalog)
        options.logger.warn('privacy: a request failed', errorFields(error))
        return problemResponse(new PrivacyProblem('privacy_unavailable'), catalog)
      }
    }

  /** 401 for guests, then the actor's rate limit. */
  const limit = async (ctx: HttpContext, kind: LimitKind): Promise<void> => {
    const actor = signedIn(ctx)
    const result = await options.limiter.hit(kind, actor)
    if (!result.ok)
      throw new PrivacyProblem('privacy_rate_limited', { retryAfter: result.retryAfter })
  }

  /** The JSON body with only `allowed` members; an empty body is `{}` when `optional`. */
  const body = async (
    ctx: HttpContext,
    allowed: readonly string[],
    optional = false,
  ): Promise<Readonly<Record<string, unknown>>> => {
    if (optional && isEmpty(ctx.request)) return {}
    const input = await readJsonObject(ctx.request, options.settings.maxBodyBytes, catalog)
    const unknown = unknownMembers(input, allowed, catalog)
    if (unknown.length > 0) throw invalid(unknown)
    return input
  }

  const member = (input: Readonly<Record<string, unknown>>, name: string): unknown =>
    Object.hasOwn(input, name) ? input[name] : undefined

  const kindOf = (input: Readonly<Record<string, unknown>>): RequestKind => {
    const kind = member(input, 'kind')
    const found = REQUEST_KINDS.find((candidate) => candidate === kind)
    if (found !== undefined) return found
    throw invalid([
      issue(
        ['kind'],
        kind === undefined ? 'required' : 'invalid_kind',
        kind === undefined ? {} : { allowed: REQUEST_KINDS.join(', ') },
        catalog,
      ),
    ])
  }

  /**
   * The code, when one was sent. Whether one is needed depends on the request's kind (exports and
   * erasures are confirmed separately), so the service decides that.
   */
  const codeOf = (input: Readonly<Record<string, unknown>>): string | undefined => {
    const code = member(input, 'code')
    if (code === undefined) return undefined
    if (typeof code !== 'string' || code.length > 64)
      throw invalid([issue(['code'], 'invalid_code', {}, catalog)])
    return code
  }

  const id = (ctx: HttpContext): string => {
    const value = ctx.param('id')
    if (!ID.test(value)) throw new PrivacyProblem('privacy_not_found')
    return value
  }

  return {
    list: serve(async (ctx) => {
      signedIn(ctx)
      return json(200, { data: await options.service().listMine(ctx.user) })
    }),
    create: serve(async (ctx) => {
      await limit(ctx, 'requests')
      const kind = kindOf(await body(ctx, ['kind']))
      return json(202, { data: await options.service().request(ctx, kind) })
    }),
    show: serve(async (ctx) => {
      signedIn(ctx)
      return json(200, { data: await options.service().show(ctx.user, id(ctx)) })
    }),
    confirm: serve(async (ctx) => {
      await limit(ctx, 'requests')
      const code = codeOf(await body(ctx, ['code'], true))
      return json(200, { data: await options.service().confirm(ctx, id(ctx), code, false) })
    }),
    cancel: serve(async (ctx) => {
      await limit(ctx, 'requests')
      return json(200, { data: await options.service().cancel(ctx.user, id(ctx), false) })
    }),
    download: serve(async (ctx) => {
      // A HEAD (a link preview, a browser probe) checks the link but never uses it up.
      const peek = ctx.method === 'HEAD'
      if (peek) signedIn(ctx)
      else await limit(ctx, 'requests')
      const text = await options.service().download(ctx, id(ctx), peek)
      if (text === undefined)
        return new Response(null, { status: 200, headers: { ...BASE_HEADERS } })
      return exportResponse(text, new Date(options.now()).toISOString().slice(0, 10))
    }),
    consents: serve(async (ctx) => {
      signedIn(ctx)
      return json(200, { data: await options.service().consents(ctx.user) })
    }),
    setConsent: serve(async (ctx) => {
      await limit(ctx, 'consents')
      const input = await body(ctx, ['granted'])
      const granted = member(input, 'granted')
      if (typeof granted !== 'boolean')
        throw invalid([
          issue(
            ['granted'],
            granted === undefined ? 'required' : 'invalid_type',
            granted === undefined ? {} : { expected: 'boolean' },
            catalog,
          ),
        ])
      const purpose = ctx.param('purpose')
      return json(200, { data: await options.service().setConsent(ctx.user, purpose, granted) })
    }),
    adminList: serve(async (ctx) => {
      signedIn(ctx)
      const filters = parseAdminQuery(ctx.query)
      return json(200, await options.service().adminList(ctx.user, filters))
    }),
    adminCreate: serve(async (ctx) => {
      await limit(ctx, 'requests')
      const input = await body(ctx, ['kind', 'user_id'])
      const kind = kindOf(input)
      const raw = member(input, 'user_id')
      const userId =
        typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? String(raw) : raw
      if (typeof userId !== 'string' || !USER_ID.test(userId))
        throw invalid([
          issue(['user_id'], userId === undefined ? 'required' : 'invalid_user', {}, catalog),
        ])
      return json(202, { data: await options.service().adminRequest(ctx, kind, userId) })
    }),
    adminShow: serve(async (ctx) => {
      signedIn(ctx)
      return json(200, { data: await options.service().adminShow(ctx.user, id(ctx)) })
    }),
    adminConfirm: serve(async (ctx) => {
      await limit(ctx, 'requests')
      const code = codeOf(await body(ctx, ['code'], true))
      return json(200, { data: await options.service().confirm(ctx, id(ctx), code, true) })
    }),
    adminCancel: serve(async (ctx) => {
      await limit(ctx, 'requests')
      return json(200, { data: await options.service().cancel(ctx.user, id(ctx), true) })
    }),
  }
}

/**
 * The admin list's query string: `status`, `cursor` and `limit` only, each once; anything else is
 * `400 privacy_invalid_query`, so a typo never silently widens a page.
 *
 * @example
 * parseAdminQuery(new URLSearchParams('status=failed&limit=10'))
 */
export function parseAdminQuery(params: URLSearchParams): {
  readonly status: RequestStatus | undefined
  readonly cursor: string | undefined
  readonly limit: number
} {
  const seen = new Set<string>()
  for (const name of params.keys()) {
    if (name !== 'status' && name !== 'cursor' && name !== 'limit')
      bad('only status, cursor and limit are allowed')
    if (seen.has(name)) bad(`${name} may be given once`)
    seen.add(name)
  }
  const rawStatus = params.get('status')
  const status =
    rawStatus === null ? undefined : REQUEST_STATUSES.find((candidate) => candidate === rawStatus)
  if (rawStatus !== null && status === undefined)
    bad(`status must be one of ${REQUEST_STATUSES.join(', ')}`)
  const cursor = params.get('cursor') ?? undefined
  if (cursor !== undefined && !ID.test(cursor))
    bad('cursor must be the next_cursor of a previous page')
  const raw = params.get('limit')
  let limit = 25
  if (raw !== null) {
    if (!/^[0-9]{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 100)
      bad('limit must be a whole number from 1 to 100')
    limit = Number(raw)
  }
  return { status, cursor, limit }
}

function signedIn(ctx: HttpContext): { readonly type: string; readonly id: string } {
  const actor = actorOf(ctx.user)
  if (actor === undefined) throw new PrivacyProblem('privacy_unauthenticated')
  return actor
}

function isEmpty(request: Request): boolean {
  const length = request.headers.get('content-length')
  return request.body === null || length === '0'
}

function bad(detail: string): never {
  throw new PrivacyProblem('privacy_invalid_query', { params: { detail } })
}
