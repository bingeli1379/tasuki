import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'

const created: string[] = []

// The board may lag behind writes (D54), so reload until the card is listed. Each round waits
// for the board request itself: on Jira it takes about a second, one search per column.
const reloadUntilVisible = async (page: Page, card: Locator): Promise<void> => {
  await expect(async () => {
    await Promise.all([page.waitForResponse('**/api/boards/*/board'), page.reload()])
    await expect(card).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 20_000 })
}

// A whole run leaves some thirty items on KAN, the dispatch one with its tasks: one at a time
// they took longer than the hook's 30 seconds, so they go a few at once, with time to spare.
test.afterAll(async () => {
  if (!test.info().project.name.startsWith('jira')) return
  test.setTimeout(120_000)
  const { JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN } = process.env
  const auth = Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64')
  const left = [...created]
  const remove = async (): Promise<void> => {
    for (let ref = left.shift(); ref !== undefined; ref = left.shift())
      await fetch(`${JIRA_BASE_URL}/rest/api/3/issue/${ref}?deleteSubtasks=true`, {
        method: 'DELETE',
        headers: { Authorization: `Basic ${auth}` },
      })
  }
  await Promise.all([remove(), remove(), remove(), remove()])
})

// A test that times out has lost its own request context by the time its finally runs, and
// a pause left on would fail every test after it.
test.afterEach(async ({ request }) => {
  await request.post('/api/engine/resume')
})

test('a new item shows up in To Do and is still there after a reload', async ({
  page,
  request,
}) => {
  const title = `e2e ${Date.now()}`
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await expect(toDo).toBeVisible()

  await page.getByRole('button', { name: 'New item' }).click()
  const dialog = page.getByRole('dialog', { name: 'New item' })
  await dialog.getByLabel('Title').fill(title)
  // The same editor as in the item detail, so formatting is markdown from the start.
  const editor = dialog.getByLabel('Body')
  // Anywhere in the box, not only its first line, puts the cursor in the editor.
  await editor.click({ position: { x: 20, y: 140 } })
  await expect(editor).toBeFocused()
  await page.keyboard.type('first line')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('second line ')
  await dialog.getByRole('button', { name: 'Bold' }).click()
  await expect(editor).toBeFocused()
  await page.keyboard.type('loud')
  // A click beside it or Escape keeps what was typed: only Cancel or the X throw it away.
  await page.mouse.click(5, 5)
  await page.keyboard.press('Escape')
  await expect(dialog.getByLabel('Title')).toHaveValue(title)
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(dialog).toBeHidden()

  const card = toDo.getByRole('article', { name: title })
  await expect(card).toContainText('first line\nsecond line')
  const ref = (await card.getByText(/^[A-Z][A-Z0-9]*-\d+$/).textContent()) ?? ''
  expect(ref).not.toBe('')
  created.push(ref)
  const stored = (await (await request.get(`/api/boards/main/items/${ref}`)).json()) as {
    item: { body: string }
  }
  expect(stored.item.body).toBe('first line\nsecond line **loud**')

  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))
})

// On Jira a create takes seconds, long enough for a read of the board to come back first and
// list the new item already.
test('a new item read back before its create returns is on the board once', async ({ page }) => {
  const title = `e2e once ${Date.now()}`
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await expect(toDo).toBeVisible()
  await page.route('**/api/boards/*/items', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const res = await route.fetch()
    await page.waitForResponse(
      async (r) => r.url().endsWith('/board') && (await r.text()).includes(title),
      { timeout: 20_000 },
    )
    const { ref } = (await res.json()) as { ref: string }
    created.push(ref)
    await route.fulfill({ response: res })
  })

  await page.getByRole('button', { name: 'New item' }).click()
  const dialog = page.getByRole('dialog', { name: 'New item' })
  await dialog.getByLabel('Title').fill(title)
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(dialog).toBeHidden({ timeout: 25_000 })
  await expect(toDo.getByRole('article', { name: title })).toHaveCount(1)
})

const createThroughApi = async (request: APIRequestContext, title: string): Promise<string> => {
  const res = await request.post('/api/boards/main/items', { data: { title, body: '' } })
  expect(res.ok()).toBe(true)
  const { ref } = (await res.json()) as { ref: string }
  created.push(ref)
  return ref
}

test('dragging an item to another column moves it, and it stays there', async ({
  page,
  request,
}) => {
  const title = `e2e drag ${Date.now()}`
  await createThroughApi(request, title)
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  // Someone picks it up: no rule watches Refining, so the engine leaves it there (D113).
  const refining = page.getByRole('region', { name: /^Refining/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  await toDo.getByRole('article', { name: title }).dragTo(refining)
  await expect(refining.getByRole('article', { name: title })).toBeVisible()
  await expect(toDo.getByRole('article', { name: title })).toHaveCount(0)

  await reloadUntilVisible(page, refining.getByRole('article', { name: title }))
})

test('a card moved to a column goes to its bottom, and a drag inside one reorders it (D115)', async ({
  page,
  request,
}) => {
  const stamp = Date.now()
  const x = `e2e rank x ${stamp}`
  const y = `e2e rank y ${stamp}`
  const z = `e2e rank z ${stamp}`
  const refs: Record<string, string> = {}
  for (const title of [x, y, z]) refs[title] = await createThroughApi(request, title)
  // Created x, y, z: moved y, then x, then z, they line up in the order they arrived.
  for (const title of [y, x, z]) {
    const res = await request.post(`/api/boards/main/items/${refs[title]}/transition`, {
      data: { from: 'to-do', to: 'refining' },
    })
    expect(res.ok()).toBe(true)
  }
  await page.goto('/')
  const refining = page.getByRole('region', { name: /^Refining/ })
  const order = async (): Promise<string[]> =>
    (
      await refining
        .getByRole('article')
        .evaluateAll((cards) => cards.map((c) => c.getAttribute('aria-label') ?? ''))
    ).filter((t) => [x, y, z].includes(t))
  await expect(async () => {
    await Promise.all([page.waitForResponse('**/api/boards/*/board'), page.reload()])
    expect(await order()).toEqual([y, x, z])
  }).toPass({ timeout: 20_000 })

  // z dropped on the top half of y goes just before it.
  await refining
    .getByRole('article', { name: z })
    .dragTo(refining.getByRole('article', { name: y }), { targetPosition: { x: 40, y: 8 } })
  await expect.poll(order).toEqual([z, y, x])
  await expect(async () => {
    await Promise.all([page.waitForResponse('**/api/boards/*/board'), page.reload()])
    expect(await order()).toEqual([z, y, x])
  }).toPass({ timeout: 20_000 })
})

test('a code block in a body copies with one click', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const title = `e2e copy ${Date.now()}`
  const res = await request.post('/api/boards/main/items', {
    data: { title, body: 'Run this:\n\n```sh\npnpm dev --filter web\n```' },
  })
  const { ref } = (await res.json()) as { ref: string }
  created.push(ref)
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))
  await toDo.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('.code-block').hover()
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('pnpm dev --filter web\n')
})

test('two stations on one tracker status keep the item apart, and the tracker still wins', async ({
  page,
  request,
}, info) => {
  test.skip(info.project.name === 'jira-direct', 'every station has a status of its own there')
  const title = `e2e shared ${Date.now()}`
  const ref = await createThroughApi(request, title)
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  const splitDone = page.getByRole('region', { name: /^Split Done/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  // Split Done is the last column, past the edge of the window, so not a drag.
  await toDo.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to' }).click()
  await page.getByRole('menuitem', { name: 'Split Done', exact: true }).click()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(splitDone.getByRole('article', { name: title })).toBeVisible()
  await reloadUntilVisible(page, splitDone.getByRole('article', { name: title }))
  await expect(toDo.getByRole('article', { name: title })).toHaveCount(0)
  if (info.project.name !== 'jira') return

  // Jira only holds the shared status; moving the card there takes it off both stations.
  const { JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN } = process.env
  const keys: Record<string, string> = JSON.parse(String(process.env['JIRA_TEST_ITEM_STATUSES']))
  const headers = {
    Authorization: `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64')}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }
  const issue = `${JIRA_BASE_URL}/rest/api/3/issue/${ref}`
  const status = (await (await fetch(`${issue}?fields=status`, { headers })).json()) as {
    fields: { status: { id: string } }
  }
  expect(status.fields.status.id).toBe(keys['refining'])
  const { transitions } = (await (await fetch(`${issue}/transitions`, { headers })).json()) as {
    transitions: { id: string; to: { id: string } }[]
  }
  const toDone = transitions.find((t) => t.to.id === keys['done'])
  expect(toDone).toBeDefined()
  const moved = await fetch(`${issue}/transitions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ transition: { id: toDone?.id } }),
  })
  expect(moved.ok).toBe(true)
  const done = page.getByRole('region', { name: /^Done/ })
  await reloadUntilVisible(page, done.getByRole('article', { name: title }))
  await expect(splitDone.getByRole('article', { name: title })).toHaveCount(0)
})

test('moving an item someone else already moved says where it went', async ({ page, request }) => {
  const title = `e2e conflict ${Date.now()}`
  const ref = await createThroughApi(request, title)
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  // Someone else moves it while this page still shows it in To Do.
  const behind = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'needs-answers' },
  })
  expect(behind.ok()).toBe(true)

  // Moving without dragging is in the item's More menu.
  await toDo.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to' }).click()
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click()

  // exact: the toast also renders a hidden copy for screen readers, prefixed "Notification".
  await expect(
    page.getByText(`${ref} was just moved by someone else`, { exact: true }),
  ).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()
  await expect(
    page.getByRole('region', { name: /^Needs Answers/ }).getByRole('article', { name: title }),
  ).toBeVisible()
  await expect(
    page.getByRole('region', { name: /^Done/ }).getByRole('article', { name: title }),
  ).toHaveCount(0)
})

test('a status added in the config is a column, marked by who handles it, with its own buttons', async ({
  page,
  request,
}) => {
  const title = `e2e triage ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'triage' },
  })
  expect(moved.ok()).toBe(true)
  await page.goto('/')
  const triage = page.getByRole('region', { name: /^Triage/ })
  await reloadUntilVisible(page, triage.getByRole('article', { name: title }))
  await expect(triage.getByRole('img', { name: 'Waiting for a person' })).toBeVisible()
  await expect(
    page
      .getByRole('region', { name: /^Ready to Split/ })
      .getByRole('img', { name: 'An agent picks items up from here on its own' }),
  ).toBeVisible()
  await expect(page.getByRole('region', { name: /^To Do/ }).getByRole('img')).toHaveCount(0)

  await triage.getByRole('button', { name: title, exact: true }).click()
  const detail = page.getByRole('dialog')
  await detail.getByRole('button', { name: '→ Ready to Split' }).click()
  await expect(detail).toBeHidden()
  // The split rule picks it up from there.
  const stored = (await (await request.get(`/api/boards/main/items/${ref}`)).json()) as {
    item: { status: string }
  }
  expect(['ready-to-split', 'splitting', 'split-review']).toContain(stored.item.status)
})

test('a card moved behind an open dialog does not fly over it', async ({ page, request }) => {
  const open = `e2e under dialog ${Date.now()}`
  const behind = `${open} behind`
  await createThroughApi(request, open)
  const ref = await createThroughApi(request, behind)
  await page.addInitScript(() => {
    const flights: string[] = []
    Object.assign(window, { flights })
    const start = document.startViewTransition?.bind(document)
    if (start === undefined) return
    document.startViewTransition = (update) => {
      flights.push('started')
      return start(update)
    }
  })
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: behind }))
  await toDo.getByRole('button', { name: open, exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()

  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'triage' },
  })
  expect(moved.ok()).toBe(true)
  // The board behind the dialog takes the move on its next read, without a flight.
  await expect(
    page.locator('section[aria-labelledby="column-triage"]').getByLabel(behind, { exact: true }),
  ).toBeAttached({ timeout: 20_000 })
  const flights = await page.evaluate(() => (window as unknown as { flights: string[] }).flights)
  expect(flights).toEqual([])
})

test('an AI review station sends the item where the outcome the agent picked goes', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const approved = `e2e ai review ${Date.now()}`
  // The fake runner reports the rule's first outcome unless the title names another.
  const changes = `${approved} [fake:changes]`
  const refs = [await createThroughApi(request, approved), await createThroughApi(request, changes)]
  for (const ref of refs) {
    const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
      data: { from: 'to-do', to: 'ai-review' },
    })
    expect(moved.ok()).toBe(true)
  }

  await page.goto('/')
  await expect(
    page
      .getByRole('region', { name: /^AI Review/ })
      .getByRole('img', { name: 'An agent picks items up from here on its own' }),
  ).toBeVisible()
  const inReview = page.getByRole('region', { name: /^In Review/ })
  await expect(inReview.getByRole('article', { name: approved, exact: true })).toBeVisible({
    timeout: 90_000,
  })
  await inReview.getByRole('button', { name: approved, exact: true }).click()
  const dialog = page.getByRole('dialog')
  const run = dialog.getByRole('listitem', { name: 'Run ai-review attempt 1' })
  await expect(run).toContainText('succeeded')
  await expect(run).toContainText(/AI Review\s*→\s*to\s*In Review/)
  await expect(dialog.getByRole('article', { name: 'Comment by Agent' })).toContainText(
    'The fake runner reviewed this and says succeeded.',
  )
  await expect(dialog.getByRole('listitem', { name: 'Run ai-review attempt 1' })).toContainText(
    /succeeded[\s\S]*AI Review\s*→\s*to\s*In Review/,
  )

  // The other one went the other way. Rule execute picks it up from there and sends it on,
  // so the Run is what says where it went.
  await expect(async () => {
    const detail = (await (await request.get(`/api/boards/main/items/${refs[1]}`)).json()) as {
      runs: { rule: string; outcome?: string; from?: string; to?: string }[]
    }
    expect(detail.runs.find((r) => r.rule === 'ai-review')).toMatchObject({
      outcome: 'changes',
      from: 'ai-review',
      to: 'in-progress',
    })
  }).toPass({ timeout: 90_000 })
})

test('open an item, edit it in markdown with an image, comment, and find it all after a reload', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000)
  const title = `e2e detail ${Date.now()}`
  await createThroughApi(request, title)
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  // Anywhere on the card opens it, not only the title.
  await toDo.getByRole('article', { name: title }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: title })).toBeVisible()

  await dialog.getByLabel('Attach a file').setInputFiles({
    name: 'dot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    ),
  })
  await expect(dialog.getByRole('link', { name: 'dot.png' })).toBeVisible()

  await dialog.getByRole('button', { name: 'Edit' }).click()
  const editor = dialog.getByLabel('Body')
  // A toolbar button hands focus back to the editor a frame later; wait before typing on.
  const bold = async (): Promise<void> => {
    // The body's toolbar, above the comment box's own.
    await dialog.getByRole('button', { name: 'Bold' }).first().click()
    await expect(editor).toBeFocused()
  }
  await editor.click()
  await page.keyboard.type('Needs ')
  await bold()
  await page.keyboard.type('care')
  await bold()
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('second line')
  await page.keyboard.press('Enter')
  await dialog.getByRole('button', { name: 'Insert dot.png' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()

  const image = dialog.locator('.markdown img')
  // On Jira a save is several round trips (re-read, image media id, write, read back).
  await expect(dialog.getByRole('button', { name: 'Edit' })).toBeVisible({ timeout: 20_000 })
  await expect(dialog.locator('.markdown strong')).toHaveText('care')
  await expect(dialog.locator('.markdown br:not(.ProseMirror-trailingBreak)')).toHaveCount(1)
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)

  // Typed is what shows: a line starting with > stays text, not a quote.
  await dialog.getByLabel('Add a comment').fill('>=22.12 is fine')
  await dialog.getByRole('button', { name: 'Comment', exact: true }).click()
  // The author is "You" on sqlite and the Jira account's name on Jira.
  await expect(dialog.getByRole('article', { name: /^Comment by / })).toContainText(
    '>=22.12 is fine',
  )
  // The thread folds away and back; adding a comment stays at hand either way.
  await dialog.getByRole('button', { name: '1 comment · Hide' }).click()
  await expect(dialog.getByRole('article', { name: /^Comment by / })).toBeHidden()
  await expect(dialog.getByLabel('Add a comment')).toBeVisible()
  await dialog.getByRole('button', { name: '1 comment · Show' }).click()
  await expect(dialog.getByRole('article', { name: /^Comment by / })).toBeVisible()

  await page.reload()
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))
  await toDo.getByRole('button', { name: title, exact: true }).click()
  await expect(dialog.locator('.markdown strong')).toHaveText('care')
  await expect(dialog.locator('.markdown img')).toBeVisible()
  await expect(dialog.getByRole('article', { name: /^Comment by / })).toContainText(
    '>=22.12 is fine',
  )
  // One's own note can be taken back, after a second click.
  await dialog.getByRole('button', { name: 'Delete comment' }).click()
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(dialog.getByText('No comments yet.')).toBeVisible()

  // An image the body still shows is not deleted; a file nothing shows is, after asking.
  await dialog.getByRole('button', { name: 'Delete dot.png', exact: true }).click()
  await dialog.getByRole('button', { name: 'Delete dot.png for good' }).click()
  await expect(dialog.getByText(/body still shows dot\.png/)).toBeVisible({ timeout: 20_000 })
  await expect(dialog.getByRole('link', { name: 'dot.png' })).toBeVisible()
  await dialog.getByLabel('Attach a file').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('notes'),
  })
  await expect(dialog.getByRole('link', { name: 'notes.txt' })).toBeVisible({ timeout: 20_000 })
  await dialog.getByRole('button', { name: 'Delete notes.txt', exact: true }).click()
  await dialog.getByRole('button', { name: 'Delete notes.txt for good' }).click()
  await expect(dialog.getByRole('link', { name: 'notes.txt' })).toHaveCount(0, { timeout: 20_000 })
  await expect(
    dialog
      .getByRole('listitem', { name: /^Activity by / })
      .filter({ hasText: 'Deleted attachment notes.txt.' }),
  ).toBeVisible()
})

test('an item dragged to Ready to Split is split, approved, executed, and accepted', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const title = `e2e split ${Date.now()}`
  await createThroughApi(request, title)
  // How each card flight went: two cards of one name abort it, without an error on the page.
  await page.addInitScript(() => {
    const flights: string[] = []
    Object.assign(window, { flights })
    const start = document.startViewTransition?.bind(document)
    if (start === undefined) return
    document.startViewTransition = (update) => {
      const t = start(update)
      t.ready.then(
        () => flights.push('played'),
        () => flights.push('aborted'),
      )
      return t
    }
  })
  await page.goto('/')
  const toDo = page.getByRole('region', { name: /^To Do/ })
  await reloadUntilVisible(page, toDo.getByRole('article', { name: title }))

  await toDo
    .getByRole('article', { name: title })
    .dragTo(page.getByRole('region', { name: /^Ready to Split/ }))

  // The board reads itself again on its own; nobody reloads from here on.
  const splitting = page.getByRole('region', { name: /^Splitting/ })
  const card = splitting.getByRole('article', { name: title })
  await expect(card).toBeVisible({ timeout: 60_000 })
  await expect(card.getByText('Running')).toBeVisible()

  const review = page.getByRole('region', { name: /^Split Review/ })
  await expect(review.getByRole('article', { name: title })).toBeVisible({ timeout: 60_000 })
  await expect(review.getByRole('article', { name: title }).getByText('Running')).toHaveCount(0)
  // The engine's moves flew the card across, none aborted (the drop itself does not fly).
  const flights = await page.evaluate(() => (window as unknown as { flights: string[] }).flights)
  expect(flights).toContain('played')
  expect(flights).not.toContain('aborted')

  await review.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  const run = dialog.getByRole('listitem', { name: 'Run split attempt 1' })
  await expect(run).toContainText('succeeded')
  // Where it was claimed from and where the engine moved it.
  await expect(run).toContainText(/Ready to Split\s*→\s*to\s*Split Review/)
  // The engine's comment on it says the same, so it is not shown again among the comments.
  await expect(dialog.getByRole('article', { name: 'Comment by Engine' })).toHaveCount(0)
  // The agent finished rather than asked, so there is nothing to answer.
  await expect(dialog.getByLabel('Add a comment')).toBeVisible()
  await expect(dialog.getByRole('button', { name: /^Answer and send to/ })).toHaveCount(0)

  // The fake runner made two tasks, the second waiting for the first.
  await expect(dialog.getByRole('listitem', { name: /^Task / })).toHaveCount(2)
  await expect(dialog.getByRole('listitem', { name: 'Task Prepare' })).toContainText('To Do')
  await expect(dialog.getByRole('listitem', { name: 'Task Build' })).toContainText(
    /Waits for [A-Z]+-\d+ Prepare/,
  )
  await dialog.getByRole('button', { name: '→ In Progress' }).click()
  await expect(dialog).toBeHidden()

  // Rule execute picks it up where it is and walks both tasks to done.
  const inProgress = page.getByRole('region', { name: /^In Progress/ })
  await expect(inProgress.getByRole('article', { name: title }).getByText('Running')).toBeVisible({
    timeout: 60_000,
  })
  const inReview = page.getByRole('region', { name: /^In Review/ })
  await expect(inReview.getByRole('article', { name: title })).toContainText('2/2 tasks', {
    timeout: 60_000,
  })
  // Gone from where it ran at once: the running ring's endless animation once held the
  // leaving card there for its full 3 seconds.
  await expect(inProgress.getByRole('article', { name: title })).toHaveCount(0, { timeout: 500 })

  await inReview.getByRole('button', { name: title, exact: true }).click()
  await expect(dialog.getByRole('listitem', { name: 'Run execute attempt 1' })).toContainText(
    'succeeded',
  )
  await expect(dialog.getByRole('listitem', { name: 'Task Build' })).toContainText('Done')
  // Each move the agent made left its reason on the task (D67).
  await dialog.getByRole('listitem', { name: 'Task Build' }).getByRole('button').click()
  const task = page.getByRole('dialog').last()
  // What the agent did to it is on the task's own timeline, newest first.
  await expect(task.getByRole('listitem', { name: 'Activity by Engine' })).toHaveCount(3)
  await expect(task.getByRole('listitem', { name: 'Activity by Engine' }).first()).toContainText(
    /The agent moved it\s*In Review\s*→\s*to\s*Done/,
  )
  await task.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await dialog.getByRole('button', { name: '→ Done' }).click()
  await expect(dialog).toBeHidden()
  await reloadUntilVisible(
    page,
    page.getByRole('region', { name: /^Done/ }).getByRole('article', { name: title }),
  )
})

test('tasks are fixed by hand in split review, and a task done by hand counts', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const title = `e2e fix tasks ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const move = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(move.ok()).toBe(true)
  await page.goto('/')
  const review = page.getByRole('region', { name: /^Split Review/ })
  await expect(review.getByRole('article', { name: title })).toBeVisible({ timeout: 60_000 })
  await expect(review.getByRole('article', { name: title }).getByText('Running')).toHaveCount(0)

  await review.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog').first()
  const task = page.getByRole('dialog').last()
  await expect(dialog.getByRole('listitem', { name: /^Task / })).toHaveCount(2)

  // Drop the first task: the second one no longer waits for it.
  await dialog.getByRole('listitem', { name: 'Task Prepare' }).getByRole('button').click()
  await task.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Delete task' }).click()
  await task.getByRole('button', { name: 'Delete for good' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(dialog.getByRole('listitem', { name: /^Task / })).toHaveCount(1)
  await expect(dialog.getByRole('listitem', { name: 'Task Build' })).not.toContainText('Waits for')

  // Rename the other, then do it by hand.
  await dialog.getByRole('listitem', { name: 'Task Build' }).getByRole('button').click()
  await task.getByRole('button', { name: 'Edit' }).click()
  await task.getByLabel('Title').fill('Build by hand')
  await task.getByRole('button', { name: 'Save' }).click()
  await expect(task.getByRole('heading', { name: 'Build by hand' })).toBeVisible()
  await task.getByRole('button', { name: 'Take over' }).click()
  await expect(task.getByRole('button', { name: 'Hand back' })).toBeVisible()
  await task.getByLabel('Add a comment').fill('Doing this one myself.')
  await task.getByRole('button', { name: 'Comment', exact: true }).click()
  // Taking it over left its own line too (D74).
  await expect(
    task
      .getByRole('article', { name: /^Comment by / })
      .filter({ hasText: 'Doing this one myself.' }),
  ).toBeVisible()
  await expect(
    task
      .getByRole('listitem', { name: /^Activity by / })
      .filter({ hasText: /Moved\s*To Do\s*→\s*to\s*Manual/ }),
  ).toBeVisible()
  await task.getByRole('button', { name: 'Mark done' }).click()
  await expect(task.getByRole('button', { name: 'Hand back' })).toHaveCount(0)
  await task.getByRole('button', { name: 'Close' }).click()
  await expect(dialog.getByRole('listitem', { name: 'Task Build by hand' })).toContainText('Done')

  // Nothing is left for the agent, so execute succeeds at once.
  await dialog.getByRole('button', { name: '→ In Progress' }).click()
  await expect(dialog).toBeHidden()
  const inReview = page.getByRole('region', { name: /^In Review/ })
  await expect(inReview.getByRole('article', { name: title })).toContainText('1/1 tasks', {
    timeout: 60_000,
  })
})

test('a blocked item carries on once its manual task is done, and finished work sent back with a note gets a task for it', async ({
  page,
  request,
}) => {
  test.setTimeout(300_000)
  const title = `e2e rework ${Date.now()} [fake:manual]`
  const ref = await createThroughApi(request, title)
  const move = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(move.ok()).toBe(true)
  await page.goto('/')
  const card = (column: RegExp) =>
    page.getByRole('region', { name: column }).getByRole('article', { name: title })
  const open = async (column: RegExp) => {
    await expect(card(column)).toBeVisible({ timeout: 90_000 })
    await expect(card(column).getByText('Running')).toHaveCount(0, { timeout: 30_000 })
    await page
      .getByRole('region', { name: column })
      .getByRole('button', { name: title, exact: true })
      .click()
  }
  const dialog = page.getByRole('dialog').first()
  const task = page.getByRole('dialog').last()

  await open(/^Split Review/)
  await dialog.getByRole('button', { name: '→ In Progress' }).click()
  await expect(dialog).toBeHidden()

  // Execute does Prepare and stops at the manual Build.
  await open(/^Blocked/)
  await dialog.getByRole('listitem', { name: 'Task Build' }).getByRole('button').click()
  await task.getByRole('button', { name: 'Mark done' }).click()
  await expect(task.getByRole('button', { name: 'Mark done' })).toHaveCount(0)
  await task.getByRole('button', { name: 'Close' }).click()
  await dialog.getByRole('button', { name: 'Close' }).click()

  // Nothing manual is left, so the engine picks it up again and finishes.
  await open(/^In Review/)
  await expect(
    dialog.getByRole('listitem', { name: 'Activity by Engine' }).filter({
      hasText: /Moved\s*Blocked\s*→\s*to\s*In Progress\s*no task is manual any more\./,
    }),
  ).toBeVisible()
  await dialog.getByLabel('Add a comment').fill('Build is missing the error page.')
  await dialog.getByRole('button', { name: 'Comment', exact: true }).click()
  await expect(
    dialog.getByRole('article').getByText('Build is missing the error page.'),
  ).toBeVisible()
  await dialog.getByRole('button', { name: '→ In Progress' }).click()
  await expect(dialog).toBeHidden({ timeout: 30_000 })

  // Execute makes a new task from the note and does it; the done ones stay done (D123).
  await open(/^In Review/)
  await dialog.getByRole('listitem', { name: 'Task Rework' }).getByRole('button').click()
  await expect(task).toContainText('Build is missing the error page.')
  await task.getByRole('button', { name: 'Close' }).click()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(card(/^In Review/)).toContainText('3/3 tasks')
})

test('a dispatch rule runs each task on its own, and Stop on a task ends only that one', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const title = `e2e dispatch ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const split = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(split.ok()).toBe(true)
  await page.goto('/')
  const card = (column: RegExp) =>
    page.getByRole('region', { name: column }).getByRole('article', { name: title })
  await expect(card(/^Split Review/)).toBeVisible({ timeout: 60_000 })
  await expect(card(/^Split Review/).getByText('Running')).toHaveCount(0, { timeout: 30_000 })

  // The fake worker hangs on the task whose title says so.
  await page
    .getByRole('region', { name: /^Split Review/ })
    .getByRole('button', { name: title, exact: true })
    .click()
  const dialog = page.getByRole('dialog').first()
  const task = page.getByRole('dialog').last()
  await dialog.getByRole('listitem', { name: 'Task Prepare' }).getByRole('button').click()
  await task.getByRole('button', { name: 'Edit' }).click()
  await task.getByLabel('Title').fill('Prepare [fake:hang]')
  await task.getByRole('button', { name: 'Save' }).click()
  await expect(task.getByRole('heading', { name: 'Prepare [fake:hang]' })).toBeVisible()
  await task.getByRole('button', { name: 'Close' }).click()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()

  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'split-review', to: 'parallel' },
  })
  expect(moved.ok()).toBe(true)
  await expect(card(/^Parallel/).getByText('Running')).toBeVisible({ timeout: 60_000 })
  await page
    .getByRole('region', { name: /^Parallel/ })
    .getByRole('button', { name: title, exact: true })
    .click()
  await expect(dialog.getByRole('listitem', { name: /^Run dispatch attempt 1/ })).toContainText(
    'Prepare [fake:hang]',
  )
  await dialog
    .getByRole('listitem', { name: 'Task Prepare [fake:hang]' })
    .getByRole('button')
    .click()
  await task.getByRole('button', { name: 'Stop' }).click()
  // Stopped, the person has it: manual, and nothing put the item on hold.
  await expect(task.getByRole('button', { name: 'Hand back' })).toBeVisible()
  await expect(
    task.getByRole('listitem', { name: /^Activity by / }).filter({
      hasText: /Moved\s*In Progress\s*→\s*to\s*Manual\s*stopped the agent and took it over\./,
    }),
  ).toBeVisible()
  await task.getByRole('button', { name: 'Mark done' }).click()
  await expect(task.getByRole('button', { name: 'Hand back' })).toHaveCount(0)
  await task.getByRole('button', { name: 'Close' }).click()
  await expect(dialog.getByText('On hold', { exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()

  // Build waited for Prepare; its own agent does it, then the engine sends the item on.
  await expect(card(/^In Review/)).toContainText('2/2 tasks', { timeout: 90_000 })
})

test('Stop ends a running agent and holds the item; released, it starts over', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const title = `e2e stop ${Date.now()} [fake:hang]`
  const ref = await createThroughApi(request, title)
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(moved.ok()).toBe(true)
  await page.goto('/')
  const splitting = page.getByRole('region', { name: /^Splitting/ })
  const card = splitting.getByRole('article', { name: title })
  await expect(card.getByText('Running')).toBeVisible({ timeout: 60_000 })

  await splitting.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Stop' }).click()
  await expect(dialog.getByText('On hold', { exact: true })).toBeVisible()
  // The detail follows the Run until the engine has ended it.
  await expect(dialog.getByRole('listitem', { name: 'Run split attempt 1' })).toContainText(
    'cancelled',
    { timeout: 30_000 },
  )
  await dialog.getByRole('button', { name: 'Close' }).click()
  // While a dialog is open the board is hidden from the accessibility tree, and any check on
  // a card would pass on finding no card at all.
  await expect(dialog).toBeHidden()

  // Nothing moved: the card stays in Splitting, on hold, with no agent on it.
  await expect(card.getByText('Running')).toHaveCount(0, { timeout: 30_000 })
  await expect(card.getByText('On hold', { exact: true })).toBeVisible()
  await splitting.getByRole('button', { name: title, exact: true }).click()
  await expect(dialog.getByRole('listitem', { name: 'Run split attempt 1' })).toContainText(
    'cancelled',
  )

  await dialog.getByRole('button', { name: 'Release' }).click()
  await expect(dialog.getByRole('button', { name: 'Hold' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()
  // Back to Ready to Split and claimed again: a fresh Run hangs like the first.
  await expect(card.getByText('On hold', { exact: true })).toHaveCount(0, { timeout: 30_000 })
  await expect(card.getByText('Running')).toBeVisible({ timeout: 60_000 })

  // Leaves no hanging agent behind for the tests after this one.
  expect((await request.post(`/api/boards/main/items/${ref}/stop`)).ok()).toBe(true)
})

// Last: the pause holds back every test on this engine.
test('a paused engine starts nothing; resumed, it picks the waiting item up', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  await page.goto('/')
  await page.getByRole('button', { name: 'Pause' }).click()
  await page.getByRole('menuitem', { name: 'Pause', exact: true }).click()
  await expect(page.getByText('The engine is paused')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible()

  const title = `e2e pause ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(moved.ok()).toBe(true)
  const waiting = page
    .getByRole('region', { name: /^Ready to Split/ })
    .getByRole('article', { name: title })
  await reloadUntilVisible(page, waiting)
  await expect(page.getByText('The engine is paused')).toBeVisible()
  // Several rounds of the 2-second poll go by without a Run.
  await page.waitForTimeout(8_000)
  await expect(waiting).toBeVisible()
  await expect(waiting.getByText('Running')).toHaveCount(0)

  await page.getByRole('button', { name: 'Resume' }).click()
  await expect(page.getByText('The engine is paused')).toHaveCount(0)
  await expect(
    page.getByRole('region', { name: /^Split Review/ }).getByRole('article', { name: title }),
  ).toBeVisible({ timeout: 90_000 })
})

test('an item a failed Run moved is marked until a person moves it on', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const title = `e2e fails [fake:failed] ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(moved.ok()).toBe(true)
  await page.goto('/')
  const card = page.getByRole('region', { name: /^Blocked/ }).getByRole('article', { name: title })
  await expect(card).toBeVisible({ timeout: 90_000 })
  await expect(card.getByText('Failed', { exact: true })).toBeVisible()
  await expect(card).toHaveClass(/agent-failed/)

  // Moved on from the board, the mark goes with the move, not a refresh later.
  await page
    .getByRole('region', { name: /^Blocked/ })
    .getByRole('button', { name: title, exact: true })
    .click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to' }).click()
  await page.getByRole('menuitem', { name: 'Refining', exact: true }).click()
  await dialog.getByRole('button', { name: 'Close' }).click()
  const again = page
    .getByRole('region', { name: /^Refining/ })
    .getByRole('article', { name: title })
  await expect(again).toBeVisible()
  await expect(again.getByText('Failed', { exact: true })).toHaveCount(0, { timeout: 1_000 })
  await expect(again).not.toHaveClass(/agent-failed/, { timeout: 1_000 })
  await reloadUntilVisible(page, again)
  await expect(again).not.toHaveClass(/agent-failed/)
})

test('an agent that asked carries on once a person answers on the item (D122)', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  const title = `e2e asks [fake:needs_input] ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'ready-to-split' },
  })
  expect(moved.ok()).toBe(true)
  await page.goto('/')
  const asking = page.getByRole('region', { name: /^Needs Answers/ })
  await expect(asking.getByRole('article', { name: title })).toBeVisible({ timeout: 90_000 })

  await asking.getByRole('button', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Answer the agent').fill('Use the blue one.')
  await dialog.getByRole('button', { name: 'Answer and send to Ready to Split' }).click()
  await expect(dialog).toBeHidden()

  // The fake asks again every time, so it comes back with a second Run behind it.
  await expect(asking.getByRole('article', { name: title })).toBeVisible({ timeout: 90_000 })
  await asking.getByRole('button', { name: title, exact: true }).click()
  await expect(dialog.getByRole('listitem', { name: /^Run split attempt/ })).toHaveCount(2)
  // The author is "You" on sqlite and the Jira account's name on Jira.
  await expect(
    dialog.getByRole('article', { name: /^Comment by / }).filter({ hasText: 'Use the blue one.' }),
  ).toBeVisible()
  await expect(
    dialog
      .getByRole('listitem', { name: /^Activity by / })
      .filter({ hasText: /Moved\s*Needs Answers\s*→\s*to\s*Ready to Split/ }),
  ).toBeVisible()
})

// W8 (D107): a call outside what the agent may do waits on the board. Approved, the agent
// carries on from where it was; denied, it asks on the item and the Run lists the refusal.
test('a call the agent asks about lights the card, and Approve or Deny on the item answers it', async ({
  page,
  request,
}) => {
  test.setTimeout(150_000)
  const approved = `e2e approve ${Date.now()} [fake:ask]`
  const denied = `e2e deny ${Date.now()} [fake:ask]`
  for (const title of [approved, denied]) {
    const ref = await createThroughApi(request, title)
    const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
      data: { from: 'to-do', to: 'ready-to-split' },
    })
    expect(moved.ok()).toBe(true)
  }
  await page.goto('/')
  const splitting = page.getByRole('region', { name: /^Splitting/ })
  for (const title of [approved, denied])
    await expect(
      splitting.getByRole('article', { name: title }).getByText('Waiting for you'),
    ).toBeVisible({ timeout: 60_000 })

  await splitting.getByRole('button', { name: approved, exact: true }).click()
  const dialog = page.getByRole('dialog')
  const asked = dialog.getByRole('region', { name: 'Waiting for you' })
  await expect(asked).toContainText('git push')
  await asked.getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByText('Allowed once: the agent carries on', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).first().click()
  await expect(
    page.getByRole('region', { name: /^Split Review/ }).getByRole('article', { name: approved }),
  ).toBeVisible({ timeout: 60_000 })

  await splitting.getByRole('button', { name: denied, exact: true }).click()
  await dialog
    .getByRole('region', { name: 'Waiting for you' })
    .getByRole('button', { name: 'Deny' })
    .click()
  await expect(
    page.getByText('Denied: the agent asks on the item instead', { exact: true }),
  ).toBeVisible()
  await expect(dialog.getByRole('listitem', { name: 'Run split attempt 1' })).toContainText(
    'needs_input',
    { timeout: 60_000 },
  )
  await expect(dialog.getByRole('list', { name: 'Refused to run split' })).toContainText(
    'Refused Bash: git push',
  )
})

test('clearing Done takes its cards off the board, and Show brings them back (D150)', async ({
  page,
  request,
}) => {
  const title = `e2e clear ${Date.now()}`
  const ref = await createThroughApi(request, title)
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: 'done' },
  })
  expect(moved.ok()).toBe(true)
  await page.goto('/')
  const done = page.getByRole('region', { name: /^Done/ })
  await reloadUntilVisible(page, done.getByRole('article', { name: title }))
  try {
    await done.getByRole('button', { name: 'Clear Done' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Clear' }).click()
    await expect(done.getByRole('article', { name: title })).toHaveCount(0)
    await expect(done.getByText(/\d+ cleared/)).toBeVisible()
    // Cleared for everyone, so it stays off after a reload.
    await Promise.all([page.waitForResponse('**/api/boards/*/board'), page.reload()])
    await expect(done.getByRole('article', { name: title })).toHaveCount(0)

    await done.getByRole('button', { name: 'Show' }).click()
    await expect(done.getByRole('article', { name: title })).toBeVisible()
    await expect(done.getByText(/\d+ cleared/)).toHaveCount(0)
  } finally {
    await request.post('/api/boards/main/board/clear-done', { data: { show: true } })
  }
})
