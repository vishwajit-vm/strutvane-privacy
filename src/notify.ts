/**
 * Telling people and code what happened: notifications to the subject and domain events.
 *
 * - **Notifications** go through the framework's notifications (`NotificationManagerToken`) over
 *   `notifications.via` (default the in-app bell): `privacy-export-ready` and
 *   `privacy-erasure-scheduled`. Their data is **pointers only** (`request_id`, and the time an
 *   erasure is due), never personal data, a code or a link (a link stored in the notifications
 *   table would outlive its purpose; the app fetches a fresh one from the request).
 * - **Domain events** on `EventBusToken` (integration map §5): `privacy.request.changed` and
 *   `privacy.consent.changed`, for apps and packages that react (stop mailing a user who
 *   withdrew consent, say).
 *
 * Every delivery is best effort: a failure is logged by error name and code and never fails the
 * request that caused it.
 *
 * @module
 */
import {
  type DefinedNotification,
  defineNotification,
  MailNotification,
  type NotificationManager,
  notifiable,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { errorFields } from './errors.ts'

/** Emitted when a request changes status. */
export const REQUEST_EVENT = 'privacy.request.changed'

/** Emitted when a user grants or withdraws consent. */
export const CONSENT_EVENT = 'privacy.consent.changed'

/** The notification types (stored in the notifications table). */
export const EXPORT_READY_TYPE = 'privacy-export-ready'
export const ERASURE_SCHEDULED_TYPE = 'privacy-erasure-scheduled'
export const REQUEST_CANCELLED_TYPE = 'privacy-request-cancelled'

/**
 * The payload of `privacy.request.changed`.
 *
 * @example
 * const payload: RequestChangedPayload = { requestId: '5', kind: 'export', status: 'ready' }
 */
export interface RequestChangedPayload {
  readonly requestId: string
  readonly kind: 'export' | 'erasure'
  readonly status: string
}

/**
 * The payload of `privacy.consent.changed`.
 *
 * @example
 * const payload: ConsentChangedPayload = { userType: 'user', userId: '7', purpose: 'newsletter', granted: false, version: '1' }
 */
export interface ConsentChangedPayload {
  readonly userType: string
  readonly userId: string
  readonly purpose: string
  readonly granted: boolean
  readonly version: string
}

/** The event-bus members this module uses. */
export interface PrivacyBus {
  emit(type: string, payload: unknown, options?: { readonly tenantId?: string }): Promise<unknown>
  listenerCount(type: string): number
}

/**
 * Options for {@link createNotifier}.
 *
 * @example
 * createNotifier({ via: ['database'], bus: () => bus, notifications: () => manager, userType: () => 'users', logger })
 */
export interface NotifierOptions {
  readonly via: readonly string[]
  readonly bus: () => PrivacyBus
  readonly notifications: () => NotificationManager | undefined
  /** The notifiable type of a user (the bell's `userType`, default `users`). */
  readonly userType: () => string
  readonly logger: Logger
}

/**
 * The notifier the service uses.
 *
 * @example
 * await notifier.exportReady('7', '5', undefined)
 */
export interface PrivacyNotifier {
  exportReady(userId: string, requestId: string): Promise<void>
  erasureScheduled(userId: string, requestId: string, scheduledFor: number): Promise<void>
  /** An administrator cancelled one of the user's requests: they are told. */
  requestCancelled(userId: string, requestId: string): Promise<void>
  requestChanged(payload: RequestChangedPayload, tenantId: string | undefined): Promise<void>
  consentChanged(payload: ConsentChangedPayload, tenantId: string | undefined): Promise<void>
}

/**
 * Build the notifier (see the module docs).
 *
 * @example
 * const notifier = createNotifier(options)
 */
export function createNotifier(options: NotifierOptions): PrivacyNotifier {
  const definitions = new Map<string, DefinedNotification<Record<string, string>>>()
  const definition = (type: string, subject: string, line: string) => {
    let found = definitions.get(type)
    if (found === undefined) {
      found = defineNotification<Record<string, string>>({
        type,
        via: () => options.via,
        toDatabase: (_notifiable, data) => ({ ...data }),
        toBroadcast: (_notifiable, data) => ({ data: { ...data } }),
        toMail: () => new MailNotification().subject(subject).line(line),
      })
      definitions.set(type, found)
    }
    return found
  }
  const send = async (
    userId: string,
    notification: DefinedNotification<Record<string, string>>,
    data: Record<string, string>,
  ): Promise<void> => {
    if (options.via.length === 0) return
    try {
      const manager = options.notifications()
      if (manager === undefined) return
      await manager.send(
        [notifiable({ type: options.userType(), id: userId })],
        notification.with(data),
      )
    } catch (error) {
      options.logger.warn('privacy: a notification failed', errorFields(error))
    }
  }
  const emit = async (
    type: string,
    payload: unknown,
    tenantId: string | undefined,
  ): Promise<void> => {
    try {
      const bus = options.bus()
      if (bus.listenerCount(type) === 0) return
      await bus.emit(type, payload, tenantId === undefined ? {} : { tenantId })
    } catch (error) {
      options.logger.warn('privacy: an event listener failed', errorFields(error))
    }
  }
  return {
    exportReady: (userId, requestId) =>
      send(
        userId,
        definition(
          EXPORT_READY_TYPE,
          'Your data export is ready',
          'The copy of your personal data you asked for is ready. Open your privacy settings in the app to download it.',
        ),
        { request_id: requestId },
      ),
    erasureScheduled: (userId, requestId, scheduledFor) =>
      send(
        userId,
        definition(
          ERASURE_SCHEDULED_TYPE,
          'Your data will be erased',
          'The erasure of your personal data was confirmed. Until it runs you can cancel it in your privacy settings in the app.',
        ),
        { request_id: requestId, scheduled_for: new Date(scheduledFor).toISOString() },
      ),
    requestCancelled: (userId, requestId) =>
      send(
        userId,
        definition(
          REQUEST_CANCELLED_TYPE,
          'A privacy request was cancelled',
          'An administrator cancelled one of your privacy requests. Open your privacy settings in the app to see it, or ask again.',
        ),
        { request_id: requestId },
      ),
    requestChanged: (payload, tenantId) => emit(REQUEST_EVENT, payload, tenantId),
    consentChanged: (payload, tenantId) => emit(CONSENT_EVENT, payload, tenantId),
  }
}
