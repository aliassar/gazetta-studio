import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { openEditor, expectSaveSettled } from './helpers'
import { ComponentTreePom } from './pages/ComponentTree'

/**
 * #1387: a save whose PUT reaches the server but whose response is lost
 * is reconciled by GET-and-compare. Comparing fields the write didn't
 * send, or the component ids the server adds on save, reported the
 * author's own save as "Was edited by someone else".
 */

const homeFile = (projectDir: string) => join(projectDir, 'sites/main/targets/local/pages/home/page.json')

/** Let the PUT for `home` reach the server, then drop its response. */
async function loseNextSaveResponse(page: Page): Promise<() => boolean> {
  let reached = false
  await page.route('**/api/**/pages/home**', async route => {
    if (route.request().method() !== 'PUT') return route.fallback()
    const response = await route.fetch()
    reached = response.ok()
    await route.abort('connectionreset')
  })
  return () => reached
}

async function expectSilentSuccess(page: Page, reached: () => boolean) {
  await expect(page.locator('[data-testid="global-toast"]')).toContainText('Saved', { timeout: 10_000 })
  expect(reached()).toBe(true)
  await expect(page.locator('[data-testid="conflict-banner"]')).toHaveCount(0)
  await expectSaveSettled(page.locator('[data-testid="save-btn"]'))
}

test.describe('A save whose response is lost', () => {
  let original: string
  let file: string

  test.beforeEach(({ testSite }) => {
    file = homeFile(testSite.projectDir)
    original = readFileSync(file, 'utf8')
    // The starter's components have no ids; earlier saves in this worker may have added them.
    const manifest = JSON.parse(original)
    const stripIds = (comps: unknown[]) => {
      for (const c of comps) {
        if (c && typeof c === 'object') {
          delete (c as { id?: unknown }).id
          stripIds(((c as { components?: unknown[] }).components ?? []) as unknown[])
        }
      }
    }
    stripIds(manifest.components ?? [])
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
    // The aborted response logs a failed resource load.
    test.info().annotations.push({ type: 'allow-console-errors' })
  })

  test.afterEach(() => {
    writeFileSync(file, original)
  })

  test('a reorder ends saved, not as a conflict', async ({ page }) => {
    test.setTimeout(90_000)
    const tree = new ComponentTreePom(page)
    await openEditor(page, 'home')
    await tree.row('hero').waitFor({ timeout: 20_000 })
    await tree.moveDown('hero')
    await expect(page.locator('[data-testid="save-btn"]')).toBeEnabled()

    const reached = await loseNextSaveResponse(page)
    await page.locator('[data-testid="save-btn"]').click()
    await expectSilentSuccess(page, reached)
  })

  test('a first content save on a page without ids ends saved, not as a conflict', async ({ page }) => {
    test.setTimeout(90_000)
    const tree = new ComponentTreePom(page)
    await openEditor(page, 'home')
    await tree.row('hero').waitFor({ timeout: 20_000 })
    await tree.open('hero')
    const title = page.locator('input[name="root_title"]').first()
    await title.waitFor({ timeout: 10_000 })
    await title.fill(`${await title.inputValue()} — lost response`)
    await expect(page.locator('[data-testid="save-btn"]')).toBeEnabled()

    const reached = await loseNextSaveResponse(page)
    await page.locator('[data-testid="save-btn"]').click()
    await expectSilentSuccess(page, reached)
  })
})
