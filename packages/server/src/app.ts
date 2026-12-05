import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  ACCESS_LEVELS,
  addAttachment,
  clearDone,
  assertPassword,
  changeOwnPassword,
  addAccounts,
  createAccount,
  deleteAccount,
  assertEditsFlow,
  assertEditsInstance,
  Forbidden,
  listAccounts,
  needsSetup,
  resetPassword,
  setAccess,
  setDisabled,
  setUpFirstAdmin,
  signIn,
  type Access,
  type Account,
  type AuthPort,
  deleteAttachment,
  deleteComment,
  isOwnComment,
  addComment,
  createItem,
  deleteItem,
  deleteTask,
  EditConflict,
  SettingsConflict,
  getItem,
  getTask,
  holdItem,
  InvalidInput,
  listBoard,
  MAX_ATTACHMENT_BYTES,
  moveItem,
  rankItem,
  moveTask,
  NotFound,
  pauseEngine,
  releaseItem,
  answerItem,
  resumeEngine,
  StatusConflict,
  stopRun,
  updateItem,
  assignItem,
  pushStatuses,
  updateTask,
  type Comment,
  type StorePort,
  type TrackerPort,
} from '@tasuki/core'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isIP } from 'node:net'
import { createAgentMcpServer } from './agent-mcp'
import { trackerChecks } from './doctor'
import { DEFAULT_FLOW } from './flow'
import type { LiveInstance } from './instance'
import type { StoreSettings } from './store-settings'
import type { BoardRuntime, LiveBoards } from './boards'
import type { LiveAgents } from './agent-settings'
import type { LiveRepos } from './repos'
import type { Approvals, Decision } from './approvals'
import { applyPicks, flowPicks } from './flow-apply'
import { describeChanges } from './flow-changes'
import { createMcpServer } from './mcp'
import { TEMPLATES } from './prompts'
import type { RunTokens } from './run-tokens'
import type { LoginThrottle, SetupToken, SignIns } from './sign-ins'

// encodeURIComponent leaves ' ( ) * alone, which RFC 5987 does not allow unencoded.
const encodeRfc5987 = (value: string): string =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )

const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export interface AppAuth {
  port: AuthPort
  signIns: SignIns
  throttle: LoginThrottle
  setup: SetupToken
  ttlSeconds?: number
}

export interface AppDeps {
  // Each board's tracker, flow and share of the store (D155); a request under
  // /api/boards/:board works on that one.
  boards: LiveBoards
  // The whole engine's: accounts, sessions, tokens, the pause.
  store: StorePort
  // Poll and limits, edited by an admin on the General page (D105).
  instance: LiveInstance
  // Which store the engine runs on, switched by an admin on the Store page (D131).
  storeSettings: StoreSettings
  // The agents rules pick from, edited by an admin on the Agents page (D107).
  agentSettings: LiveAgents
  // The repositories agents work in, edited by an admin on the Repositories page (D120).
  repos?: LiveRepos
  // Calls agents wait on a person for (D107).
  approvals: Approvals
  tokens: RunTokens
  // Unset: nobody signs in, and every request acts as an admin.
  auth?: AppAuth
  // The address people open through the proxy (S9c); its host and origin pass the checks below.
  publicUrl?: string
  // The host agents reach /agent-mcp at, when the engine is bound to one address that is not
  // loopback.
  agentHost?: string
  // The built board, served at / (S12); unset in development, where Vite serves it.
  webDir?: string
}

const SESSION_COOKIE = 'tasuki_session'
// What a browser keeps a cookie for at most; the store decides when a session really ends.
const NEVER_SECONDS = 400 * 86400

const LOCAL: Account = {
  userId: 'local',
  username: '',
  displayName: '',
  access: 'admin',
  disabled: false,
  createdAt: '',
}

// A page on another site that gets the browser to reach 127.0.0.1 by DNS rebinding still
// sends its own name as the Host.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
// A Host that is an address was typed as one: DNS rebinding needs a name to repoint, so any
// address is as safe as loopback, the rule Vite's --host goes by (D157).
const isAddress = (host: string): boolean => isIP(host.replace(/^\[(.*)\]$/, '$1')) !== 0
const hostOf = (value: string): string | undefined => {
  try {
    return new URL(value).hostname
  } catch {
    return undefined
  }
}

// Every human comment written while serving a signed-in request carries that person's name;
// the engine's own writes run outside any request and carry none.
function namingComments(tracker: TrackerPort, current: () => string | undefined): TrackerPort {
  return Object.assign(Object.create(tracker) as TrackerPort, {
    addComment: (comment: Parameters<TrackerPort['addComment']>[0]) => {
      const name = current()
      return tracker.addComment(
        comment.author === 'human' && name ? { ...comment, authorName: name } : comment,
      )
    },
  })
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

// An object that forwards every call to whatever get answers at the moment of the call.
function forwarding<T extends object>(get: () => T): T {
  return new Proxy({} as T, {
    get: (_, key) => {
      const target = get()
      const value = target[key as keyof T]
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value
    },
    has: (_, key) => key in get(),
  })
}

export function createApp({
  boards,
  store: wholeStore,
  instance,
  storeSettings,
  agentSettings,
  repos,
  approvals,
  tokens,
  auth,
  publicUrl,
  agentHost,
  webDir,
}: AppDeps): Hono<{ Variables: { actor: Account } }> {
  const signedIn = new AsyncLocalStorage<Account>()
  // The board a request under /api/boards/:board works on (D155). The handlers below name its
  // tracker, store and flow as if there were one board; they forward to this one.
  const here = new AsyncLocalStorage<BoardRuntime>()
  const board = (): BoardRuntime => {
    const runtime = here.getStore()
    if (runtime === undefined) throw new Error('not a request on a board')
    return runtime
  }
  const plainTracker = forwarding(() => board().tracker.port)
  const flow = forwarding(() => board().flow)
  const trackerSettings = forwarding(() => board().tracker)
  // A board's share of the store passes accounts, sessions and tokens through to the whole.
  const store = forwarding(() => here.getStore()?.store ?? wholeStore)
  const tracker =
    auth === undefined
      ? plainTracker
      : namingComments(plainTracker, () => signedIn.getStore()?.displayName)
  const hosts = new Set(LOOPBACK)
  const publicOrigin = publicUrl === undefined ? undefined : new URL(publicUrl)
  if (publicOrigin !== undefined) hosts.add(publicOrigin.hostname)
  const app = new Hono<{ Variables: { actor: Account } }>()
  app.onError((e, c) => {
    if (e instanceof InvalidInput) return c.json({ error: e.message }, 400)
    if (e instanceof Forbidden) return c.json({ error: e.message }, 403)
    if (e instanceof NotFound) return c.json({ error: e.message }, 404)
    // The board puts the card where it really is.
    if (e instanceof StatusConflict || e instanceof EditConflict)
      return c.json({ error: e.message, item: e.current }, 409)
    if (e instanceof SettingsConflict) return c.json({ error: e.message }, 409)
    return c.json({ error: e.message }, 500)
  })
  app.use(async (c, next) => {
    // The Node adapter builds the URL from the Host header.
    const host = hostOf(c.req.url) ?? ''
    if (
      !hosts.has(host) &&
      !isAddress(host) &&
      !(c.req.path === '/agent-mcp' && host === agentHost)
    )
      return c.json({ error: 'unexpected Host' }, 403)
    // CSRF: SameSite=Lax stops most cross-site writes; this covers the rest. A client that
    // is not a browser sends no Origin and is not who CSRF is about.
    const origin = c.req.header('Origin')
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) &&
      origin !== undefined &&
      !LOOPBACK.has(hostOf(origin) ?? '') &&
      origin !== publicOrigin?.origin &&
      // Opened by address, the page writes from that same address.
      !(isAddress(host) && origin === new URL(c.req.url).origin)
    )
      return c.json({ error: 'cross-site request' }, 403)
    return next()
  })
  app.get('/api/health', (c) => c.json({ ok: true }))

  const sessionOf = async (c: Context): Promise<Account | undefined> => {
    const token = getCookie(c, SESSION_COOKIE)
    return token === undefined ? undefined : auth?.signIns.resolve(token)
  }
  const startSession = async (c: Context, account: Account): Promise<void> => {
    if (auth === undefined) return
    setCookie(c, SESSION_COOKIE, await auth.signIns.start(account.userId), {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: auth.ttlSeconds ?? NEVER_SECONDS,
      // Only over https: some browsers drop a Secure cookie on http://localhost (D89).
      ...(publicOrigin?.protocol === 'https:' ? { secure: true } : {}),
    })
  }

  // Asking who is signed in, signing in, and the first admin are open; everything else needs
  // an account, unless a route is added to this list on purpose.
  const OPEN = new Set(['/api/health', '/api/auth/state', '/api/auth/login', '/api/auth/setup'])
  app.use(async (c, next) => {
    const path = c.req.path
    if (OPEN.has(path) || path === '/agent-mcp' || !(path.startsWith('/api/') || path === '/mcp'))
      return next()
    let actor: Account | undefined = LOCAL
    if (auth !== undefined) {
      // /mcp takes the Bearer token only, never the board's cookie.
      const bearer = /^Bearer (.+)$/.exec(c.req.header('Authorization') ?? '')?.[1]
      actor =
        path === '/mcp'
          ? bearer === undefined
            ? undefined
            : await auth.signIns.resolveApiToken(bearer)
          : await sessionOf(c)
    }
    if (actor === undefined) return c.json({ error: 'sign in first' }, 401)
    c.set('actor', actor)
    return signedIn.run(actor, next)
  })
  app.use('/api/boards/:board/*', async (c, next) =>
    here.run(boards.get(c.var.actor, c.req.param('board')), next),
  )
  // The boards this person sees, and the Boards page's list for an admin (D155).
  app.get('/api/boards', (c) => c.json(boards.view(c.var.actor)))
  app.put('/api/boards', async (c) => {
    const body = await c.req.json<{ version?: unknown; boards?: unknown }>()
    const version = typeof body.version === 'number' ? body.version : undefined
    return c.json({ version: await boards.save(c.var.actor, version, body.boards) })
  })

  app.get('/api/auth/state', async (c) => {
    const mode = auth === undefined ? 'none' : auth.port.accounts ? 'builtin' : 'external'
    const me = auth === undefined ? LOCAL : await sessionOf(c)
    return c.json({
      mode,
      needsSetup: auth !== undefined && auth.setup.open() && (await needsSetup(store)),
      ...(me === undefined ? {} : { me }),
    })
  })
  app.post('/api/auth/login', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here')
    const body = await c.req.json<{ username?: unknown; password?: unknown }>()
    const credentials = { username: text(body.username).trim(), password: text(body.password) }
    await auth.throttle.wait(credentials.username)
    const account = await signIn({ auth: auth.port, store }, credentials)
    if (account === undefined) {
      auth.throttle.failed(credentials.username)
      return c.json({ error: 'wrong username or password' }, 401)
    }
    auth.throttle.succeeded(credentials.username)
    await startSession(c, account)
    return c.json({ me: account })
  })
  app.post('/api/auth/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE)
    if (token !== undefined) await auth?.signIns.end(token)
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })
  app.post('/api/auth/setup', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here')
    const body = await c.req.json<{ token?: unknown; username?: unknown; password?: unknown }>()
    // A guessable-looking endpoint, so guesses at it are slowed like a password's.
    await auth.throttle.wait('#setup')
    if (!auth.setup.matches(text(body.token).trim())) {
      auth.throttle.failed('#setup')
      return c.json({ error: 'that is not the setup token' }, 401)
    }
    auth.throttle.succeeded('#setup')
    if (auth.port.accounts !== undefined) assertPassword(text(body.password))
    const admin = await setUpFirstAdmin(
      { auth: auth.port, store },
      { username: text(body.username), password: text(body.password) },
    )
    if (admin === undefined) return c.json({ error: 'wrong username or password' }, 401)
    await startSession(c, admin)
    auth.setup.close()
    return c.json({ me: admin })
  })
  app.put('/api/me/password', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here')
    const body = await c.req.json<{ current?: unknown; next?: unknown }>()
    await changeOwnPassword(auth.port, c.var.actor, text(body.current), text(body.next))
    return c.json({ ok: true })
  })
  app.get('/api/accounts', async (c) => c.json(await listAccounts(store, c.var.actor)))
  app.post('/api/accounts', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here')
    const body = await c.req.json<{ username?: unknown; password?: unknown; access?: unknown }>()
    const access = body.access ?? 'member'
    if (!ACCESS_LEVELS.includes(access as Access))
      throw new InvalidInput(`access is one of ${ACCESS_LEVELS.join(', ')}`)
    const account = await createAccount(auth.port, c.var.actor, {
      username: text(body.username),
      displayName: text(body.username),
      password: text(body.password),
      access: access as Access,
    })
    return c.json(account, 201)
  })
  // From an outside system, by username: one per line when pasted from a list.
  app.post('/api/accounts/batch', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here')
    const body = await c.req.json<{ usernames?: unknown; access?: unknown }>()
    const access = body.access ?? 'member'
    if (!ACCESS_LEVELS.includes(access as Access))
      throw new InvalidInput(`access is one of ${ACCESS_LEVELS.join(', ')}`)
    const usernames = Array.isArray(body.usernames) ? body.usernames.map(text) : []
    return c.json(
      await addAccounts({ auth: auth.port, store }, c.var.actor, usernames, access as Access),
      201,
    )
  })
  app.delete('/api/accounts/:id', async (c) => {
    await deleteAccount(store, c.var.actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.patch('/api/accounts/:id', async (c) => {
    const body = await c.req.json<{ access?: unknown; disabled?: unknown }>()
    const id = c.req.param('id')
    let account: Account | undefined
    if (body.access !== undefined) {
      if (!ACCESS_LEVELS.includes(body.access as Access))
        throw new InvalidInput(`access is one of ${ACCESS_LEVELS.join(', ')}`)
      account = await setAccess(store, c.var.actor, id, body.access as Access)
    }
    if (typeof body.disabled === 'boolean')
      account = await setDisabled(store, c.var.actor, id, body.disabled)
    if (account === undefined) throw new InvalidInput('change access or disabled')
    return c.json(account)
  })
  app.put('/api/accounts/:id/password', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here')
    const body = await c.req.json<{ password?: unknown }>()
    await resetPassword(
      { auth: auth.port, store },
      c.var.actor,
      c.req.param('id'),
      text(body.password),
    )
    return c.json({ ok: true })
  })
  // Personal API tokens for /mcp: each person sees and revokes only their own.
  app.get('/api/tokens', async (c) => c.json(await store.apiTokensOf(c.var.actor.userId)))
  app.post('/api/tokens', async (c) => {
    if (auth === undefined) throw new InvalidInput('nobody signs in here: /mcp needs no token')
    const body = await c.req.json<{ name?: unknown; expiresAt?: unknown }>()
    const { token, apiToken } = await auth.signIns.issueApiToken(
      c.var.actor.userId,
      text(body.name),
      typeof body.expiresAt === 'string' && body.expiresAt !== '' ? body.expiresAt : undefined,
    )
    return c.json({ ...apiToken, token }, 201)
  })
  app.delete('/api/tokens/:id', async (c) => {
    const id = c.req.param('id')
    if (!(await store.apiTokensOf(c.var.actor.userId)).some((t) => t.id === id))
      throw new NotFound(`you have no token ${id}`)
    await store.deleteApiToken(id)
    return c.json({ ok: true })
  })
  // The settings page (D91): not in the user MCP, since an agent tricked by an item would
  // otherwise rewrite the prompts (the D57 exception, as for accounts).
  app.get('/api/boards/:board/flow', async (c) => {
    assertEditsFlow(c.var.actor)
    return c.json({
      ...flow.saved(),
      agents: flow.context.agents,
      defaultMaxAttempts: flow.context.defaultMaxAttempts,
      templates: TEMPLATES,
      // null: any key works, and a station is keyed by its own id.
      trackerStatuses:
        tracker.listStatuses === undefined
          ? null
          : { item: await tracker.listStatuses('item'), task: await tracker.listStatuses('task') },
      // Whether the stations can be pushed to the tracker's own statuses (D135).
      canPush: tracker.pushStatuses !== undefined,
    })
  })
  // What the start prints about the saved flow against the tracker (D95), for the page where
  // it is put right. Jira reads every board's configuration, so the page asks for it on its
  // own rather than on every poll (D142).
  app.get('/api/boards/:board/flow/check', async (c) => {
    assertEditsFlow(c.var.actor)
    return c.json({
      findings: await trackerChecks(plainTracker, trackerSettings.current().plugin, flow),
    })
  })
  // Changes the tracker's workflow, someone else's system: an admin's, after a preview (D135).
  app.post('/api/boards/:board/flow/push', async (c) => {
    assertEditsInstance(c.var.actor)
    const body = await c.req.json<{
      stations?: unknown
      tasks?: unknown
      entry?: unknown
      done?: unknown
      preview?: unknown
    }>()
    if (!Array.isArray(body.stations) || typeof body.entry !== 'string')
      throw new InvalidInput('stations and entry are required')
    if (body.tasks !== undefined && !Array.isArray(body.tasks))
      throw new InvalidInput('tasks must be a list')
    const named = (s: unknown) => {
      const o = (s ?? {}) as Record<string, unknown>
      if (typeof o['id'] !== 'string' || typeof o['name'] !== 'string')
        throw new InvalidInput('each station and task status needs an id and a name')
      return {
        id: o['id'],
        name: o['name'],
        ...(typeof o['key'] === 'string' && o['key'] !== '' ? { key: o['key'] } : {}),
      }
    }
    const stations = body.stations.map(named)
    const tasks = (body.tasks ?? []).map(named)
    return c.json(
      await pushStatuses(
        tracker,
        {
          stations,
          tasks,
          entry: body.entry,
          ...(typeof body.done === 'string' ? { done: body.done } : {}),
        },
        body.preview !== false,
      ),
    )
  })
  // Taking parts of another board's flow (D155): what differs from the flow in the form here,
  // then the form with the picked parts in it. Nothing is saved: the page saves as always.
  const otherFlow = async (c: Context<{ Variables: { actor: Account } }>) => {
    assertEditsFlow(c.var.actor)
    const body = await c.req.json<{ from?: unknown; flow?: unknown; picks?: unknown }>()
    if (typeof body.from !== 'string') throw new InvalidInput('from must be a board id')
    if (body.from === board().board.id) throw new InvalidInput('pick another board')
    return { body, from: boards.get(c.var.actor, body.from).flow.saved().flow }
  }
  app.post('/api/boards/:board/flow/compare', async (c) => {
    const { body, from } = await otherFlow(c)
    return c.json({ picks: flowPicks(body.flow, from) })
  })
  app.post('/api/boards/:board/flow/apply', async (c) => {
    const { body, from } = await otherFlow(c)
    if (!Array.isArray(body.picks) || !body.picks.every((p) => typeof p === 'string'))
      throw new InvalidInput('picks must be a list of what to take')
    return c.json({ flow: applyPicks(body.flow, from, body.picks as string[]) })
  })
  // Newest first, each with what it changed from the one before it; the first save is set
  // against the default it replaced (W4b).
  app.get('/api/boards/:board/flow/history', async (c) => {
    assertEditsFlow(c.var.actor)
    const history = await store.settingsHistory('flow')
    return c.json({
      versions: history.map(({ value, ...v }, i) => ({
        ...v,
        flow: value,
        changes: describeChanges(history[i + 1]?.value ?? DEFAULT_FLOW, value),
      })),
    })
  })
  app.put('/api/boards/:board/flow', async (c) => {
    assertEditsFlow(c.var.actor)
    const body = await c.req.json<{ version?: unknown; flow?: unknown }>()
    const version = typeof body.version === 'number' ? body.version : undefined
    const saved = await flow.save({ tracker, store }, c.var.actor, version, body.flow)
    return c.json({ version: saved.version })
  })
  // The General page (D105): what the instance runs on, for an admin only. Like the flow, not
  // in the user MCP.
  app.get('/api/instance', async (c) => {
    assertEditsInstance(c.var.actor)
    const { version } = instance.saved()
    const { pollSeconds, limits } = instance.current()
    return c.json({
      ...(version === undefined ? {} : { version }),
      instance: { poll: { intervalSeconds: pollSeconds }, limits },
    })
  })
  app.put('/api/instance', async (c) => {
    const body = await c.req.json<{ version?: unknown; instance?: unknown }>()
    const version = typeof body.version === 'number' ? body.version : undefined
    await instance.save(store, c.var.actor, version, body.instance)
    const { defaultMaxAttempts } = instance.current().limits
    // A rule that sets no attempts takes the instance's.
    for (const { flow } of boards.all())
      if (defaultMaxAttempts !== flow.context.defaultMaxAttempts)
        flow.rebase({ ...flow.context, defaultMaxAttempts })
    return c.json({ version: instance.saved().version })
  })
  // The Tracker page (D105): which tracker and its options, for an admin only. A secret is
  // never sent back, only whether it is set (D106).
  app.get('/api/boards/:board/tracker', async (c) => {
    assertEditsInstance(c.var.actor)
    return c.json(await trackerSettings.view())
  })
  app.get('/api/boards/:board/tracker/plugins', (c) => {
    assertEditsInstance(c.var.actor)
    return c.json(trackerSettings.plugins())
  })
  app.get('/api/boards/:board/tracker/form', async (c) => {
    assertEditsInstance(c.var.actor)
    return c.json(await trackerSettings.form(c.req.query('plugin') ?? ''))
  })
  app.post('/api/boards/:board/tracker/choices', async (c) => {
    const body = await c.req.json<{ plugin?: unknown; options?: unknown }>()
    const plugin = typeof body.plugin === 'string' ? body.plugin : ''
    return c.json(await trackerSettings.choices(c.var.actor, plugin, body.options))
  })
  app.put('/api/boards/:board/tracker', async (c) => {
    const body = await c.req.json<{ version?: unknown; plugin?: unknown; options?: unknown }>()
    const version = typeof body.version === 'number' ? body.version : undefined
    return c.json({
      version: await trackerSettings.save(c.var.actor, version, body.plugin, body.options),
    })
  })
  // The Store page (D131): which store the engine runs on, for an admin only. Saving brings the
  // engine back up on the store picked; a secret is never sent back.
  app.get('/api/store', async (c) => c.json(await storeSettings.view(c.var.actor)))
  app.get('/api/store/plugins', (c) => c.json(storeSettings.plugins(c.var.actor)))
  app.get('/api/store/form', async (c) =>
    c.json(await storeSettings.form(c.var.actor, c.req.query('plugin') ?? '')),
  )
  app.put('/api/store', async (c) => {
    const body = await c.req.json<{ plugin?: unknown; options?: unknown }>()
    return c.json(await storeSettings.save(c.var.actor, body.plugin, body.options))
  })
  // The Agents page (D107): which agents rules pick from, for an admin only. A secret is never
  // sent back, only whether it is set (D106).
  app.get('/api/agents', async (c) => {
    assertEditsInstance(c.var.actor)
    return c.json(await agentSettings.view())
  })
  app.get('/api/agents/form', async (c) => {
    assertEditsInstance(c.var.actor)
    return c.json(await agentSettings.form(c.req.query('plugin') ?? ''))
  })
  // For the prompt box on the Workflow page, so with the flow's rights, not the agents' (D126).
  app.get('/api/agents/skills', (c) => {
    assertEditsFlow(c.var.actor)
    return c.json(agentSettings.skills())
  })
  // Each agent's CLI probed, which may take a while, so the page asks for it on its own.
  app.get('/api/agents/check', async (c) => {
    assertEditsInstance(c.var.actor)
    const findings = await agentSettings.check()
    return c.json({ findings, connections: agentSettings.connections() })
  })
  // The Repositories page (D120), for an admin only. A deploy key is never sent back, only
  // whether there is one. Like the agents, not in the user MCP.
  app.get('/api/repos', (c) => {
    assertEditsInstance(c.var.actor)
    return c.json(repos?.view() ?? { keys: [], repos: [] })
  })
  app.put('/api/repos', async (c) => {
    if (repos === undefined) throw new InvalidInput('this engine keeps no repositories')
    const body = await c.req.json<{ version?: unknown; keys?: unknown; repos?: unknown }>()
    const version = typeof body.version === 'number' ? body.version : undefined
    // Answered once every repository is fetched, so the page shows which one is not reachable.
    await repos.save(c.var.actor, version, { keys: body.keys, repos: body.repos })
    return c.json(repos.view())
  })
  app.post('/api/repos/fetch', async (c) => {
    assertEditsInstance(c.var.actor)
    await repos?.sync(0)
    return c.json(repos?.view() ?? { keys: [], repos: [] })
  })
  // A row the page asks to open, e.g. a marketplace under Plugins: null when it is an ordinary
  // one (D118).
  app.post('/api/agents/expand', async (c) => {
    const body = await c.req.json<{ plugin?: unknown; key?: unknown; value?: unknown }>()
    const text = (v: unknown): string => (typeof v === 'string' ? v : '')
    const rows = await agentSettings.expand(
      c.var.actor,
      text(body.plugin),
      text(body.key),
      text(body.value).trim(),
    )
    return c.json({ rows: rows ?? null })
  })
  // Fetches an agent's plugins again now instead of at the next hourly look (D118).
  app.post('/api/agents/:name/plugins/update', async (c) => {
    const body = await c.req.json<{ source?: unknown }>().catch(() => ({}) as { source?: unknown })
    const source = typeof body.source === 'string' ? body.source : undefined
    return c.json({
      fetched: await agentSettings.updatePlugins(c.var.actor, c.req.param('name'), source),
    })
  })
  app.put('/api/agents', async (c) => {
    const body = await c.req.json<{ version?: unknown; agents?: unknown }>()
    const version = typeof body.version === 'number' ? body.version : undefined
    const saved = await agentSettings.save(c.var.actor, version, body.agents)
    // Checked before answering, so the page shows what is wrong with what was just saved.
    const findings = await agentSettings.check()
    return c.json({ version: saved, findings, connections: agentSettings.connections() })
  })
  app.get('/api/boards/:board/board', async (c) => {
    const { workflow, rules, holdLabel } = flow.current()
    const board = await listBoard(
      tracker,
      store,
      workflow,
      flow.statuses.mapped('task'),
      rules,
      holdLabel,
      // ?person=<id> for each person picked, ?unassigned=1 for the ones nobody has (D144).
      c.req.query('person') === undefined && c.req.query('unassigned') === undefined
        ? undefined
        : { people: c.req.queries('person') ?? [], unassigned: c.req.query('unassigned') === '1' },
    )
    return c.json({
      ...board,
      // Its items came from a source: a move to done asks what to leave on the issue (D158).
      sourced: trackerSettings.sourced(),
      unmatched: flow.unmatched,
      approvals: approvals.pending(),
      blockedAgents: [...agentSettings.blocked()],
    })
  })
  // A call an agent waits on (D107): anyone who moves items answers it; allowing it for good
  // changes the agent, which is an admin's.
  app.post('/api/approvals/:id', async (c) => {
    const body = await c.req.json<{ decision?: unknown }>()
    if (body.decision !== 'allow' && body.decision !== 'allow-always' && body.decision !== 'deny')
      throw new InvalidInput('decision must be allow, allow-always or deny')
    return c.json(await approvals.answer(c.var.actor, c.req.param('id'), body.decision as Decision))
  })
  app.post('/api/boards/:board/items', async (c) => {
    const body = await c.req.json<{ title?: unknown; body?: unknown }>()
    const item = await createItem(tracker, flow.current().workflow.roles.entry, {
      title: typeof body.title === 'string' ? body.title : '',
      body: typeof body.body === 'string' ? body.body : '',
    })
    return c.json(item, 201)
  })
  app.get('/api/boards/:board/items/:ref/closing', async (c) => {
    const draft = await trackerSettings.closingDraft(c.req.param('ref'))
    if (draft === undefined) throw new NotFound(`${c.req.param('ref')} came from no issue`)
    return c.json(draft)
  })
  app.post('/api/boards/:board/items/:ref/transition', async (c) => {
    const body = await c.req.json<{ from?: unknown; to?: unknown; closing?: unknown }>()
    if (typeof body.from !== 'string' || typeof body.to !== 'string')
      throw new InvalidInput('from and to are required')
    await trackerSettings.chooseClosing(
      c.req.param('ref'),
      body.to,
      typeof body.closing === 'string' ? body.closing : undefined,
    )
    return c.json(
      await moveItem(tracker, flow.current().workflow, {
        ref: c.req.param('ref'),
        from: body.from,
        to: body.to,
      }),
    )
  })
  app.post('/api/boards/:board/items/:ref/rank', async (c) => {
    const body = await c.req.json<{ before?: unknown; after?: unknown }>()
    const ref = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
    await rankItem(tracker, {
      ref: c.req.param('ref'),
      before: ref(body.before),
      after: ref(body.after),
    })
    return c.json({ ok: true })
  })
  app.post('/api/boards/:board/items/:ref/answer', async (c) => {
    const body = await c.req.json<{ from?: unknown; answer?: unknown }>()
    if (typeof body.from !== 'string') throw new InvalidInput('from is required')
    return c.json(
      await answerItem(tracker, store, flow.current(), {
        ref: c.req.param('ref'),
        from: body.from,
        answer: typeof body.answer === 'string' ? body.answer : '',
      }),
    )
  })
  // Leaves what is in done off the board, or with show brings it all back (D150).
  app.post('/api/boards/:board/board/clear-done', async (c) => {
    const body = await c.req.json<{ show?: unknown }>().catch(() => ({}) as { show?: unknown })
    return c.json(
      await clearDone({ tracker, store }, flow.current().workflow, c.var.actor, body.show === true),
    )
  })
  app.post('/api/engine/pause', async (c) => {
    const body = await c.req.json<{ kill?: unknown }>().catch(() => ({}) as { kill?: unknown })
    return c.json({ stopped: await pauseEngine(store, body.kill === true) })
  })
  app.post('/api/engine/resume', async (c) => {
    await resumeEngine(store)
    return c.json({ ok: true })
  })
  app.post('/api/boards/:board/items/:ref/stop', async (c) =>
    c.json(await stopRun({ tracker, store }, flow.current().holdLabel, c.req.param('ref'))),
  )
  // A task a dispatch rule runs: only its Run ends, and the task becomes manual (D102).
  app.post('/api/boards/:board/tasks/:ref/stop', async (c) =>
    c.json(await stopRun({ tracker, store }, flow.current().holdLabel, c.req.param('ref'))),
  )
  app.put('/api/boards/:board/items/:ref/hold', async (c) =>
    c.json(await holdItem({ tracker, store }, flow.current().holdLabel, c.req.param('ref'))),
  )
  app.delete('/api/boards/:board/items/:ref/hold', async (c) =>
    c.json(await releaseItem(tracker, flow.current().holdLabel, c.req.param('ref'))),
  )
  app.delete('/api/boards/:board/items/:ref', async (c) => {
    await deleteItem({ tracker, store }, c.req.param('ref'))
    return c.json({ ok: true })
  })
  // Which comments the person reading may delete, so the board offers it only on those.
  const marked = <T extends { comments: Comment[] }>(detail: T, by: string) => ({
    ...detail,
    comments: detail.comments.map((comment) => ({ ...comment, mine: isOwnComment(comment, by) })),
  })
  app.get('/api/boards/:board/items/:ref', async (c) =>
    c.json(
      marked(
        await getItem(tracker, store, c.req.param('ref'), flow.current().rules),
        c.var.actor.displayName,
      ),
    ),
  )
  app.patch('/api/boards/:board/items/:ref', async (c) => {
    const body = await c.req.json<{ expectedVersion?: unknown; title?: unknown; body?: unknown }>()
    if (typeof body.expectedVersion !== 'string')
      throw new InvalidInput('expectedVersion is required')
    return c.json(
      await updateItem(tracker, {
        ref: c.req.param('ref'),
        expectedVersion: body.expectedVersion,
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.body === 'string' ? { body: body.body } : {}),
      }),
    )
  })
  app.put('/api/boards/:board/items/:ref/assignee', async (c) => {
    const body = await c.req.json<{ assignee?: unknown }>()
    if (body.assignee !== null && typeof body.assignee !== 'string')
      throw new InvalidInput('assignee must be an id or null')
    return c.json(await assignItem(tracker, c.req.param('ref'), body.assignee ?? undefined))
  })
  app.get('/api/boards/:board/people', async (c) => c.json((await tracker.people?.()) ?? []))
  app.post('/api/boards/:board/items/:ref/comments', async (c) => {
    const body = await c.req.json<{ body?: unknown }>()
    const comment = await addComment(tracker, {
      ref: c.req.param('ref'),
      body: typeof body.body === 'string' ? body.body : '',
    })
    return c.json(comment, 201)
  })
  app.get('/api/boards/:board/tasks/:ref', async (c) =>
    c.json(marked(await getTask(tracker, store, c.req.param('ref')), c.var.actor.displayName)),
  )
  app.post('/api/boards/:board/tasks/:ref/transition', async (c) => {
    const body = await c.req.json<{ from?: unknown; to?: unknown }>()
    if (typeof body.from !== 'string' || typeof body.to !== 'string')
      throw new InvalidInput('from and to are required')
    return c.json(
      await moveTask({ tracker, store }, { ref: c.req.param('ref'), from: body.from, to: body.to }),
    )
  })
  app.patch('/api/boards/:board/tasks/:ref', async (c) => {
    const body = await c.req.json<{ expectedVersion?: unknown; title?: unknown; body?: unknown }>()
    if (typeof body.expectedVersion !== 'string')
      throw new InvalidInput('expectedVersion is required')
    return c.json(
      await updateTask(
        { tracker, store },
        {
          ref: c.req.param('ref'),
          expectedVersion: body.expectedVersion,
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.body === 'string' ? { body: body.body } : {}),
        },
      ),
    )
  })
  app.delete('/api/boards/:board/tasks/:ref', async (c) => {
    await deleteTask({ tracker, store }, c.req.param('ref'))
    return c.json({ ok: true })
  })
  // Items and tasks alike: the ref says which.
  for (const kind of ['items', 'tasks'])
    app.delete(`/api/boards/:board/${kind}/:ref/comments/:id`, async (c) => {
      await deleteComment(tracker, {
        ref: c.req.param('ref'),
        id: c.req.param('id'),
        by: c.var.actor.displayName,
      })
      return c.json({ ok: true })
    })
  app.post('/api/boards/:board/tasks/:ref/comments', async (c) => {
    const body = await c.req.json<{ body?: unknown }>()
    const comment = await addComment(tracker, {
      ref: c.req.param('ref'),
      body: typeof body.body === 'string' ? body.body : '',
    })
    return c.json(comment, 201)
  })
  app.post(
    '/api/boards/:board/items/:ref/attachments',
    // Room for the multipart envelope around a file at the limit.
    bodyLimit({
      maxSize: MAX_ATTACHMENT_BYTES + 64 * 1024,
      onError: (c) => c.json({ error: 'file is larger than 10 MB' }, 413),
    }),
    async (c) => {
      const file = (await c.req.parseBody())['file']
      if (!(file instanceof File)) throw new InvalidInput('send the file as multipart field "file"')
      const attachment = await addAttachment(tracker, c.req.param('ref'), {
        filename: file.name,
        mimeType: file.type,
        data: new Uint8Array(await file.arrayBuffer()),
      })
      return c.json(attachment, 201)
    },
  )
  app.delete('/api/boards/:board/items/:ref/attachments/:id', async (c) => {
    await deleteAttachment(tracker, c.req.param('ref'), c.req.param('id'))
    return c.json({ ok: true })
  })
  app.get('/api/boards/:board/items/:ref/attachments/:id', async (c) => {
    const { attachment, data } = await tracker.readAttachment(c.req.param('ref'), c.req.param('id'))
    // Attachments are anyone's upload, so only raster images display in the page. Anything
    // else, SVG included (it can carry script), downloads as an opaque file.
    const inline = INLINE_IMAGES.has(attachment.mimeType)
    return c.body(data as Uint8Array<ArrayBuffer>, 200, {
      'Content-Type': inline ? attachment.mimeType : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeRfc5987(attachment.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
  })
  // Stateless (no sessionIdGenerator): a fresh server and transport per request, as the SDK
  // recommends for that mode.
  // One board per address, /mcp?board=id, the first one this person sees without it (D155).
  app.all('/mcp', async (c) => {
    const id = c.req.query('board')
    const runtime = id === undefined ? boards.visible(c.var.actor)[0] : boards.get(c.var.actor, id)
    if (runtime === undefined) return c.json({ error: 'you see no board' }, 403)
    return here.run(runtime, async () => {
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await createMcpServer({
        tracker,
        store,
        flow,
        closings: trackerSettings,
        approvals,
        actor: c.var.actor,
        board: runtime.board,
        boards: boards.visible(c.var.actor).map((r) => r.board),
      }).connect(transport)
      return transport.handleRequest(c.req.raw)
    })
  })
  // The facade for agents the engine started: only a live Run's token gets in.
  app.all('/agent-mcp', async (c) => {
    const token = /^Bearer (.+)$/.exec(c.req.header('Authorization') ?? '')?.[1]
    const held = token === undefined ? undefined : tokens.resolve(token)
    // The Run's own board, which a removed board no longer is.
    const runtime = boards.all().find((r) => r.board.id === held?.board)
    const run =
      held === undefined || runtime === undefined
        ? undefined
        : await runtime.store.getRun(held.runId)
    const rule = held?.rule
    if (runtime === undefined || run?.state !== 'running' || rule === undefined)
      return c.json({ error: 'not a live run token' }, 401)
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    await createAgentMcpServer({
      tracker: runtime.tracker.port,
      store: runtime.store,
      run,
      rule,
      ask: (call, signal) =>
        approvals.ask({ runId: run.id, item: run.item, agent: run.agent, ...call }, signal),
      ...(repos === undefined ? {} : { repos }),
    }).connect(transport)
    return transport.handleRequest(c.req.raw)
  })
  // The board has no client-side routes: / and its assets are all there is.
  if (webDir !== undefined) {
    // The page names its assets by content hash: the page is asked for again every time, so a
    // new version of tasuki shows at once, and an asset never changes under its name.
    app.use(async (c, next) => {
      await next()
      if (c.res.status !== 200) return
      c.header(
        'Cache-Control',
        c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      )
    })
    app.use(serveStatic({ root: webDir }))
  }
  return app
}
