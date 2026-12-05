import { expect, test, type Locator, type Page } from '@playwright/test'

// PL2, PL3 (D154): issues come in from the test repo or project, and leave it closed. The
// project name says which one.
interface Remote {
  open(title: string, body: string, comment?: string): Promise<number>
  state(n: number): Promise<'open' | 'closed'>
  comments(n: number): Promise<string[]>
  close(n: number): Promise<void>
}

async function json<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${url}: ${res.status}`)
  return (await res.json()) as T
}

function github(): Remote {
  const at = `https://api.github.com/repos/${process.env['GITHUB_TEST_REPO']}/issues`
  const headers = {
    Authorization: `Bearer ${process.env['GITHUB_TOKEN']}`,
    Accept: 'application/vnd.github+json',
  }
  const send = <T>(method: string, url: string, body?: object) =>
    json<T>(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return {
    async open(title, body, comment) {
      const { number } = await send<{ number: number }>('POST', at, { title, body })
      if (comment !== undefined) await send('POST', `${at}/${number}/comments`, { body: comment })
      return number
    },
    state: async (n) =>
      (await send<{ state: string }>('GET', `${at}/${n}`)).state === 'closed' ? 'closed' : 'open',
    comments: async (n) =>
      (await send<{ body: string }[]>('GET', `${at}/${n}/comments`)).map((c) => c.body),
    close: async (n) => void (await send('PATCH', `${at}/${n}`, { state: 'closed' })),
  }
}

function gitlab(): Remote {
  const base = process.env['GITLAB_URL'] ?? 'https://gitlab.com'
  const at = `${base}/api/v4/projects/${encodeURIComponent(process.env['GITLAB_TEST_PROJECT'] ?? '')}/issues`
  const headers = {
    Authorization: `Bearer ${process.env['GITLAB_TOKEN']}`,
    'Content-Type': 'application/json',
  }
  const send = <T>(method: string, url: string, body?: object) =>
    json<T>(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return {
    async open(title, body, comment) {
      const { iid } = await send<{ iid: number }>('POST', at, { title, description: body })
      if (comment !== undefined) await send('POST', `${at}/${iid}/notes`, { body: comment })
      return iid
    },
    state: async (n) =>
      (await send<{ state: string }>('GET', `${at}/${n}`)).state === 'closed' ? 'closed' : 'open',
    comments: async (n) =>
      (
        await send<{ body: string; system: boolean }[]>(
          'GET',
          `${at}/${n}/notes?sort=asc&order_by=created_at`,
        )
      )
        .filter((c) => !c.system)
        .map((c) => c.body),
    close: async (n) => void (await send('PUT', `${at}/${n}`, { state_event: 'close' })),
  }
}

const remote = (): Remote => (test.info().project.name === 'gitlab' ? gitlab() : github())

// A new issue takes the list a few seconds to show (D154), then a poll round to come in.
const reloadUntilVisible = async (page: Page, card: Locator): Promise<void> => {
  await expect(async () => {
    await Promise.all([page.waitForResponse('**/api/boards/*/board'), page.reload()])
    await expect(card).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 45_000 })
}

test('an open issue comes in at To Do, its thread on the card, and leaves closed with a summary', async ({
  page,
}) => {
  const issues = remote()
  const title = `e2e issue ${Date.now()}`
  const number = await issues.open(title, 'Use the **old** API.', 'Mind the rate limit.')
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  // What the agent reads: the issue and its comments, as they are over there.
  await toDo.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(`#${number}`)
  await expect(dialog).toContainText('Use the old API.')
  await expect(dialog).toContainText('Mind the rate limit.')
  await expect(dialog).toContainText(`Brought in from #${number}.`)
  await dialog.getByRole('button', { name: 'Close' }).click()

  await toDo
    .getByRole('article', { name: title })
    .dragTo(page.getByRole('region', { name: /^Ready to Split/ }))
  const review = page.getByRole('region', { name: /^Split Review/ })
  await expect(review.getByRole('article', { name: title })).toBeVisible({ timeout: 60_000 })
  await expect(review.getByRole('article', { name: title }).getByText('Running')).toHaveCount(0)

  // Done is past the edge of the window, so not a drag.
  await review.getByRole('button', { name: title, exact: true }).click()
  await dialog.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to' }).click()
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click()
  await dialog.getByRole('button', { name: 'Close' }).click()

  await expect.poll(() => issues.state(number), { timeout: 30_000 }).toBe('closed')
  expect(await issues.comments(number)).toEqual([
    'Mind the rate limit.',
    expect.stringMatching(
      /^Done in tasuki as [A-Z]+-\d+\.\n\n\*\*split\*\*: The fake runner reported succeeded\.$/,
    ),
  ])
})

test('an issue closed over there moves its card to Done', async ({ page }) => {
  const issues = remote()
  const title = `e2e closed elsewhere ${Date.now()}`
  const number = await issues.open(title, 'b')
  await page.goto('/')
  await reloadUntilVisible(
    page,
    page.getByRole('region', { name: /^To Do/ }).getByRole('article', { name: title }),
  )
  await issues.close(number)
  await reloadUntilVisible(
    page,
    page.getByRole('region', { name: /^Done/ }).getByRole('article', { name: title }),
  )
  // Nothing ran on it, so nothing is said there.
  expect(await issues.comments(number)).toEqual([])
})
