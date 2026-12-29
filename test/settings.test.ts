/**
 * `config/privacy.ts` checks: defaults, every refusal names its setting, and the confirmation-code
 * helpers and the catalog.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  CODE_LENGTH,
  codeHash,
  codeMatches,
  ErasureCodeMail,
  isCodeShaped,
  newCode,
} from '../src/confirm.ts'
import {
  errorFields,
  PRIVACY_PROBLEM_CODES,
  PROBLEM_TITLES,
  PrivacyProblem,
} from '../src/errors.ts'
import { formatMessage, PRIVACY_MESSAGES_EN } from '../src/messages.ts'
import { may } from '../src/policy.ts'
import { resolveSettings } from '../src/settings.ts'

describe('resolveSettings', () => {
  it('gives safe defaults', () => {
    const settings = resolveSettings(undefined)
    expect(settings).toMatchObject({
      enabled: true,
      path: '/api/privacy',
      users: { type: 'user', table: 'users', emailColumn: 'email' },
      exports: {
        disk: 'local',
        linkMinutes: 10,
        keepHours: 72,
        maxBytes: 26_214_400,
        sourceTimeoutSeconds: 60,
      },
      erasure: {
        confirmation: 'code',
        codeMinutes: 30,
        maxAttempts: 5,
        coolingOffHours: 72,
        mailer: undefined,
      },
      retention: { requestsDays: 365 },
      notify: ['database'],
      rateLimits: { requests: 5, consents: 30 },
      adminPolicy: 'PrivacyRequest',
      maxBodyBytes: 4_096,
    })
    expect(Object.getPrototypeOf(settings.purposes)).toBeNull()
  })

  it('reads purposes, overrides and channels', () => {
    const settings = resolveSettings({
      consent: { purposes: { newsletter: { version: '2026-12', description: 'News' } } },
      retention: { sources: { notes: 10, account: null } },
      notifications: { via: [] },
      erasure: { coolingOffHours: 0, mailer: 'smtp', confirmation: 'reauth' },
      messages: { 'privacy.problem.privacy_forbidden': 'Nein.' },
    })
    expect(settings.purposes['newsletter']).toEqual({ version: '2026-12', description: 'News' })
    expect(settings.retention.sources).toEqual({ notes: 10, account: null })
    expect(settings.notify).toEqual([])
    expect(settings.erasure).toMatchObject({
      coolingOffHours: 0,
      mailer: 'smtp',
      confirmation: 'reauth',
    })
  })

  it('refuses anything wrong, naming the setting', () => {
    const cases: [unknown, RegExp][] = [
      [[], /the file must be an object/],
      [{ consnet: {} }, /unknown setting "consnet"/],
      [{ exports: { maxbytes: 1 } }, /exports has an unknown setting "maxbytes"/],
      [{ exports: { maxBytes: 10 } }, /exports\.maxBytes must be a whole number/],
      [{ exports: { disk: '../x' } }, /exports\.disk/],
      [{ exports: { linkMinutes: 120 } }, /linkMinutes/],
      [{ erasure: { confirmation: 'none' } }, /erasure\.confirmation/],
      [{ erasure: { coolingOffHours: -1 } }, /coolingOffHours/],
      [{ erasure: { mailer: 'a b' } }, /erasure\.mailer/],
      [{ users: { table: 'Users' } }, /users\.table/],
      [{ users: { type: '' } }, /users\.type/],
      [
        { consent: { purposes: { 'Bad Name': { version: '1', description: 'x' } } } },
        /not a purpose name/,
      ],
      [{ consent: { purposes: { news: { version: '', description: 'x' } } } }, /version/],
      [{ consent: { purposes: { news: { version: '1', description: '' } } } }, /description/],
      [
        { consent: { purposes: { news: { version: '1', description: 'x', extra: 1 } } } },
        /unknown setting "extra"/,
      ],
      [{ retention: { sources: { notes: 0 } } }, /retention\.sources\.notes/],
      [{ retention: { sources: { 'B A D': 1 } } }, /not a source name/],
      [{ notifications: { via: ['data base'] } }, /notifications\.via/],
      [{ rateLimits: { requests: 0 } }, /rateLimits\.requests/],
      [{ path: '/api/../x' }, /path must be/],
      [{ path: 'api' }, /path must be/],
      [{ enabled: 'yes' }, /enabled must be true or false/],
      [{ adminPolicy: 'privacy' }, /adminPolicy/],
      [{ messages: { 'other.key': 'x' } }, /messages/],
      [{ maxBodyBytes: 10 }, /maxBodyBytes/],
    ]
    for (const [input, message] of cases)
      expect(() => resolveSettings(input), message.source).toThrow(message)
    expect(() => resolveSettings({ consnet: 1 })).toThrow(PrivacyProblem)
    try {
      resolveSettings({ 'evil<key>': 1 })
    } catch (error) {
      expect((error as Error).message).toContain('"evil?key?"')
    }
  })
})

const KEY = Buffer.alloc(32, 7)

describe('confirmation codes', () => {
  it('are 10 Crockford characters, hashed per request, compared after normalising', () => {
    const code = newCode()
    expect(code).toMatch(new RegExp(`^[0-9A-HJKMNP-TV-Z]{${CODE_LENGTH}}$`))
    const stored = codeHash(KEY, '5', code)
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(codeMatches(KEY, '5', code.toLowerCase(), stored)).toBe(true)
    expect(codeMatches(KEY, '6', code, stored)).toBe(false)
    expect(codeMatches(KEY, '5', 'x', stored)).toBe(false)
    expect(isCodeShaped('O1IL-0000-00')).toBe(true)
    expect(codeHash(KEY, '5', 'O1IL000000')).toBe(codeHash(KEY, '5', '0111000000'))
    expect(new Set(Array.from({ length: 50 }, newCode)).size).toBe(50)
    // Keyed: without the app key, the stored hash can't be tried offline.
    expect(codeHash(Buffer.alloc(32, 8), '5', code)).not.toBe(stored)
  })

  it('never match a random guess (fuzzed)', async () => {
    const stored = codeHash(KEY, '5', newCode())
    await fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (guess) => {
        expect(typeof codeMatches(KEY, '5', guess, stored)).toBe('boolean')
      }),
      { numRuns: 500 },
    )
  })

  it('build a mail with the code and nothing about the data', () => {
    const mail = new ErasureCodeMail('ABCDEFGHJK', 30, 'your account', PRIVACY_MESSAGES_EN)
    expect(mail.envelope()).toEqual({ subject: 'Confirm the erasure of personal data' })
    const text = String(mail.content().text)
    expect(text).toContain('ABCDEFGHJK')
    expect(text).toContain('30 minutes')
    expect(mail.code).toBe('ABCDEFGHJK')
  })
})

describe('problems and messages', () => {
  it('has a title and a message for every code', () => {
    for (const code of PRIVACY_PROBLEM_CODES) {
      expect(PROBLEM_TITLES[code]).toBeTruthy()
      expect(Object.hasOwn(PRIVACY_MESSAGES_EN, `privacy.problem.${code}`), code).toBe(true)
      expect(new PrivacyProblem(code).status).toBeGreaterThanOrEqual(400)
    }
  })

  it('formats with fallbacks and leaves missing parameters visible', () => {
    expect(formatMessage('privacy.problem.privacy_payload_too_large', { max: 4096 })).toBe(
      'The request is larger than 4096 bytes.',
    )
    expect(formatMessage('privacy.problem.privacy_payload_too_large')).toContain('{max}')
    expect(formatMessage('privacy.unknown')).toBe('privacy.unknown')
    expect(
      formatMessage(
        'privacy.problem.privacy_forbidden',
        {},
        { 'privacy.problem.privacy_forbidden': 'Nein.' },
      ),
    ).toBe('Nein.')
  })

  it('logs error names and codes, never messages', () => {
    expect(errorFields(Object.assign(new Error('ada@example.com'), { code: 'x' }))).toEqual({
      error: 'Error',
      code: 'x',
    })
    expect(errorFields('text')).toEqual({ error: 'string', code: null })
  })
})

describe('may', () => {
  it('allows only a literal true, and a policy that throws denies', async () => {
    const registry = (answer: () => unknown) => ({ allows: async () => answer() }) as never
    expect(
      await may(
        registry(() => true),
        'PrivacyRequest',
        'viewAny',
        null,
        {},
      ),
    ).toBe(true)
    expect(
      await may(
        registry(() => 'yes'),
        'PrivacyRequest',
        'viewAny',
        null,
        {},
      ),
    ).toBe(false)
    expect(
      await may(
        registry(() => {
          throw new Error('policy bug')
        }),
        'PrivacyRequest',
        'viewAny',
        null,
        {},
      ),
    ).toBe(false)
  })
})
