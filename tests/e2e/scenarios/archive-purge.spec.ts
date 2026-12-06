/**
 * Scenario — permanently delete an archived page from the admin (#1342).
 *
 * Surfaces crossed: ArchiveBanner's "Delete permanently" → PurgeModal →
 * DELETE /purge → site reload; and, when an archive redirects to the page,
 * the handover to PurgeBlockedModal listing the blocker.
 *
 * Pages are created per test with unique names (the worker's site copy is
 * shared across files) and cleaned up through the API afterwards.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../fixtures'

const api = (baseURL: string | undefined, path: string) => `${baseURL}/admin/api/v1${path}`

test.describe('Scenario — delete an archived page permanently', () => {
  const created: string[] = []

  test.afterEach(async ({ page, request, baseURL }) => {
    await page.goto('about:blank')
    for (const name of created.splice(0).reverse()) {
      const res = await request.delete(api(baseURL, `/pages/${name}/purge?force=true`))
      expect([200, 404, 409]).toContain(res.status())
    }
  })

  async function createArchived(
    request: import('@playwright/test').APIRequestContext,
    baseURL: string | undefined,
    name: string,
  ) {
    const made = await request.post(api(baseURL, '/pages'), { data: { name, template: 'page-default' } })
    expect(made.ok()).toBe(true)
    created.push(name)
    const archived = await request.post(api(baseURL, `/pages/${name}/archive`))
    expect(archived.ok()).toBe(true)
  }

  test('Delete permanently → confirm → the page is gone', async ({ page, request, baseURL, testSite }) => {
    const name = `purge-me-${Date.now()}`
    await createArchived(request, baseURL, name)

    await page.goto(`/admin/pages/${name}/edit`)
    await expect(page.locator(`[data-testid="archive-banner-page-${name}"]`)).toBeVisible({ timeout: 10000 })
    await page.locator(`[data-testid="archive-purge-page-${name}"]`).click()

    const modal = page.locator('[data-testid="purge-modal"]')
    await expect(modal).toBeVisible({ timeout: 5000 })
    await page.locator('[data-testid="purge-confirm"]').click()
    await expect(modal).not.toBeVisible({ timeout: 10000 })

    const dir = join(testSite.projectDir, 'sites/main/targets/local/pages', name)
    await expect.poll(() => existsSync(dir), { timeout: 10000 }).toBe(false)
  })

  test('an archive redirecting here → the purge-blocked dialog lists it', async ({ page, request, baseURL }) => {
    const stamp = Date.now()
    const name = `purge-target-${stamp}`
    const pointer = `purge-pointer-${stamp}`
    const made = await request.post(api(baseURL, '/pages'), { data: { name, template: 'page-default' } })
    expect(made.ok()).toBe(true)
    created.push(name)
    const redirect = await request.post(api(baseURL, '/page-redirects'), { data: { from: pointer, to: name } })
    expect(redirect.ok()).toBe(true)
    created.push(pointer)
    const archived = await request.post(api(baseURL, `/pages/${name}/archive`))
    expect(archived.ok()).toBe(true)

    await page.goto(`/admin/pages/${name}/edit`)
    await expect(page.locator(`[data-testid="archive-banner-page-${name}"]`)).toBeVisible({ timeout: 10000 })
    await page.locator(`[data-testid="archive-purge-page-${name}"]`).click()
    await expect(page.locator('[data-testid="purge-modal"]')).toBeVisible({ timeout: 5000 })
    // The blocked purge answers 409, which the browser logs as a failed request.
    test.info().annotations.push({ type: 'allow-console-errors' })
    await page.locator('[data-testid="purge-confirm"]').click()

    await expect(page.locator('[data-testid="purge-blocked-modal"]')).toBeVisible({ timeout: 10000 })
    await expect(page.locator(`[data-testid="purge-blocked-alias-${pointer}"]`)).toBeVisible()
  })
})
