import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// W4a (D91): a status added on the settings page is a column on the board once saved. Added
// after the others, so no other test's columns move.
test('a status added on the settings page shows on the board once saved', async ({ page }) => {
  const name = `Spec Check ${Date.now()}`
  await page.goto('/')
  await expect(page.getByRole('region', { name: /^Refining/ })).toBeVisible()

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Workflow' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workflow' })
  await expect(dialog.getByRole('listitem', { name: 'Refining' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Add a status' }).click()
  const added = dialog.getByRole('listitem', { name: 'New status' })
  await added.getByLabel('Name').fill(name)
  const station = dialog.getByRole('listitem', { name })
  // The id follows the name until the status is saved.
  await expect(station.getByLabel('ID')).toHaveValue(name.toLowerCase().replaceAll(' ', '-'))
  // On Jira a status is one of the project's; KAN's Story type has Manual to spare.
  if (test.info().project.name === 'jira') {
    await station.getByLabel('Tracker status').click()
    await page.getByRole('option', { name: 'Manual' }).click()
  }
  await dialog.getByRole('button', { name: 'Save' }).click()

  await expect(dialog).toBeHidden()
  await expect(page.getByRole('region', { name: new RegExp(`^${name}`) })).toBeVisible()
})

test('an ID already taken is flagged as typed, and a new ID carries what points at it', async ({
  page,
}) => {
  const stamp = Date.now()
  const first = `Spec First ${stamp}`
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Workflow' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workflow' })
  const save = dialog.getByRole('button', { name: 'Save' })
  await dialog.getByRole('button', { name: 'Add a status' }).click()
  await dialog.getByRole('listitem', { name: 'New status' }).getByLabel('Name').fill(first)
  const station = dialog.getByRole('listitem', { name: first })
  await station.getByLabel('ID').fill('refining')
  await expect(station.getByText('Another status has this ID')).toBeVisible()
  await expect(save).toBeDisabled()
  await station.getByLabel('ID').fill(`spec-first-${stamp}`)
  await expect(station.getByText('Another status has this ID')).toBeHidden()
  await expect(save).toBeEnabled()

  // KAN's one spare status went to the test before; the rest needs stations of its own.
  if (test.info().project.name !== 'sqlite') {
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    return
  }
  const second = `Spec Second ${stamp}`
  await dialog.getByRole('button', { name: 'Add a status' }).click()
  await dialog.getByRole('listitem', { name: 'New status' }).getByLabel('Name').fill(second)
  await dialog.getByRole('listitem', { name: second }).getByLabel('Buttons').click()
  await page.getByRole('option', { name: first }).click()
  await page.keyboard.press('Escape')
  // Saved with the button still on the old ID, the server would refuse it.
  await station.getByLabel('ID').fill(`spec-renamed-${stamp}`)
  await save.click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('region', { name: new RegExp(`^${first}`) })).toBeVisible()
})

// W4b (D94): a save shows in the history with what it changed, and an older version restored
// into the form saves as a new one. A prompt, since the fake runner never reads it.
test('the history shows what a save changed, and restoring saves the older one again', async ({
  page,
}) => {
  const prompt = `Spec prompt ${Date.now()}`
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Workflow' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workflow' })
  const rule = dialog.getByRole('region', { name: 'Rules' }).getByRole('listitem').first()
  const id = await rule.getByLabel('Name').inputValue()
  await rule.getByLabel('Prompt').fill(prompt)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Workflow' }).click()
  await dialog.getByRole('button', { name: 'History' }).click()
  const newest = dialog.getByRole('region', { name: 'History' }).getByRole('listitem').first()
  await expect(newest.getByText('In use')).toBeVisible()
  await newest.getByText(`Rule ${id} prompt changed`).click()
  await expect(newest.getByText(prompt)).toBeVisible()
  const label = await newest.getAttribute('aria-label')
  const version = Number(label?.replace('Version ', ''))

  await dialog
    .getByRole('listitem', { name: `Version ${version - 1}` })
    .getByRole('button', { name: 'Restore' })
    .click()
  await expect(dialog.getByText(`Version ${version - 1} is in the form`)).toBeVisible()
  await expect(rule.getByLabel('Prompt')).not.toHaveValue(prompt)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Workflow' }).click()
  await dialog.getByRole('button', { name: 'History' }).click()
  const restored = dialog.getByRole('listitem', { name: `Version ${version + 1}` })
  await expect(restored.getByText('In use')).toBeVisible()
  await expect(restored.getByText(`Rule ${id} prompt changed`)).toBeVisible()
})

// W6a (D105): what the instance runs on is edited on the General page, saved in the store and
// followed at once. Put back as it was, since every other test polls on it.
test('the General page saves the poll interval and shows it again', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'General' }).click()
  const dialog = page.getByRole('dialog', { name: 'General' })
  const poll = dialog.getByLabel('Poll every (seconds)')
  const before = await poll.inputValue()
  await poll.fill('3')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()

  await page.reload()
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'General' }).click()
  await expect(poll).toHaveValue('3')
  await poll.fill(before)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
})

// W6b (D105, D106): the Tracker page shows the tracker in use with its own form; a token is
// never sent back, and saving with it left blank keeps the one in use, so the board still
// reads the tracker after.
test('the Tracker page shows the tracker in use and never its token', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Tracker' }).click()
  const dialog = page.getByRole('dialog', { name: 'Tracker' })
  if (test.info().project.name === 'jira') {
    await expect(dialog.getByText('Jira', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('group', { name: 'API token' })).toContainText(
      "Saved. The value can't be shown again.",
    )
    await expect(dialog.getByLabel('Project key')).toHaveValue(/\S/)
  } else {
    await expect(dialog.getByText('SQLite', { exact: true })).toBeVisible()
    await expect(dialog.getByLabel('Ref prefix')).toBeVisible()
  }
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await page.reload()
  await expect(page.getByRole('region', { name: /^Refining/ })).toBeVisible()
  await expect(page.getByText(/not matched to the tracker yet/)).toHaveCount(0)
})

// W7 (D107, D110): the Agents page lists the agents rules pick from, each with its runner's own
// form. A claude agent added in auto keeps its permissions and never shows its token again;
// the fake one the board tests run on stays as it was.
test('the Agents page adds a claude agent in auto and never shows its token', async ({
  page,
  request,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Agents' }).click()
  const dialog = page.getByRole('dialog', { name: 'Agents' })
  await expect(dialog.getByRole('button', { name: 'fake', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Add agent' }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('claude-auto')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  // A new agent starts from its plugin's defaults, like the built-in one.
  await expect(dialog.getByLabel('Permissions')).toContainText('Default mode')
  await expect(dialog.getByLabel('Allowed tools')).toHaveValue(/^Read\nEdit/)
  // Only the credential of the sign-in picked is asked for.
  await expect(dialog.getByLabel('OAuth token')).toHaveCount(0)
  await dialog.getByLabel('Permissions').click()
  await page.getByRole('option', { name: /^Auto/ }).click()
  await dialog.getByLabel('Sign-in').click()
  await page.getByRole('option', { name: 'A token from claude setup-token' }).click()
  await expect(dialog.getByLabel('API key')).toHaveCount(0)
  await dialog.getByLabel('OAuth token').fill('sk-ant-oat-e2e')
  // JSON is checked on leaving the field, and laid out once it parses.
  const settings = dialog.getByLabel('Settings', { exact: true })
  await settings.fill('{"permissions":{"deny":["Bash(rm:*)"],}}')
  await settings.blur()
  await expect(dialog.getByText(/in JSON at position/)).toBeVisible()
  await settings.fill('{"permissions":{"deny":["Bash(rm:*)"]}}')
  await settings.blur()
  await expect(dialog.getByText(/in JSON at position/)).toHaveCount(0)
  await expect(settings).toHaveValue(
    '{\n  "permissions": {\n    "deny": [\n      "Bash(rm:*)"\n    ]\n  }\n}',
  )
  // A secret of the agent's own, for an MCP server's ${GITHUB_TOKEN}.
  await dialog.getByRole('button', { name: 'Add variable' }).click()
  await dialog.getByRole('group', { name: 'New variable' }).getByLabel('Name').fill('GITHUB_TOKEN')
  await dialog.getByRole('group', { name: 'GITHUB_TOKEN' }).getByLabel('Value').fill('ghp-e2e')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved: the next Run uses it', { exact: true })).toBeVisible()
  // Saved, it closes like the other settings pages.
  await expect(dialog).toBeHidden()

  await page.reload()
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Agents' }).click()
  await dialog.getByRole('button', { name: 'claude-auto' }).click()
  await expect(dialog.getByLabel('Permissions')).toContainText('Auto')
  // Saved, it shows as saved; Replace brings back an empty box, blank keeping the saved one.
  await expect(dialog.getByRole('group', { name: 'OAuth token' })).toContainText(
    "Saved. The value can't be shown again.",
  )
  await dialog.getByRole('button', { name: 'Replace OAuth token' }).click()
  const token = dialog.getByLabel('OAuth token')
  await expect(token).toHaveValue('')
  await expect(token).toHaveAttribute('placeholder', /left blank, the saved one stays/)
  const saved = dialog.getByRole('group', { name: 'GITHUB_TOKEN' })
  await expect(saved).toContainText("Saved. The value can't be shown again.")
  await expect(saved.getByRole('textbox')).toHaveCount(0)
  expect(await (await request.get('/api/agents')).text()).not.toContain('ghp-e2e')
  // Taken off again, so the board tests keep running on the fake one alone.
  await dialog.getByRole('button', { name: 'Remove claude-auto' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved: the next Run uses it', { exact: true }).last()).toBeVisible()
  // The fake agent has no form; saving the page kept the options it was given.
  const { agents } = (await (await request.get('/api/agents')).json()) as {
    agents: { name: string; options: Record<string, unknown> }[]
  }
  expect(agents.map((a) => a.name)).not.toContain('claude-auto')
  expect(agents.find((a) => a.name === 'fake')?.options).toEqual({ seconds: 10 })
})

// D118: a plugin from a git repository is fetched on save, shows the commit it is on, and is
// fetched again on asking. A repository on this machine stands in for GitHub.
test('an agent plugin from a git repository is fetched, and updated on asking', async ({
  page,
  request,
}) => {
  const repo = mkdtempSync(join(tmpdir(), 'tasuki-e2e-skills-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  const skill = (text: string) => {
    mkdirSync(join(repo, 'skills', 'hello'), { recursive: true })
    writeFileSync(
      join(repo, 'skills', 'hello', 'SKILL.md'),
      `---\nname: hello\ndescription: Say hello.\n---\n${text}\n`,
    )
    git('add', '.')
    git('-c', 'user.email=e2e@tasuki', '-c', 'user.name=e2e', 'commit', '-q', '-m', text)
    return git('rev-parse', 'HEAD').slice(0, 7)
  }
  git('init', '-q', '-b', 'main')
  const first = skill('v1')

  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Agents' }).click()
  const dialog = page.getByRole('dialog', { name: 'Agents' })
  await dialog.getByRole('button', { name: 'Add agent' }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('claude-plugins')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  const source = `file://${repo}#main:skills/hello`
  await dialog.getByRole('button', { name: 'Add plugin' }).click()
  await dialog.getByRole('textbox', { name: 'Plugins, row 1' }).fill(source)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved: the next Run uses it', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Agents' }).click()
  await dialog.getByRole('button', { name: 'claude-plugins', exact: true }).click()
  // Each source on a row of its own, with the commit it is on and a button to fetch it again.
  await expect(dialog.getByText(new RegExp(`On ${first}, checked`))).toBeVisible()
  const next = skill('v2')
  await dialog.getByRole('button', { name: `Update ${source}` }).click()
  await expect(dialog.getByText(new RegExp(`On ${next}, checked`))).toBeVisible()

  await dialog.getByRole('button', { name: 'Remove claude-plugins' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved: the next Run uses it', { exact: true }).last()).toBeVisible()
  expect(await (await request.get('/api/agents')).text()).not.toContain('claude-plugins')
})

// D118: a marketplace pasted under Plugins opens into its plugins, and the ones ticked take
// its row; a source tasuki cannot fetch is shown and cannot be ticked.
test('a marketplace under Plugins opens into the plugins it lists, to pick from', async ({
  page,
}) => {
  const market = mkdtempSync(join(tmpdir(), 'tasuki-e2e-market-'))
  mkdirSync(join(market, '.claude-plugin'))
  writeFileSync(
    join(market, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({
      name: 'e2e',
      plugins: [
        { name: 'alpha', source: './plugins/alpha', description: 'The first one.' },
        { name: 'beta', source: './plugins/beta' },
        { name: 'gamma', source: { source: 'npm', package: 'gamma' } },
      ],
    }),
  )
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Agents' }).click()
  const dialog = page.getByRole('dialog', { name: 'Agents' })
  await dialog.getByRole('button', { name: 'Add agent' }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('claude-market')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await dialog.getByRole('button', { name: 'Add plugin' }).click()
  await dialog.getByRole('textbox', { name: 'Plugins, row 1' }).fill(market)
  const picker = dialog.getByRole('group', { name: `Plugins of ${market}` })
  await expect(picker.getByText('The first one.')).toBeVisible()
  await expect(picker.getByRole('checkbox', { name: 'gamma' })).toBeDisabled()
  await picker.getByRole('checkbox', { name: 'alpha' }).check()
  await picker.getByRole('button', { name: 'Add 1 plugin' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Plugins, row 1' })).toHaveValue(
    join(market, 'plugins', 'alpha'),
  )
  await expect(dialog.getByRole('textbox', { name: 'Plugins, row 2' })).toBeHidden()
  await dialog.getByRole('button', { name: 'Remove claude-market' }).click()
})

// D120: a repository added on the Repositories page is cloned on save, and shows the branch
// it is on; one git cannot reach is saved too, with what git said under it. A repository on
// this machine stands in for GitHub.
test('a repository added on the Repositories page is fetched on save, or says why not', async ({
  page,
  request,
}) => {
  const repo = mkdtempSync(join(tmpdir(), 'tasuki-e2e-repo-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  git('init', '-q', '-b', 'trunk')
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  git('add', '.')
  git('-c', 'user.email=e2e@tasuki', '-c', 'user.name=e2e', 'commit', '-q', '-m', 'v1')

  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Repositories' }).click()
  const dialog = page.getByRole('dialog', { name: 'Repositories' })
  await dialog.getByRole('button', { name: 'Add repository' }).click()
  const row = dialog.getByRole('group', { name: 'New repository' })
  // The row is named after its name once one is typed, so that goes last.
  await row.getByLabel('URL').fill(`file://${repo}`)
  await row.getByLabel('Name').fill('web')
  await dialog.getByRole('button', { name: 'Add repository' }).click()
  const gone = dialog.getByRole('group', { name: 'New repository' })
  await gone.getByLabel('URL').fill(`file://${repo}-missing`)
  await gone.getByLabel('Name').fill('gone')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Saved, but gone could not be fetched').first()).toBeVisible()
  await expect(dialog.getByRole('group', { name: 'web' })).toContainText('default branch trunk')
  await expect(dialog.getByRole('group', { name: 'gone' })).toContainText(
    /Could not fetch: .*does not appear to be a git repository/,
  )

  await dialog.getByRole('button', { name: 'Remove gone' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const saved = (await (await request.get('/api/repos')).json()) as { repos: { name: string }[] }
  expect(saved.repos.map((r) => r.name)).toEqual(['web'])
  await request.put('/api/repos', { data: { version: 2, repos: {} } })
})

// D119: what the check finds wrong with an agent just saved is shown at once, the save kept
// and the page left open on it.
test('a save shows what is wrong with the agent it saved, and keeps it', async ({
  page,
  request,
}) => {
  const empty = mkdtempSync(join(tmpdir(), 'tasuki-e2e-not-a-plugin-'))
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Agents' }).click()
  const dialog = page.getByRole('dialog', { name: 'Agents' })
  await dialog.getByRole('button', { name: 'Add agent' }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('claude-broken')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await dialog.getByRole('button', { name: 'Add plugin' }).click()
  await dialog.getByRole('textbox', { name: 'Plugins, row 1' }).fill(empty)
  // An MCP server nothing answers at: its row says how it stood.
  await dialog.getByRole('button', { name: 'Add MCP server' }).click()
  const server = dialog.getByRole('group', { name: 'New MCP servers' })
  await server.getByLabel('Name').fill('nowhere')
  await dialog
    .getByRole('group', { name: 'nowhere' })
    .getByLabel('Settings')
    .fill('{"type":"http","url":"http://127.0.0.1:9/mcp"}')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByText(/Saved, but claude-broken has the errors shown above/)).toBeVisible(
    { timeout: 60_000 },
  )
  await expect(dialog.getByText(/did not load: no Claude Code plugin there/)).toBeVisible()
  await expect(dialog.getByRole('group', { name: 'nowhere' })).toContainText(/failed|pending/)
  const { agents } = (await (await request.get('/api/agents')).json()) as {
    agents: { name: string }[]
  }
  expect(agents.map((a) => a.name)).toContain('claude-broken')

  await dialog.getByRole('button', { name: 'Remove claude-broken' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden({ timeout: 60_000 })
})

// W9 (D109): a rule has no mode. One added from the Split template is saved as an ordinary
// rule, its prompt filled in, and the agent splits what lands in the status it watches.
test('a rule added from a template is an ordinary rule, and runs', async ({ page, request }) => {
  // KAN has no status to spare for a station of this test's own.
  test.skip(test.info().project.name === 'jira')
  test.setTimeout(120_000)
  const stamp = Date.now()
  const station = `Template Check ${stamp}`
  const id = `tpl-${stamp}`
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Workflow' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workflow' })
  await dialog.getByRole('button', { name: 'Add a status' }).click()
  await dialog.getByRole('listitem', { name: 'New status' }).getByLabel('Name').fill(station)
  await dialog.getByRole('button', { name: 'Add a rule' }).click()
  await page.getByRole('menuitem', { name: /^Split/ }).click()
  const rule = dialog.getByRole('listitem', { name: 'New rule' })
  await expect(rule.getByLabel('Prompt')).toHaveValue(/^Your job: split the item/)
  await rule.getByLabel('Name').fill(id)
  const named = dialog.getByRole('listitem', { name: id })
  await named.getByLabel('Watches').click()
  await page.getByRole('option', { name: station }).click()
  await named.getByLabel(`${id} succeeded`).click()
  await page.getByRole('option', { name: 'Split Review' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()

  const { flow } = (await (await request.get('/api/boards/main/flow')).json()) as {
    flow: {
      rules: Record<string, unknown>[]
      workflow: { statuses: { id: string; name: string }[] }
    }
  }
  const saved = flow.rules.find((r) => r['id'] === id)
  expect(saved).not.toHaveProperty('mode')
  expect(saved?.['prompt']).toMatch(/^Your job: split the item/)
  const watch = flow.workflow.statuses.find((s) => s.name === station)?.id
  const created = await request.post('/api/boards/main/items', {
    data: { title: `e2e ${id}`, body: '' },
  })
  const { ref } = (await created.json()) as { ref: string }
  const moved = await request.post(`/api/boards/main/items/${ref}/transition`, {
    data: { from: 'to-do', to: watch },
  })
  expect(moved.ok()).toBe(true)
  await expect(
    page.getByRole('region', { name: /^Split Review/ }).getByRole('article', { name: `e2e ${id}` }),
  ).toBeVisible({ timeout: 60_000 })
  const detail = (await (await request.get(`/api/boards/main/items/${ref}`)).json()) as {
    tasks: unknown[]
    runs: { rule: string; outcome?: string }[]
  }
  expect(detail.tasks).toHaveLength(2)
  expect(detail.runs[0]).toMatchObject({ rule: id, outcome: 'succeeded' })
})

// B1 (D155): a board added on the Boards page has cards of its own, switched to from the
// header. Taken off again at the end, so the other tests see one board.
test('a board added on the Boards page has its own cards, and the header switches to it', async ({
  page,
  request,
}) => {
  const name = `Second ${Date.now()}`
  const title = `e2e on the second board ${Date.now()}`
  await page.goto('/')
  await expect(page.getByRole('region', { name: /^To Do/ })).toBeVisible()
  // One board: nothing to switch between.
  await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitem', { name: 'Boards' }).click()
  const dialog = page.getByRole('dialog', { name: 'Boards' })
  await dialog.getByRole('button', { name: 'Add board' }).click()
  await dialog.getByRole('group', { name: 'Board 2' }).getByLabel('Name').fill(name)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()

  try {
    const switcher = page.getByRole('button', { name: 'Board', exact: true })
    await expect(switcher).toHaveText('Main')
    await switcher.click()
    await page.getByRole('menuitem', { name }).click()
    await expect(page).toHaveURL(/[?&]board=second-/)
    await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveText(name)

    // A board starts on the default flow, its own tracker and no cards.
    const toDo = page.getByRole('region', { name: /^To Do/ })
    await expect(toDo.getByRole('article')).toHaveCount(0)
    await page.getByRole('button', { name: 'New item' }).click()
    const create = page.getByRole('dialog', { name: 'New item' })
    await create.getByLabel('Title').fill(title)
    await create.getByRole('button', { name: 'Create' }).click()
    await expect(toDo.getByRole('article', { name: title })).toBeVisible()

    // Main's workflow has a Triage status this one lacks: taken alone, it is a column here.
    await expect(page.getByRole('region', { name: /^Triage/ })).toHaveCount(0)
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.getByRole('menuitem', { name: 'Workflow' }).click()
    const workflow = page.getByRole('dialog', { name: 'Workflow' })
    await workflow.getByRole('button', { name: 'From another board' }).click()
    await workflow.getByRole('button', { name: 'Main' }).click()
    const parts = workflow.getByRole('group', { name: 'What to take from Main' })
    await expect(parts.getByRole('checkbox', { name: /^Add the status triage/ })).toBeChecked()
    for (const box of await parts.getByRole('checkbox').all()) await box.uncheck()
    await parts.getByRole('checkbox', { name: /^Add the status triage/ }).check()
    await workflow.getByRole('button', { name: 'Put in the form' }).click()
    await expect(workflow.getByText('Parts of Main are in the form')).toBeVisible()
    await workflow.getByRole('button', { name: 'Save' }).click()
    await expect(workflow).toBeHidden()
    await expect(page.getByRole('region', { name: /^Triage/ })).toBeVisible()

    await page.getByRole('button', { name: 'Board', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Main' }).click()
    await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveText('Main')
    await expect(page.getByRole('region', { name: /^To Do/ })).toBeVisible()
    await expect(page.getByRole('article', { name: title })).toHaveCount(0)
  } finally {
    const { version, boards } = (await (await request.get('/api/boards')).json()) as {
      version: number
      boards: { id: string; name: string }[]
    }
    const kept = await request.put('/api/boards', {
      data: { version, boards: boards.filter((b) => b.name !== name) },
    })
    expect(kept.ok(), await kept.text()).toBe(true)
  }
})
