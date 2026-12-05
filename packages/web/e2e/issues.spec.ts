import { expect, test, type Locator, type Page } from '@playwright/test'

// PL2, PL3 (D154): issues come in from the test repo or project, and leave it closed. The
// project name says which one.
interface Remote {
  // The token's own account, as the board's people list it.
  me(): Promise<string>
  open(title: string, body: string, comment?: string, assignToMe?: boolean): Promise<number>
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
  const me = async () => (await send<{ login: string }>('GET', 'https://api.github.com/user')).login
  return {
    me,
    async open(title, body, comment, assignToMe = false) {
      const { number } = await send<{ number: number }>('POST', at, {
        title,
        body,
        ...(assignToMe ? { assignees: [await me()] } : {}),
      })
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
  const user = () => send<{ id: number; name: string }>('GET', `${base}/api/v4/user`)
  return {
    me: async () => (await user()).name,
    async open(title, body, comment, assignToMe = false) {
      const { iid } = await send<{ iid: number }>('POST', at, {
        title,
        description: body,
        ...(assignToMe ? { assignee_ids: [(await user()).id] } : {}),
      })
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

test('an open issue comes in at To Do, its thread on the card, and leaves closed with what the person wrote (D158)', async ({
  page,
}) => {
  // An issue to come in, a split to run, and GitHub to show the issue closed.
  test.setTimeout(120_000)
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
  // Asked what goes on the issue, the agents' summary offered; the person words it themselves.
  const asked = page.getByRole('dialog', { name: `Close #${number}` })
  const comment = asked.getByRole('textbox', { name: 'Comment' })
  await expect(comment).toHaveValue(
    /^Done in tasuki as [A-Z]+-\d+\.\n\n\*\*split\*\*: The fake runner reported succeeded\.$/,
  )
  await comment.fill('Fixed by hand, thanks.')
  // Asked from the detail, which closes so nothing sits over the question.
  await expect(dialog.filter({ hasText: 'Use the old API.' })).toHaveCount(0)
  await asked.getByRole('button', { name: 'Close issue' }).click()
  await expect(asked).toBeHidden()
  await expect(
    page.getByRole('region', { name: /^Done/ }).getByRole('article', { name: title }),
  ).toBeVisible()

  await expect.poll(() => issues.state(number), { timeout: 30_000 }).toBe('closed')
  expect(await issues.comments(number)).toEqual(['Mind the rate limit.', 'Fixed by hand, thanks.'])
})

test('every open issue comes in, and the board shows whose each is (D158)', async ({ page }) => {
  const issues = remote()
  const stamp = Date.now()
  const mine = `e2e mine ${stamp}`
  const nobodys = `e2e nobodys ${stamp}`
  await issues.open(mine, 'a', undefined, true)
  await issues.open(nobodys, 'b')
  const me = await issues.me()
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: mine }))
  await reloadUntilVisible(page, toDo.getByRole('article', { name: nobodys }))

  await page.getByRole('button', { name: 'Everyone' }).click()
  await page.getByRole('option', { name: me }).click()
  await page.keyboard.press('Escape')
  await expect(toDo.getByRole('article', { name: mine })).toBeVisible()
  await expect(toDo.getByRole('article', { name: nobodys })).toHaveCount(0)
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
