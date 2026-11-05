import { expect, test, type Locator, type Page } from '@playwright/test'

/**
 * Only means something against a production build (BASE_URL pointing at
 * `nuxt preview`): the document the service worker falls back to is a build
 * output, and `nuxt dev` has no prerendered `/` to fall back to.
 *
 * Each case asserts on content only that route renders rather than on the URL
 * alone: the wrong document gets the URL rewritten during hydration, so a URL
 * check straight after navigation can pass before the redirect happens.
 */
const ROUTES: Array<{ url: string; path: string; search: string; marker: (page: Page) => Locator }> = [
  { url: '/play?bot=1', path: '/play', search: '?bot=1', marker: (page) => page.locator('canvas') },
  { url: '/debug?bot=1', path: '/debug', search: '?bot=1', marker: (page) => page.locator('canvas.board2d') },
]

async function waitForServiceWorkerControl(page: Page): Promise<void> {
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}

for (const route of ROUTES) {
  test(`${route.url} survives a reload under the service worker`, async ({ page }) => {
    await page.goto(route.url)
    await expect(route.marker(page)).toBeVisible({ timeout: 30_000 })
    await waitForServiceWorkerControl(page)

    await page.reload()

    await expect(route.marker(page)).toBeVisible({ timeout: 30_000 })
    const { pathname, search } = new URL(page.url())
    expect(pathname).toBe(route.path)
    expect(search).toBe(route.search)
  })
}

test('a route opens offline from the fallback document', async ({ page, context }) => {
  // the dev service worker precaches no routes, so there is nothing to fall back to
  test.skip(!process.env.BASE_URL, 'needs a production build: BASE_URL pointing at `nuxt preview`')

  await page.goto('/debug?bot=1')
  await waitForServiceWorkerControl(page)

  await context.setOffline(true)
  await page.reload()

  await expect(page.locator('canvas.board2d')).toBeVisible({ timeout: 30_000 })
  expect(new URL(page.url()).pathname).toBe('/debug')
})

test('the landing page still comes from its own document', async ({ page }) => {
  await page.goto('/')
  await waitForServiceWorkerControl(page)

  await page.reload()

  await expect(page.getByRole('link', { name: 'PLAY' })).toBeVisible()
  expect(new URL(page.url()).pathname).toBe('/')
})
