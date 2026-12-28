/**
 * The download, attack-style: someone else's link, a forged or re-targeted signature, an expired
 * link, a second (or parallel) use, an admin who filed the export, a probe with HEAD, and the
 * export storage itself (a tampered file key, a file swapped in from another request).
 */
import { copyFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { ExportFileError, ExportFiles } from '../src/files.ts'
import { actor, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const ADA = actor('1')
const BO = actor('2')
const ADMIN = actor('3', ['privacy-admin'])

async function readyExport(fx: PrivacyApp, who = ADA): Promise<{ id: string; url: string }> {
  const created = await fx.json('POST', '/api/privacy/requests', {
    actor: who,
    body: { kind: 'export' },
  })
  const id = (created.body['data'] as { id: string }).id
  const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: who })
  return { id, url: String((shown.body['data'] as { download_url: string }).download_url) }
}

async function setColumn(fx: PrivacyApp, column: string, value: string, id: string): Promise<void> {
  await runWithoutTenant('test tamper', () =>
    fx.connection.run(
      unsafeRaw(
        'test tamper',
        sql`UPDATE privacy_requests SET ${sql.id(column)} = ${value} WHERE id = ${Number(id)}`,
      ),
    ),
  )
}

function exportFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (path.includes('privacy-exports') && !path.includes('.strutvane-disks'))
        out.push(path)
    }
  }
  walk(root)
  return out
}

describe('download: who and how often', () => {
  it("refuses someone else's link, and a guest", async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { url } = await readyExport(fx)
    const asBo = await fx.json('GET', url, { actor: BO })
    expect(asBo.status).toBe(404)
    expect((await fx.json('GET', url)).status).toBe(401)
    // Still usable by Ada afterwards: the failed attempts claimed nothing.
    expect((await fx.call('GET', url, { actor: ADA })).status).toBe(200)
  })

  it('refuses a forged signature, a link moved to another request, and an unsigned link', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const ada = await readyExport(fx)
    const bo = await readyExport(fx, BO)
    const forged = ada.url.replace(
      /signature=[^&]+/,
      'signature=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    )
    expect((await fx.json('GET', forged, { actor: ADA })).status).toBe(403)
    // Bo's signature on Bo's own request path, but for Ada's request id.
    const moved = bo.url.replace(`/requests/${bo.id}/`, `/requests/${ada.id}/`)
    const answer = await fx.json('GET', moved, { actor: ADA })
    expect(answer.status).toBe(403)
    expect(answer.body['code']).toBe('privacy_link_invalid')
    expect(
      (await fx.json('GET', `/api/privacy/requests/${ada.id}/download`, { actor: ADA })).status,
    ).toBe(403)
    const longer = ada.url.replace(
      /expires=(\d+)/,
      (_, s: string) => `expires=${Number(s) + 86_400}`,
    )
    expect((await fx.json('GET', longer, { actor: ADA })).status).toBe(403)
  })

  it('expires the link after 10 minutes, and a fresh one works', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id, url } = await readyExport(fx)
    fx.clock.advance(11 * 60_000)
    expect((await fx.json('GET', url, { actor: ADA })).status).toBe(403)
    const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
    const fresh = String((shown.body['data'] as { download_url: string }).download_url)
    expect(fresh).not.toBe(url)
    expect((await fx.call('GET', fresh, { actor: ADA })).status).toBe(200)
  })

  it('lets exactly one of two parallel downloads through', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { url } = await readyExport(fx)
    const answers = await Promise.all([
      fx.call('GET', url, { actor: ADA }),
      fx.call('GET', url, { actor: ADA }),
    ])
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 410])
  })

  it('a HEAD checks the link without using it up', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { url } = await readyExport(fx)
    const head = await fx.call('HEAD', url, { actor: ADA })
    expect(head.status).toBe(200)
    expect((await fx.call('GET', url, { actor: ADA })).status).toBe(200)
  })

  it("an admin's export for a user is downloadable by that user only, never by the admin", async () => {
    const fx = await privacyApp()
    await seed(fx)
    const created = await fx.json('POST', '/api/privacy/admin/requests', {
      actor: ADMIN,
      body: { kind: 'export', user_id: '1' },
    })
    expect(created.status).toBe(202)
    const id = (created.body['data'] as { id: string }).id
    const adminView = await fx.json('GET', `/api/privacy/admin/requests/${id}`, { actor: ADMIN })
    expect(adminView.body['data']).toMatchObject({
      status: 'ready',
      user: { type: 'user', id: '1' },
    })
    expect(adminView.body['data']).not.toHaveProperty('download_url')
    expect((await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADMIN })).status).toBe(404)
    const mine = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
    const url = String((mine.body['data'] as { download_url: string }).download_url)
    expect((await fx.json('GET', url, { actor: ADMIN })).status).toBe(404)
    expect((await fx.call('GET', url, { actor: ADA })).status).toBe(200)
  })
})

describe('download: the export storage', () => {
  it('refuses a tampered file key (path traversal) without reading anything', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id, url } = await readyExport(fx)
    await setColumn(fx, 'file_key', '../../../.env', id)
    const answer = await fx.json('GET', url, { actor: ADA })
    expect(answer.status).toBe(410)
    expect(answer.body['code']).toBe('privacy_export_gone')
    expect(
      fx.logger.entries.some((entry) => entry.fields?.['code'] === 'export_file_invalid'),
    ).toBe(true)
  })

  it("refuses another request's file under this request's key (bound encryption)", async () => {
    const fx = await privacyApp()
    await seed(fx)
    const ada = await readyExport(fx)
    const bo = await readyExport(fx, BO)
    const [adaRow, boRow] = await fx.rows('privacy_requests')
    const root = join(fx.basePath, 'storage', 'app')
    const files = exportFiles(root)
    const adaFile = files.find((path) =>
      path.endsWith(String(adaRow?.['file_key']).split('/')[1] ?? '?'),
    )
    const boFile = files.find((path) =>
      path.endsWith(String(boRow?.['file_key']).split('/')[1] ?? '?'),
    )
    if (adaFile === undefined || boFile === undefined) throw new Error('files not found')
    // An attacker with disk access copies Bo's export over Ada's: it won't decrypt for Ada's request.
    copyFileSync(boFile, adaFile)
    const answer = await fx.json('GET', ada.url, { actor: ADA })
    expect(answer.status).toBe(410)
    expect(bo.id).toBe('2')
  })

  it('answers 410 when the file is gone', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { url } = await readyExport(fx)
    for (const path of exportFiles(join(fx.basePath, 'storage', 'app'))) {
      const { rmSync } = await import('node:fs')
      rmSync(path)
    }
    expect((await fx.json('GET', url, { actor: ADA })).status).toBe(410)
  })

  it('checks keys and request ids', async () => {
    const files = new ExportFiles({
      storage: () => {
        throw new Error('no storage')
      },
      disk: 'local',
      encrypter: () => {
        throw new Error('no encrypter')
      },
      maxBytes: 1_024,
    })
    const key = 'privacy-exports/5-0123456789abcdef0123456789abcdef.json.enc'
    expect(files.isKeyOf(key, '5')).toBe(true)
    for (const [bad, id] of [
      [key, '6'],
      [key, '05'],
      [key, '../5'],
      ['privacy-exports/5-0123456789abcdef0123456789abcdef.json.enc/../x', '5'],
      ['privacy-exports/5-0123456789ABCDEF0123456789ABCDEF.json.enc', '5'],
      [`../${key}`, '5'],
    ] as const)
      expect(files.isKeyOf(bad, id)).toBe(false)
    await expect(files.write(undefined, '../1', 'x')).rejects.toBeInstanceOf(ExportFileError)
    await expect(files.read(undefined, '5', '../../.env')).rejects.toMatchObject({
      code: 'export_file_invalid',
    })
    await expect(files.delete(undefined, '5', '../../.env')).resolves.toBeUndefined()
  })
})
