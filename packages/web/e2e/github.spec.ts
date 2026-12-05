import { expect, test, type Locator, type Page } from '@playwright/test'

// PL2 (D154): issues come in from the GitHub test repo, and leave it closed.
const repo = process.env['GITHUB_TEST_REPO'] ?? ''

async function gh<T>(method: string, path: string, body?: object): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env['GITHUB_TOKEN']}`,
      Accept: 'application/vnd.github+json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`)
  return (await res.json()) as T
}

const openIssue = async (title: string, body: string, comment?: string): Promise<number> => {
  const { number } = await gh<{ number: number }>('POST', `/repos/${repo}/issues`, { title, body })
  if (comment !== undefined)
    await gh('POST', `/repos/${repo}/issues/${number}/comments`, { body: comment })
  return number
}

// A new issue takes the list a few seconds to show (D154), then a poll round to come in.
const reloadUntilVisible = async (page: Page, card: Locator): Promise<void> => {
  await expect(async () => {
    await Promise.all([page.waitForResponse('**/api/board'), page.reload()])
    await expect(card).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 45_000 })
}

test('an open issue comes in at To Do, its thread on the card, and leaves GitHub closed with a summary', async ({
  page,
}) => {
  const title = `e2e issue ${Date.now()}`
  const number = await openIssue(title, 'Use the **old** API.', 'Mind the rate limit.')
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  // What the agent reads: the issue and its comments, as they are on GitHub.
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

  const path = `/repos/${repo}/issues/${number}`
  await expect
    .poll(async () => (await gh<{ state: string }>('GET', path)).state, { timeout: 30_000 })
    .toBe('closed')
  const comments = await gh<{ body: string }[]>('GET', `${path}/comments`)
  expect(comments.map((c) => c.body)).toEqual([
    'Mind the rate limit.',
    expect.stringMatching(
      /^Done in tasuki as [A-Z]+-\d+\.\n\n\*\*split\*\*: The fake runner reported succeeded\.$/,
    ),
  ])
})

test('an issue closed on GitHub moves its card to Done', async ({ page }) => {
  const title = `e2e closed elsewhere ${Date.now()}`
  const number = await openIssue(title, 'b')
  await page.goto('/')
  await reloadUntilVisible(
    page,
    page.getByRole('region', { name: /^To Do/ }).getByRole('article', { name: title }),
  )
  await gh('PATCH', `/repos/${repo}/issues/${number}`, { state: 'closed' })
  await reloadUntilVisible(
    page,
    page.getByRole('region', { name: /^Done/ }).getByRole('article', { name: title }),
  )
  // Nothing ran on it, so nothing is said there.
  expect(await gh<unknown[]>('GET', `/repos/${repo}/issues/${number}/comments`)).toEqual([])
})
